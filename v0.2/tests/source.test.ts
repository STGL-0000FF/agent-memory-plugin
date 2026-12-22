// T7-12 ~ T7-14 证据链（source + 快照 + 校验）测试：全部在临时目录 fixture 上跑，绝不触碰真实记忆目录。
import { test } from "node:test"
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { mkdir, readFile, stat, unlink, writeFile } from "node:fs/promises"
import { join, resolve } from "node:path"
import { Store } from "../plugin/global-memory/storage.ts"
import { SOURCE_SNAPSHOT_MAX_BYTES } from "../plugin/global-memory/types.ts"
import type { Entry } from "../plugin/global-memory/types.ts"
import {
  captureSource,
  checkSource,
  formatSourceSummary,
  normalizeSourceInput,
  resolveSnapshotPath,
  resolveSourceUpdate,
  safeSnapshotName,
  sha256File,
  summarizeSources,
} from "../plugin/global-memory/source.ts"
import { makeEntry, makeTempDir, makeTempStore } from "./helpers.ts"
import { runReview } from "../plugin/global-memory/review.ts"

const SHA_PATTERN = /^sha256:[0-9a-f]{64}$/

async function saveWithSource(store: Store, entry: Entry, source: string): Promise<Entry> {
  const created = await store.create(entry, undefined, {
    prepare: async (id) => (await captureSource(store.rootDirectory, source, id)).fields,
  })
  return created.entry
}

test("证据链: 带 source 本地文件保存 → 四字段落盘 + 快照存在且内容一致 + 校验源一致", async (t) => {
  const { dir, cleanup } = await makeTempDir("gm-source-")
  t.after(cleanup)
  const store = new Store("global", join(dir, "global"))
  const sourceFile = join(dir, "制度V03.docx")
  const content = "制度正文 v3：报销标准 500 元/晚"
  await writeFile(sourceFile, content, "utf8")

  const saved = await saveWithSource(
    store,
    makeEntry({ id: "src-entry", title: "制度来源条目", body: "带来源保存" }),
    sourceFile,
  )

  const expectedHash = `sha256:${createHash("sha256").update(content, "utf8").digest("hex")}`
  const sourceStat = await stat(sourceFile)
  assert.equal(saved.source, sourceFile)
  assert.equal(saved.sourceHash, expectedHash)
  assert.equal(await sha256File(sourceFile), expectedHash)
  assert.equal(saved.sourceMtime, sourceStat.mtime.toISOString())
  assert.equal(saved.sourceSnapshot, "sources/src-entry/制度V03.docx")

  // 落盘 frontmatter 四字段
  const raw = await readFile(join(store.rootDirectory, "entries", "src-entry.md"), "utf8")
  assert.ok(raw.includes(`source: ${sourceFile}`))
  assert.ok(raw.includes(`source_hash: ${expectedHash}`))
  assert.ok(raw.includes(`source_mtime: ${sourceStat.mtime.toISOString()}`))
  assert.ok(raw.includes("source_snapshot: sources/src-entry/制度V03.docx"))

  // 快照文件存在且内容一致
  assert.match(expectedHash, SHA_PATTERN)
  const snapshotFile = join(store.rootDirectory, "sources", "src-entry", "制度V03.docx")
  assert.equal(await readFile(snapshotFile, "utf8"), content)

  // parse 往返
  const got = await store.get("src-entry")
  assert.equal(got?.source, sourceFile)
  assert.equal(got?.sourceHash, expectedHash)
  assert.equal(got?.sourceMtime, sourceStat.mtime.toISOString())
  assert.equal(got?.sourceSnapshot, "sources/src-entry/制度V03.docx")

  // 校验：源存在且 hash 一致
  const status = await checkSource(got as Entry, store.rootDirectory)
  assert.equal(status.code, "ok")
  assert.equal(status.text, "源一致")

  // 无 source 的旧条目不受影响：不写四字段，解析结果不含这些键
  const plain = makeEntry({ id: "plain-entry", title: "无来源" })
  await store.write(plain)
  const plainRaw = await readFile(join(store.rootDirectory, "entries", "plain-entry.md"), "utf8")
  assert.ok(!plainRaw.includes("source:"))
  assert.ok(!plainRaw.includes("source_hash:"))
  assert.ok(!plainRaw.includes("source_snapshot:"))
  const plainGot = await store.get("plain-entry")
  assert.ok(plainGot)
  assert.equal(plainGot?.source, undefined)
  assert.equal(plainGot?.sourceHash, undefined)
  assert.equal("source" in (plainGot ?? {}), false)
})

