// T6-4 负向测试（手动验证，验证完务必恢复）：
//   1) 把 text.ts 的 validateEntryId 放宽（例如直接 return { id }，或 ENTRY_ID_PATTERN 允许大写/路径字符并去掉 /[/\\:]/ 判断）
//      → 「id 校验 / 路径越界」应变红；恢复后绿。
//   2) 把 storage.ts 的 archive 归档名后缀去掉（改成 `${safe}.md`）或 removeArchives 的 startsWith(`${safe}@`) 分支去掉
//      → 「archive」「remove」用例应变红；恢复后绿。
//   3) 把 storage.ts 的 snapshot 调用去掉 → 「write: … snapshot history」用例变红。
import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Store, resolveGlobalRoot } from "../plugin/global-memory/storage.ts"
import { makeEntry, makeTempDir, makeTempStore } from "./helpers.ts"

test("parse/serialize 往返：标题含冒号/引号/中文标点、tags 多值、body 含 --- 行", async (t) => {
  const { store, root, cleanup } = await makeTempStore()
  t.after(cleanup)
  const entry = makeEntry({
    id: "roundtrip-1",
    title: '配置: "引号"、中文（标点）；结束',
    tags: ["opencode", "plugin", "配置"],
    projects: ["demo", "other"],
    created: "2026-01-02T03:04:05.000Z",
    updated: "2026-01-03T04:05:06.000Z",
    pinned: true,
    domain: "tooling",
    domainVia: "tag",
    domainScore: 0.5,
    type: "rule",
    status: "superseded",
    supersedes: "old-id",
    supersededBy: "new-id",
    covers: ["c1", "c2"],
    related: ["r1"],
    body: "第一段\n---\n第二段\nline3",
  })
  const path = await store.write(entry)
  assert.equal(path, join(root, "entries", "roundtrip-1.md"))
  const raw = await readFile(path, "utf8")
  assert.ok(raw.startsWith("---\n"))
  assert.ok(raw.includes('title: 配置: "引号"、中文（标点）；结束'))
  assert.ok(raw.includes("tags: opencode, plugin, 配置"))
  assert.ok(raw.includes("covers: c1, c2"))
  assert.ok(raw.includes("related: r1"))
  assert.ok(raw.includes("domain: tooling"))
  assert.ok(raw.includes("domain_via: tag"))
  assert.ok(raw.includes("domain_score: 0.50"))
  assert.ok(raw.includes("status: superseded"))
  assert.ok(raw.includes("superseded_by: new-id"))
  assert.ok(raw.includes("第一段\n---\n第二段\nline3"))

  const got = await store.get("roundtrip-1")
  assert.ok(got)
  assert.deepEqual(got, entry)
})

test("serialize: body 的 CRLF 归一为 LF，标题换行压成空格", async (t) => {
  const { store, cleanup } = await makeTempStore()
  t.after(cleanup)
  const entry = makeEntry({
    id: "crlf-write",
    title: "line1\nline2\r\nline3",
    body: "a\r\nb\r\nc",
  })
  const path = await store.write(entry)
  const raw = await readFile(path, "utf8")
  assert.ok(!raw.includes("\r"), "写出的文件不应含 CR")
  assert.ok(raw.includes("title: line1 line2 line3"))
  assert.ok(raw.endsWith("a\nb\nc\n"))
  const got = await store.get("crlf-write")
  assert.equal(got?.title, "line1 line2 line3")
  assert.equal(got?.body, "a\nb\nc")
})