test("证据链: 源文件改动 → ⚠️ 源已变（hash 不一致）待复核", async (t) => {
  const { dir, cleanup } = await makeTempDir("gm-source-")
  t.after(cleanup)
  const store = new Store("global", join(dir, "global"))
  const sourceFile = join(dir, "policy.md")
  await writeFile(sourceFile, "第一版", "utf8")
  const saved = await saveWithSource(store, makeEntry({ id: "changed-1", title: "会变的源" }), sourceFile)

  const before = await checkSource(saved, store.rootDirectory)
  assert.equal(before.code, "ok")

  await writeFile(sourceFile, "第二版（内容已改）", "utf8")
  const after = await checkSource(saved, store.rootDirectory)
  assert.equal(after.code, "changed")
  assert.match(after.text, /⚠️/)
  assert.match(after.text, /源已变/)
  assert.match(after.text, /hash 不一致/)
})

test("证据链: 删源文件 → 快照可用；再删快照 → 源不可查", async (t) => {
  const { dir, cleanup } = await makeTempDir("gm-source-")
  t.after(cleanup)
  const store = new Store("global", join(dir, "global"))
  const sourceFile = join(dir, "minutes.txt")
  await writeFile(sourceFile, "会议纪要原文", "utf8")
  const saved = await saveWithSource(store, makeEntry({ id: "missing-1", title: "源会丢" }), sourceFile)
  const snapshotFile = join(store.rootDirectory, "sources", "missing-1", "minutes.txt")
  assert.equal(await readFile(snapshotFile, "utf8"), "会议纪要原文")

  // 删源文件 → 仍有快照
  await unlink(sourceFile)
  const withSnapshot = await checkSource(saved, store.rootDirectory)
  assert.equal(withSnapshot.code, "missing-with-snapshot")
  assert.equal(withSnapshot.text, "源文件缺失，快照可用：sources/missing-1/minutes.txt")
  assert.ok(withSnapshot.snapshotPath)
  assert.equal(await readFile(withSnapshot.snapshotPath as string, "utf8"), "会议纪要原文")

  // 再删快照 → 源不可查
  await unlink(snapshotFile)
  const noSnapshot = await checkSource(saved, store.rootDirectory)
  assert.equal(noSnapshot.code, "missing-no-snapshot")
  assert.equal(noSnapshot.text, "源不可查")
  assert.equal(noSnapshot.snapshotPath, undefined)
})

test("证据链: URL source 只记录不校验（无 hash/mtime/snapshot）", async (t) => {
  const { dir, cleanup } = await makeTempDir("gm-source-")
  t.after(cleanup)
  const store = new Store("global", join(dir, "global"))
  const url = "https://example.com/policy/制度V03"
  const captured = await captureSource(store.rootDirectory, url, "url-entry")
  assert.deepEqual(captured.fields, { source: url })
  assert.equal(captured.snapshotStored, false)
  assert.match(captured.note, /URL/)

  const http = await captureSource(store.rootDirectory, "http://intranet.local/a b", "url-entry-2")
  assert.deepEqual(http.fields, { source: "http://intranet.local/a b" })

  const saved = await saveWithSource(store, makeEntry({ id: "url-entry", title: "链接来源" }), url)
  const raw = await readFile(join(store.rootDirectory, "entries", "url-entry.md"), "utf8")
  assert.ok(raw.includes(`source: ${url}`))
  assert.ok(!raw.includes("source_hash:"))
  assert.ok(!raw.includes("source_mtime:"))
  assert.ok(!raw.includes("source_snapshot:"))
  await assert.rejects(() => stat(join(store.rootDirectory, "sources")), { code: "ENOENT" })

  const status = await checkSource(saved, store.rootDirectory)
  assert.equal(status.code, "url")
  assert.match(status.text, /外部链接/)
  assert.match(status.text, /未校验/)
})

test("证据链: >5MB 文件只记 hash 不存快照", async (t) => {
  const { dir, cleanup } = await makeTempDir("gm-source-")
  t.after(cleanup)
  const store = new Store("global", join(dir, "global"))
  const bigFile = join(dir, "big.bin")
  const bigSize = SOURCE_SNAPSHOT_MAX_BYTES + 1
  await writeFile(bigFile, Buffer.alloc(bigSize, 0x61))
  const bigStat = await stat(bigFile)
  assert.equal(bigStat.size, bigSize)

  const captured = await captureSource(store.rootDirectory, bigFile, "big-entry")
  assert.equal(captured.fields.source, bigFile)
  assert.match(captured.fields.sourceHash ?? "", SHA_PATTERN)
  assert.equal(captured.fields.sourceMtime, bigStat.mtime.toISOString())
  assert.equal(captured.fields.sourceSnapshot, undefined)
  assert.equal(captured.snapshotStored, false)
  assert.match(captured.note, /未存快照/)
  await assert.rejects(() => stat(join(store.rootDirectory, "sources")), { code: "ENOENT" })

  const status = await checkSource(
    { source: captured.fields.source, sourceHash: captured.fields.sourceHash },
    store.rootDirectory,
  )
  assert.equal(status.code, "ok")
})

test("证据链: 更新语义 —— 不传 source 保留四字段，source:\"\" 清空四字段；传入新值重新采集", async (t) => {
  const { dir, cleanup } = await makeTempDir("gm-source-")
  t.after(cleanup)
  const store = new Store("global", join(dir, "global"))
  const sourceFile = join(dir, "doc.txt")
  await writeFile(sourceFile, "v1", "utf8")
  const saved = await saveWithSource(store, makeEntry({ id: "upd-1", title: "更新来源" }), sourceFile)

  // 不传 source（undefined）→ 保留原四字段
  const kept = { ...saved, title: "更新来源（改标题）", ...resolveSourceUpdate(saved, undefined) }
  await store.write(kept)
  let raw = await readFile(join(store.rootDirectory, "entries", "upd-1.md"), "utf8")
  assert.ok(raw.includes(`source: ${sourceFile}`))
  assert.ok(raw.includes(`source_hash: ${saved.sourceHash}`))
  assert.ok(raw.includes(`source_mtime: ${saved.sourceMtime}`))
  assert.ok(raw.includes(`source_snapshot: ${saved.sourceSnapshot}`))
  assert.equal((await store.get("upd-1"))?.sourceHash, saved.sourceHash)

  // 传入新的 source（同一路径但内容已改）→ 重新计算 hash / mtime 并覆盖快照
  await writeFile(sourceFile, "v2 新内容", "utf8")
  const recaptured = await captureSource(store.rootDirectory, sourceFile, "upd-1")
  const refreshed = { ...saved, ...resolveSourceUpdate(saved, sourceFile, recaptured) }
  await store.write(refreshed)
  raw = await readFile(join(store.rootDirectory, "entries", "upd-1.md"), "utf8")
  const expectedV2 = `sha256:${createHash("sha256").update("v2 新内容", "utf8").digest("hex")}`
  assert.ok(raw.includes(`source_hash: ${expectedV2}`))
  assert.equal(await readFile(join(store.rootDirectory, "sources", "upd-1", "doc.txt"), "utf8"), "v2 新内容")
  const statusV2 = await checkSource(refreshed, store.rootDirectory)
  assert.equal(statusV2.code, "ok")

  // source:"" → 清空四字段（文件里不再出现）
  const cleared: Entry = { ...refreshed, ...resolveSourceUpdate(refreshed, "") }
  await store.write(cleared)
  raw = await readFile(join(store.rootDirectory, "entries", "upd-1.md"), "utf8")
  assert.ok(!raw.includes("source:"))
  assert.ok(!raw.includes("source_hash:"))
  assert.ok(!raw.includes("source_mtime:"))
  assert.ok(!raw.includes("source_snapshot:"))
  const got = await store.get("upd-1")
  assert.equal(got?.source, undefined)
  assert.equal(got?.sourceHash, undefined)
  assert.equal(got?.sourceMtime, undefined)
  assert.equal(got?.sourceSnapshot, undefined)
  const statusCleared = await checkSource(got as Entry, store.rootDirectory)
  assert.equal(statusCleared.code, "none")
  assert.equal(statusCleared.text, "")

  // 纯函数语义核对
  assert.deepEqual(resolveSourceUpdate(saved, undefined), {
    source: saved.source,
    sourceHash: saved.sourceHash,
    sourceMtime: saved.sourceMtime,
    sourceSnapshot: saved.sourceSnapshot,
  })
  assert.deepEqual(resolveSourceUpdate(saved, ""), {
    source: undefined,
    sourceHash: undefined,
    sourceMtime: undefined,
    sourceSnapshot: undefined,
  })
})