test("parse: BOM / CRLF 原文 / body 含 --- / 空 frontmatter / 旧条目缺新字段", async (t) => {
  const { store, root, cleanup } = await makeTempStore("project")
  t.after(cleanup)
  const entries = join(root, "entries")
  await mkdir(entries, { recursive: true })

  // BOM + CRLF + body 含 --- 行
  await writeFile(
    join(entries, "bom.md"),
    "\uFEFF---\r\nid: bom\r\ntier: project\r\ntitle: BOM 条目\r\ntags: a, b\r\nprojects: myproj\r\ncreated: 2026-01-01T00:00:00.000Z\r\n---\r\n\r\n正文第一行\r\n---\r\n正文第二行\r\n",
    "utf8",
  )
  // 空 frontmatter
  await writeFile(join(entries, "empty.md"), "---\n---\n\n只有正文\n", "utf8")
  // 旧条目：缺 tier / domain / domain_via / covers / related
  await writeFile(
    join(entries, "legacy.md"),
    "---\nid: legacy\ntitle: 旧条目\ntags: old\ncreated: 2025-12-01T00:00:00.000Z\n---\n\n旧正文\n",
    "utf8",
  )
  // 非法 domain / domain_via / domain_score 忽略
  await writeFile(
    join(entries, "badmeta.md"),
    "---\nid: badmeta\ntitle: 坏字段\ndomain: \"!!!\"\ndomain_via: weird\ndomain_score: 9\n---\n\n正文\n",
    "utf8",
  )

  const bom = await store.get("bom")
  assert.ok(bom)
  assert.equal(bom?.title, "BOM 条目")
  assert.deepEqual(bom?.tags, ["a", "b"])
  assert.deepEqual(bom?.projects, ["myproj"])
  assert.equal(bom?.body, "正文第一行\n---\n正文第二行")
  assert.equal(bom?.tier, "project")
  assert.deepEqual(bom?.covers, [])
  assert.deepEqual(bom?.related, [])
  assert.equal(bom?.domain, undefined)
  assert.equal(bom?.domainVia, undefined)
  assert.equal(bom?.domainScore, undefined)

  const empty = await store.get("empty")
  assert.ok(empty)
  assert.equal(empty?.title, "empty")
  assert.equal(empty?.tier, "project")
  assert.equal(empty?.body, "只有正文")
  assert.deepEqual(empty?.tags, [])
  assert.equal(empty?.type, "fact")
  assert.equal(empty?.status, "active")
  assert.equal(empty?.pinned, false)
  assert.equal(empty?.created, "")
  assert.equal(empty?.updated, "")

  const legacy = await store.get("legacy")
  assert.ok(legacy)
  assert.equal(legacy?.tier, "project")
  assert.equal(legacy?.title, "旧条目")
  assert.deepEqual(legacy?.tags, ["old"])
  assert.equal(legacy?.domain, undefined)
  assert.equal(legacy?.domainVia, undefined)
  assert.equal(legacy?.domainScore, undefined)
  assert.deepEqual(legacy?.covers, [])
  assert.deepEqual(legacy?.related, [])
  assert.equal(legacy?.supersedes, undefined)
  assert.equal(legacy?.supersededBy, undefined)
  assert.equal(legacy?.created, "2025-12-01T00:00:00.000Z")
  assert.equal(legacy?.updated, "2025-12-01T00:00:00.000Z")

  const badmeta = await store.get("badmeta")
  assert.ok(badmeta)
  assert.equal(badmeta?.domain, undefined)
  assert.equal(badmeta?.domainVia, undefined)
  assert.equal(badmeta?.domainScore, undefined)
})