test("证据链: source 路径不存在/不是文件 → 只记 source，不崩；无 hash 时提示未记录 hash", async (t) => {
  const { dir, cleanup } = await makeTempDir("gm-source-")
  t.after(cleanup)
  const store = new Store("global", join(dir, "global"))
  const missing = join(dir, "nope", "gone.docx")
  const captured = await captureSource(store.rootDirectory, missing, "nx-1")
  assert.deepEqual(captured.fields, { source: missing })
  assert.equal(captured.snapshotStored, false)
  assert.match(captured.note, /路径不存在|未能快照/)
  assert.match(captured.note, /源不可查/)

  const dirSource = await captureSource(store.rootDirectory, dir, "nx-2")
  assert.deepEqual(dirSource.fields, { source: dir })

  // 源路径现在存在但条目没记 hash（比如保存时源不存在，之后文件又出现）
  const appeared = join(dir, "appeared.txt")
  await writeFile(appeared, "后来才出现", "utf8")
  const noHash = await checkSource({ source: appeared }, store.rootDirectory)
  assert.equal(noHash.code, "no-hash")
  assert.match(noHash.text, /未记录 hash/)
  assert.match(noHash.text, /不可校验/)

  // 保存时源不存在（无快照）且之后仍不存在 → 源不可查
  const gone = await checkSource({ source: missing }, store.rootDirectory)
  assert.equal(gone.code, "missing-no-snapshot")
  assert.equal(gone.text, "源不可查")
})

test("证据链: audit 批量校验统计（ok/changed/缺失有快照/不可查/URL/未记录hash）", async (t) => {
  const { dir, cleanup } = await makeTempDir("gm-source-")
  t.after(cleanup)
  const root = join(dir, "global")
  const store = new Store("global", root)
  await mkdir(join(root, "entries"), { recursive: true })

  const mkSource = async (name: string, content: string): Promise<string> => {
    const path = join(dir, name)
    await writeFile(path, content, "utf8")
    return path
  }

  // 1) ok
  const okFile = await mkSource("ok.txt", "ok-content")
  const okEntry = makeEntry({
    id: "audit-ok",
    ...(await captureSource(root, okFile, "audit-ok")).fields,
  })
  // 2) changed
  const changedFile = await mkSource("changed.txt", "v1")
  const changedEntry = makeEntry({
    id: "audit-changed",
    ...(await captureSource(root, changedFile, "audit-changed")).fields,
  })
  await writeFile(changedFile, "v2 changed", "utf8")
  // 3) missing-with-snapshot
  const goneFile = await mkSource("gone.txt", "gone-content")
  const goneEntry = makeEntry({
    id: "audit-gone",
    ...(await captureSource(root, goneFile, "audit-gone")).fields,
  })
  await unlink(goneFile)
  // 4) missing-no-snapshot
  const neverEntry = makeEntry({ id: "audit-never", source: join(dir, "never-existed.pdf") })
  // 5) url
  const urlEntry = makeEntry({ id: "audit-url", source: "https://example.com/a/b" })
  // 6) no-hash（文件存在但保存时没记 hash）
  const noHashFile = await mkSource("nohash.txt", "exists")
  const noHashEntry = makeEntry({ id: "audit-nohash", source: noHashFile })
  // 7) 无 source：不计入
  const plainEntry = makeEntry({ id: "audit-plain" })

  const all = [okEntry, changedEntry, goneEntry, neverEntry, urlEntry, noHashEntry, plainEntry]
  for (const entry of all) await store.write(entry)

  const summary = await summarizeSources(
    all.map((entry) => ({ storeRoot: root, label: "全局", entry })),
  )
  assert.equal(summary.total, 6)
  assert.equal(summary.ok, 1)
  assert.equal(summary.changed, 1)
  assert.equal(summary.missingWithSnapshot, 1)
  assert.equal(summary.missingNoSnapshot, 1)
  assert.equal(summary.url, 1)
  assert.equal(summary.noHash, 1)
  assert.deepEqual(
    summary.issues.map((issue) => issue.id).sort(),
    ["audit-changed", "audit-gone", "audit-never", "audit-nohash"],
  )
  const changedIssue = summary.issues.find((issue) => issue.id === "audit-changed")
  assert.match(changedIssue?.status.text ?? "", /⚠️ 源已变/)
  const goneIssue = summary.issues.find((issue) => issue.id === "audit-gone")
  assert.equal(goneIssue?.status.text, "源文件缺失，快照可用：sources/audit-gone/gone.txt")

  assert.equal(
    formatSourceSummary(summary),
    "源校验：带 source 6 条 · 已变 1 · 缺失(有快照) 1 · 不可查 1 · 一致 1 · 外部链接 1 · 未记录hash 1",
  )

  // 全 ok 也打一行统计；0 条 source 只报 0
  const okOnly = await summarizeSources([{ storeRoot: root, label: "项目", entry: okEntry }])
  assert.equal(formatSourceSummary(okOnly), "源校验：带 source 1 条 · 已变 0 · 缺失(有快照) 0 · 不可查 0 · 一致 1")
  const none = await summarizeSources([{ storeRoot: root, label: "项目", entry: plainEntry }])
  assert.equal(formatSourceSummary(none), "源校验：带 source 0 条 · 已变 0 · 缺失(有快照) 0 · 不可查 0")
})

test("证据链: create 冲突加后缀时快照目录用最终 id；路径清洗与快照越界防护", async (t) => {
  const { dir, cleanup } = await makeTempDir("gm-source-")
  t.after(cleanup)
  const store = new Store("global", join(dir, "global"))
  const sourceFile = join(dir, "规则.txt")
  await writeFile(sourceFile, "规则正文", "utf8")

  const first = await saveWithSource(store, makeEntry({ id: "dup-src", title: "第一次" }), sourceFile)
  const second = await saveWithSource(store, makeEntry({ id: "dup-src", title: "第二次" }), sourceFile)
  assert.equal(first.id, "dup-src")
  assert.equal(second.id, "dup-src-2")
  assert.equal(first.sourceSnapshot, "sources/dup-src/规则.txt")
  assert.equal(second.sourceSnapshot, "sources/dup-src-2/规则.txt")
  assert.equal(await readFile(join(store.rootDirectory, "sources", "dup-src", "规则.txt"), "utf8"), "规则正文")
  assert.equal(await readFile(join(store.rootDirectory, "sources", "dup-src-2", "规则.txt"), "utf8"), "规则正文")
  const rawSecond = await readFile(join(store.rootDirectory, "entries", "dup-src-2.md"), "utf8")
  assert.ok(rawSecond.includes("source_snapshot: sources/dup-src-2/规则.txt"))

  // basename 清洗
  assert.equal(safeSnapshotName("C:\\docs\\制度V03.docx"), "制度V03.docx")
  assert.equal(safeSnapshotName("../../etc/passwd"), "passwd")
  assert.equal(safeSnapshotName("a?b*c.txt"), "a_b_c.txt")
  assert.equal(safeSnapshotName(".."), "source")
  const longName = safeSnapshotName(`${"x".repeat(200)}.pdf`)
  assert.ok(longName.length <= 120)
  assert.ok(longName.endsWith(".pdf"))

  // snapshot 相对路径越界拒绝
  const root = store.rootDirectory
  assert.equal(resolveSnapshotPath(root, "../outside.txt"), undefined)
  assert.equal(resolveSnapshotPath(root, "..\\outside.txt"), undefined)
  assert.equal(resolveSnapshotPath(root, undefined), undefined)
  assert.equal(resolveSnapshotPath(root, "sources/dup-src/规则.txt"), resolve(root, "sources", "dup-src", "规则.txt"))

  // normalizeSourceInput：未传保留（undefined）/ 空串清空 / 单行去空白
  assert.equal(normalizeSourceInput(undefined), undefined)
  assert.equal(normalizeSourceInput(null), undefined)
  assert.equal(normalizeSourceInput(""), "")
  assert.equal(normalizeSourceInput("   "), "")
  assert.equal(normalizeSourceInput("  https://example.com/a  "), "https://example.com/a")
  assert.equal(normalizeSourceInput("D:\\a\nb.docx"), "D:\\a b.docx")
})