test("parse: covers / domain_via / domain_score 读写与非法 domain_via 忽略", async (t) => {
  const { store, cleanup } = await makeTempStore()
  t.after(cleanup)
  const entry = makeEntry({
    id: "fields-1",
    title: "字段读写",
    domain: "研究",
    domainVia: "content",
    domainScore: 0.1234,
    covers: ["a-1", "b-2"],
    related: ["r-1", "r-2"],
    type: "summary",
  })
  await store.write(entry)
  const raw = await readFile(join(store.rootDirectory, "entries", "fields-1.md"), "utf8")
  assert.ok(raw.includes("domain: 研究"))
  assert.ok(raw.includes("domain_via: content"))
  assert.ok(raw.includes("domain_score: 0.12"), "domain_score 写为两位小数")
  assert.ok(raw.includes("covers: a-1, b-2"))
  assert.ok(raw.includes("related: r-1, r-2"))
  assert.ok(raw.includes("type: summary"))

  const got = await store.get("fields-1")
  assert.equal(got?.domain, "研究")
  assert.equal(got?.domainVia, "content")
  assert.equal(got?.domainScore, 0.12)
  assert.deepEqual(got?.covers, ["a-1", "b-2"])
  assert.deepEqual(got?.related, ["r-1", "r-2"])

  // 空 covers/related 不写字段；domain_score 越界忽略
  const minimal = makeEntry({ id: "fields-2", title: "极简", covers: [], related: [] })
  await store.write(minimal)
  const rawMin = await readFile(join(store.rootDirectory, "entries", "fields-2.md"), "utf8")
  assert.ok(!rawMin.includes("covers:"))
  assert.ok(!rawMin.includes("related:"))
  assert.ok(!rawMin.includes("domain_via:"))
  assert.ok(!rawMin.includes("domain_score:"))
})

test("id 校验 / 路径越界：Store 拒绝非法 id 且不落盘", async (t) => {
  const { store, dir, cleanup } = await makeTempStore()
  t.after(cleanup)
  await store.create(makeEntry({ id: "ok-1", title: "正常条目" }))

  const badIds = ["../../x", "..\\x", "..", ".", "a/b", "a\\b", "a:b", "UPPER", "", "   ", "x".repeat(122)]
  for (const bad of badIds) {
    const detailed = await store.getDetailed(bad)
    assert.equal(detailed.status, "broken", `getDetailed(${JSON.stringify(bad)}) 应拒绝`)
    if (detailed.status === "broken") {
      assert.match(detailed.reason, /非法|不能为空/)
    }
    assert.equal(await store.get(bad), undefined)
    assert.equal(await store.isWritable(bad), false)
    await assert.rejects(() => store.write(makeEntry({ id: bad })), /非法|不能为空/)
    await assert.rejects(() => store.create(makeEntry({ id: bad })), /非法|不能为空/)
    await assert.rejects(() => store.archive(bad), /非法|不能为空/)
    await assert.rejects(() => store.remove(bad), /非法|不能为空/)
  }

  // 条目目录只有合法条目；没有越界写入到上级目录
  assert.deepEqual(await readdir(join(dir, "global", "entries")), ["ok-1.md"])
  await assert.rejects(() => stat(join(dir, "x.md")), { code: "ENOENT" })
  await assert.rejects(() => stat(join(dir, "global", "x.md")), { code: "ENOENT" })
  // 目录没被非法写入污染
  assert.deepEqual((await readdir(dir)).sort(), ["global"])

  const good = await store.get("ok-1")
  assert.equal(good?.title, "正常条目")
})

test("create: id 冲突自动加后缀重试（-2/-3），不覆盖已有条目", async (t) => {
  const { store, root, cleanup } = await makeTempStore()
  t.after(cleanup)
  const a = await store.create(makeEntry({ id: "dup", title: "第一次", body: "a" }))
  const b = await store.create(makeEntry({ id: "dup", title: "第二次", body: "b" }))
  const c = await store.create(makeEntry({ id: "dup", title: "第三次", body: "c" }))
  assert.equal(a.entry.id, "dup")
  assert.equal(b.entry.id, "dup-2")
  assert.equal(c.entry.id, "dup-3")
  assert.ok(a.path.endsWith("dup.md"))
  assert.equal((await store.get("dup"))?.title, "第一次")
  assert.equal((await store.get("dup-2"))?.title, "第二次")
  assert.equal((await store.get("dup-3"))?.title, "第三次")
  assert.deepEqual((await readdir(join(root, "entries"))).sort(), ["dup-2.md", "dup-3.md", "dup.md"])
})