test("证据链: remove(permanent) 清理该条目的来源快照目录", async (t) => {
  const { store, root, cleanup } = await makeTempStore("project")
  t.after(cleanup)
  const sourceFile = join(root, "..", "proj-source.txt")
  await writeFile(sourceFile, "项目来源", "utf8")
  const saved = await saveWithSource(store, makeEntry({ id: "rm-src", tier: "project", title: "待删" }), sourceFile)
  const snapshotDir = join(root, "sources", "rm-src")
  await stat(join(snapshotDir, "proj-source.txt"))

  assert.equal(await store.remove("rm-src"), true)
  await assert.rejects(() => stat(snapshotDir), { code: "ENOENT" })
  assert.equal(saved.source, sourceFile)
})

test("证据链: memory_review 摘要与报告含源校验统计（只报告，不改条目）", async (t) => {
  const { dir, cleanup } = await makeTempDir("gm-source-")
  t.after(cleanup)
  const globalStore = new Store("global", join(dir, "global-memory"))
  const projectStore = new Store("project", join(dir, "proj", ".opencode", "memory"))
  const sourceFile = join(dir, "rev-src.txt")
  await writeFile(sourceFile, "v1", "utf8")
  const saved = await saveWithSource(
    globalStore,
    makeEntry({
      id: "rev-src",
      title: "复盘源条目",
      body: "带来源的条目正文，足够长以避开短条目规则。",
      tags: ["review"],
      domain: "tooling",
      domainVia: "explicit",
      created: "2026-12-20T00:00:00.000Z",
      updated: "2026-12-20T00:00:00.000Z",
    }),
    sourceFile,
  )
  // 源改动后再跑 review：只报告「已变」，不改条目与快照
  await writeFile(sourceFile, "v2 changed", "utf8")

  const result = await runReview({
    globalStore,
    projectStore,
    now: new Date(2026, 11, 21, 10, 30),
    dryRun: false,
  })
  assert.ok(result.summaryText.includes("源校验：带 source 1 条 · 已变 1"))
  assert.ok(result.reportPath)
  const report = await readFile(result.reportPath as string, "utf8")
  assert.ok(report.includes("证据链源校验"))
  assert.ok(report.includes("rev-src"))
  assert.ok(report.includes("⚠️ 源已变"))
  const got = await globalStore.get("rev-src")
  assert.equal(got?.sourceHash, saved.sourceHash)
  assert.equal(got?.source, sourceFile)
})

test("证据链: move 时 sources/<id>/ 随迁到目标层", async (t) => {
  const { dir, cleanup } = await makeTempDir("gm-move-src-")
  t.after(cleanup)
  const sourceStore = new Store("project", join(dir, "proj"))
  const targetStore = new Store("global", join(dir, "global"))
  const sourceFile = join(dir, "制度.md")
  await writeFile(sourceFile, "制度内容", "utf8")
  const saved = await saveWithSource(
    sourceStore,
    makeEntry({ id: "mv-src", title: "搬家快照测试", body: "正文", tier: "project" }),
    sourceFile,
  )
  // 模拟 move：目标层写入(互斥) + 原层归档 + 迁移 sources
  await targetStore.write({ ...saved, tier: "global" }, { exclusive: true })
  await sourceStore.archive("mv-src")
  const result = await sourceStore.migrateSourcesTo(targetStore, "mv-src")
  assert.equal(result.moved, 1)
  assert.equal(result.failed, 0)
  assert.equal(await readFile(join(targetStore.rootDirectory, "sources", "mv-src", "制度.md"), "utf8"), "制度内容")
  await assert.rejects(stat(join(sourceStore.rootDirectory, "sources", "mv-src")))
  const got = await targetStore.get("mv-src")
  assert.ok(got)
  const status = await checkSource(got!, targetStore.rootDirectory)
  assert.equal(status.code, "ok")
})