test("write: 覆盖写原子（tmp 被 rename 清理）+ snapshot history + INDEX 生成", async (t) => {
  const { store, root, cleanup } = await makeTempStore()
  t.after(cleanup)
  const v1 = makeEntry({ id: "ver", title: "v1", body: "版本一" })
  await store.write(v1)
  assert.equal(await store.historyCount("ver"), 0)

  await store.write({ ...v1, title: "v2", body: "版本二" })
  await store.write({ ...v1, title: "v3", body: "版本三" })
  assert.equal(await store.historyCount("ver"), 2)
  assert.equal((await store.get("ver"))?.title, "v3")
  assert.equal((await store.get("ver"))?.body, "版本三")

  // 无 tmp 残留
  assert.deepEqual(await readdir(join(root, "entries")), ["ver.md"])

  const historyDir = join(root, "history", "ver")
  const historyFiles = await readdir(historyDir)
  assert.equal(historyFiles.length, 2)
  const historyTitles: string[] = []
  for (const file of historyFiles) {
    assert.match(file, /^\d{8}T\d{6}-[a-z0-9]+\.md$/)
    historyTitles.push(await readFile(join(historyDir, file), "utf8"))
  }
  assert.ok(historyTitles.some((text) => text.includes("title: v1")))
  assert.ok(historyTitles.some((text) => text.includes("title: v2")))
  assert.ok(historyTitles.every((text) => !text.includes("title: v3")))

  // 索引生成（派生产物）
  const indexJsonl = await readFile(join(root, "INDEX.jsonl"), "utf8")
  assert.ok(indexJsonl.includes('"id":"ver"'))
  assert.ok(indexJsonl.includes('"title":"v3"'))
  const indexMd = await readFile(join(root, "INDEX.md"), "utf8")
  assert.ok(indexMd.includes("`ver`"))
  assert.ok(indexMd.includes("**v3**"))
})

test("scan: 损坏文件 / BOM / id 不一致 / mdFiles 计数 / 只读不建目录", async (t) => {
  const { dir, cleanup } = await makeTempDir()
  t.after(cleanup)
  const root = join(dir, "project")
  const entries = join(root, "entries")
  await mkdir(entries, { recursive: true })
  await writeFile(
    join(entries, "good.md"),
    "---\nid: good\ntier: project\ntitle: 好条目\nupdated: 2026-01-01T00:00:00.000Z\n---\n\n正文\n",
    "utf8",
  )
  await writeFile(
    join(entries, "bom.md"),
    "\uFEFF---\nid: bom\ntier: project\ntitle: BOM\nupdated: 2026-02-01T00:00:00.000Z\n---\n\n正文\n",
    "utf8",
  )
  await writeFile(
    join(entries, "mismatch.md"),
    "---\nid: something-else\ntier: project\ntitle: 不一致\nupdated: 2026-03-01T00:00:00.000Z\n---\n\n正文\n",
    "utf8",
  )
  await writeFile(join(entries, "broken.md"), "这不是 frontmatter\n", "utf8")
  await writeFile(join(entries, ".hidden.md"), "---\nid: hidden\n---\n", "utf8")
  await writeFile(join(entries, "notes.txt"), "x", "utf8")
  await writeFile(join(entries, "leftover.md.tmp"), "x", "utf8")

  const store = new Store("project", root)
  const scan = await store.scan()
  assert.equal(scan.mdFiles, 4)
  assert.deepEqual(
    scan.entries.map((entry) => entry.id),
    ["mismatch", "bom", "good"],
  )
  assert.equal(scan.broken.length, 1)
  assert.equal(scan.broken[0]?.file, "broken.md")
  assert.match(scan.broken[0]?.reason ?? "", /frontmatter/)
  assert.deepEqual(scan.mismatches, [{ file: "mismatch.md", metaId: "something-else" }])
  assert.equal(await store.get("broken"), undefined)
  const brokenDetail = await store.getDetailed("broken")
  assert.equal(brokenDetail.status, "broken")
  const missing = await store.getDetailed("no-such")
  assert.equal(missing.status, "missing")
  assert.equal(await store.get("no-such"), undefined)
  assert.equal((await store.get("bom"))?.title, "BOM")

  // 对未写过的目录：scan 只读，不创建任何目录
  const untouchedRoot = join(dir, "never-written")
  const untouched = new Store("project", untouchedRoot)
  const emptyScan = await untouched.scan()
  assert.deepEqual(emptyScan, { entries: [], broken: [], mismatches: [], mdFiles: 0 })
  await assert.rejects(() => stat(untouchedRoot), { code: "ENOENT" })
})

test("archive: 归档到 archive/<id>@<时间戳>-<随机>.md，源条目移走；缺失返回 false", async (t) => {
  const { store, root, cleanup } = await makeTempStore()
  t.after(cleanup)
  await store.create(makeEntry({ id: "olditem", title: "旧条目" }))

  assert.equal(await store.archive("olditem"), true)
  assert.equal(await store.get("olditem"), undefined)

  const archived = await readdir(join(root, "archive"))
  assert.equal(archived.length, 1)
  assert.match(archived[0] ?? "", /^olditem@\d{14}-[a-z0-9]+\.md$/)
  const content = await readFile(join(root, "archive", archived[0] ?? ""), "utf8")
  assert.ok(content.includes("title: 旧条目"))

  // 源已不存在 → false
  assert.equal(await store.archive("olditem"), false)
  assert.equal(await store.archive("never-existed"), false)
})

test("remove: 彻底删除条目并清理 history 与归档（含 @ 归档名），不影响其它 id", async (t) => {
  const { store, root, cleanup } = await makeTempStore()
  t.after(cleanup)
  const entry = makeEntry({ id: "gone", title: "将被彻底删除" })
  await store.write(entry)
  await store.write({ ...entry, title: "v1.1" })
  assert.equal(await store.historyCount("gone"), 1)
  assert.equal(await store.archive("gone"), true)
  await store.write(makeEntry({ id: "gone", title: "重建" }))
  await store.write(makeEntry({ id: "gone", title: "重建2" }))
  assert.ok((await store.historyCount("gone")) >= 1)

  // 另一个 id 的归档不应被清理
  const keeper = "keeper@20260101T000000-abcd.md"
  await writeFile(join(root, "archive", keeper), "keep", "utf8")

  assert.equal(await store.remove("gone"), true)
  assert.equal(await store.get("gone"), undefined)
  await assert.rejects(() => readdir(join(root, "history", "gone")), { code: "ENOENT" })
  assert.deepEqual(await readdir(join(root, "archive")), [keeper])
  assert.equal(await store.remove("gone"), false)
})

test("resolveGlobalRoot: options.directory 优先，其次环境变量，最后默认配置目录", () => {
  const saved = process.env.OPENCODE_GLOBAL_MEMORY_DIR
  try {
    delete process.env.OPENCODE_GLOBAL_MEMORY_DIR
    const fallback = resolveGlobalRoot({})
    assert.ok(fallback.endsWith(join(".config", "opencode", "memory")))
    assert.equal(resolveGlobalRoot({ directory: join(tmpdir(), "gm-custom") }), join(tmpdir(), "gm-custom"))

    process.env.OPENCODE_GLOBAL_MEMORY_DIR = join(tmpdir(), "gm-env")
    assert.equal(resolveGlobalRoot({}), join(tmpdir(), "gm-env"))
    assert.equal(
      resolveGlobalRoot({ directory: join(tmpdir(), "gm-custom") }),
      join(tmpdir(), "gm-custom"),
      "options.directory 优先于环境变量",
    )
  } finally {
    if (saved === undefined) delete process.env.OPENCODE_GLOBAL_MEMORY_DIR
    else process.env.OPENCODE_GLOBAL_MEMORY_DIR = saved
  }
})
