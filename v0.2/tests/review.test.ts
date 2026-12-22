// T7-11 记忆复盘（Memory Review）测试：全部在临时目录 fixture 上跑，绝不触碰真实记忆目录。
import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { Store } from "../plugin/global-memory/storage.ts"
import {
  HOT_AUTO_LIMIT,
  HOT_AUTO_TOTAL_CHARS,
  HOT_HEADER,
  HOT_LINE_CHARS,
} from "../plugin/global-memory/types.ts"
import type { Entry, Tier } from "../plugin/global-memory/types.ts"
import {
  addDays,
  clearReviewRemindCache,
  defaultReviewState,
  dueReminder,
  ensureReviewState,
  localDate,
  maybeRemindReview,
  readProjectsRegistry,
  readReviewStateFile,
  registerProject,
  renderHotLayer,
  reviewStatePath,
  runReview,
  writeReviewState,
} from "../plugin/global-memory/review.ts"
import { makeEntry, makeTempDir } from "./helpers.ts"

const DAY = 86400000
/** 本地时间 2026-12-21 10:30（测试注入的"现在"） */
const NOW = new Date(2026, 11, 21, 10, 30)
const TODAY = localDate(NOW)

function iso(daysAgo: number, from: Date = NOW): string {
  return new Date(from.getTime() - daysAgo * DAY).toISOString()
}

function entry(overrides: Partial<Entry> & { id: string; tier: Tier }): Entry {
  return makeEntry({ created: iso(30), updated: iso(5), ...overrides })
}

async function writeUsage(root: string, rows: Array<{ id: string; daysAgo?: number; count?: number }>): Promise<void> {
  const lines: string[] = []
  for (const row of rows) {
    const count = row.count ?? 1
    for (let index = 0; index < count; index++) {
      const ts = new Date(NOW.getTime() - (row.daysAgo ?? 1) * DAY - index * 1000).toISOString()
      lines.push(JSON.stringify({ ts, id: row.id, kind: "search" }))
    }
  }
  await mkdir(root, { recursive: true })
  await writeFile(join(root, "usage.jsonl"), lines.length > 0 ? `${lines.join("\n")}\n` : "", "utf8")
}

type World = {
  dir: string
  cleanup: () => Promise<void>
  globalRoot: string
  projectRoot: string
  otherRoot: string
  globalStore: Store
  projectStore: Store
  otherStore: Store
}

async function makeWorld(): Promise<World> {
  const { dir, cleanup } = await makeTempDir("gm-review-")
  const globalRoot = join(dir, "global-memory")
  const projectRoot = join(dir, "projA", ".opencode", "memory")
  const otherRoot = join(dir, "projB", ".opencode", "memory")
  const globalStore = new Store("global", globalRoot)
  const projectStore = new Store("project", projectRoot)
  const otherStore = new Store("project", otherRoot)
  for (const root of [globalRoot, projectRoot, otherRoot]) {
    await mkdir(join(root, "entries"), { recursive: true })
  }
  return { dir, cleanup, globalRoot, projectRoot, otherRoot, globalStore, projectStore, otherStore }
}

async function readDirSafe(path: string): Promise<string[]> {
  try {
    return await readdir(path)
  } catch {
    return []
  }
}

async function snapshotEntries(root: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {}
  for (const file of (await readDirSafe(join(root, "entries"))).sort()) {
    if (!file.endsWith(".md")) continue
    out[file] = await readFile(join(root, "entries", file), "utf8")
  }
  return out
}

function assertNoChanges(changes: Awaited<ReturnType<typeof runReview>>["changes"]): void {
  assert.deepEqual(changes.pinned, [])
  assert.deepEqual(changes.unpinned, [])
  assert.deepEqual(changes.merged, [])
  assert.deepEqual(changes.domains, [])
  assert.deepEqual(changes.archived, [])
  assert.deepEqual(changes.promoted, [])
  assert.equal(changes.written, 0)
}

// ------------------------------------------------------------------ dry_run（T7-4）

test("review: dry_run 只输出计划，不改任何文件", async (t) => {
  const world = await makeWorld()
  t.after(world.cleanup)
  const { globalStore, globalRoot } = world

  await globalStore.create(
    entry({
      id: "dusty-one",
      tier: "global",
      title: "legacy alpha record",
      body: "details for alpha only",
      domain: "tooling",
      domainVia: "explicit",
      created: iso(260),
      updated: iso(200),
    }),
  )
  await globalStore.create(
    entry({
      id: "hot-one",
      tier: "global",
      title: "hot entry alpha",
      body: "hot body alpha",
      domain: "tooling",
      domainVia: "explicit",
    }),
  )
  await globalStore.create(
    entry({
      id: "review-pinned-idle",
      tier: "global",
      title: "pinned by review and idle",
      body: "pinned body idle",
      pinned: true,
      pinnedBy: "review",
      domain: "tooling",
      domainVia: "explicit",
    }),
  )
  await globalStore.create(
    entry({
      id: "dup-new",
      tier: "global",
      title: "Windows 终端中文乱码解决方法",
      body: "正文甲：处理编码问题，步骤先检查代码页与控制台字体设置。",
      domain: "tooling",
      domainVia: "explicit",
      updated: iso(2),
    }),
  )
  await globalStore.create(
    entry({
      id: "dup-old",
      tier: "global",
      title: "Windows 终端中文乱码解决方法（补充）",
      body: "正文乙：另一份不同的记录，谈一下其它环境细节和排查顺序。",
      domain: "tooling",
      domainVia: "explicit",
      updated: iso(20),
    }),
  )
  await writeUsage(globalRoot, [
    { id: "hot-one", daysAgo: 2, count: 5 },
    { id: "review-pinned-idle", daysAgo: 120, count: 1 },
  ])

  const before = await snapshotEntries(globalRoot)
  const result = await runReview({ globalStore, now: NOW, dryRun: true })

  assert.equal(result.dryRun, true)
  assert.equal(result.reportPath, undefined)
  // 计划里有四类动作，但一条都不能真改
  assert.equal(result.changes.pinned.length, 1)
  assert.equal(result.changes.unpinned.length, 1)
  assert.equal(result.changes.archived.length, 1)
  assert.equal(result.changes.merged.length, 1)
  assert.equal(result.changes.written, 0)
  assert.ok(result.summaryText.includes("dry_run"))

  // 条目文件逐字节未变；没有 reports / REVIEW.md / review-state.json
  assert.deepEqual(await snapshotEntries(globalRoot), before)
  assert.equal((await readDirSafe(globalRoot)).includes("reviews"), false)
  assert.equal((await readDirSafe(globalRoot)).includes("REVIEW.md"), false)
  assert.equal((await readDirSafe(globalRoot)).includes("review-state.json"), false)
  assert.equal((await globalStore.get("hot-one"))?.pinned, false)
  assert.equal((await globalStore.get("review-pinned-idle"))?.pinned, true)
  assert.ok(await globalStore.get("dusty-one"))
  assert.equal((await globalStore.get("dup-old"))?.status, "active")
})

// ------------------------------------------------------------------ T7-5 pin / 预算

test("review: 近 30 天 hits ≥5 → 自动 pin（pinned_by=review）；空 store 下可 pin 满 HOT_AUTO_LIMIT 条、按 hits 降序择优", async (t) => {
  const world = await makeWorld()
  t.after(world.cleanup)
  const { globalStore, globalRoot } = world
  const words = ["alpha", "bravo", "charlie", "delta", "echo", "foxtrot", "golf", "hotel", "india", "juliet"]
  // 10 条达标候选，hits 各不相同（5~7）；自动热层额度 8 条 → 应 pin 8 条、跳 2 条
  for (let index = 0; index < words.length; index++) {
    await globalStore.create(
      entry({
        id: `hot-${words[index]}`,
        tier: "global",
        title: `hot entry ${words[index]}`,
        body: `hot body ${words[index]}`,
        domain: "tooling",
        domainVia: "explicit",
      }),
    )
  }
  await globalStore.create(
    entry({ id: "low-hits", tier: "global", title: "lower entry", body: "lower body", domain: "tooling", domainVia: "explicit" }),
  )
  await globalStore.create(
    entry({
      id: "old-hits",
      tier: "global",
      title: "old hits entry",
      body: "old hits body",
      domain: "tooling",
      domainVia: "explicit",
    }),
  )
  await globalStore.create(
    entry({
      id: "summary-hot",
      tier: "global",
      title: "域摘要·tooling",
      body: "summary body",
      type: "summary",
      domain: "tooling",
      domainVia: "explicit",
    }),
  )
  await writeUsage(globalRoot, [
    ...words.map((word, index) => ({ id: `hot-${word}`, daysAgo: 3, count: 5 + (index % 3) })),
    { id: "low-hits", daysAgo: 1, count: 4 },
    { id: "old-hits", daysAgo: 45, count: 6 },
    { id: "summary-hot", daysAgo: 1, count: 9 },
  ])

  const result = await runReview({ globalStore, now: NOW })
  assert.deepEqual(result.errors, [])
  // 空 store、标题短：自动池应 pin 满 HOT_AUTO_LIMIT（8）条，其余进 pinBudgetSkipped
  assert.equal(result.changes.pinned.length, HOT_AUTO_LIMIT, `自动 pin 条数上限 ${HOT_AUTO_LIMIT}`)
  assert.equal(result.changes.pinned.length + result.candidates.pinBudgetSkipped.length, words.length)
  assert.equal(result.candidates.pinBudgetSkipped.length, words.length - HOT_AUTO_LIMIT)
  // 按 (hits30d, hitsTotal) 降序择优：被跳过的只能是 hits30d=5 的最低档
  for (const ref of result.candidates.pinBudgetSkipped) {
    const id = ref.split(" ").pop() as string
    const hits30d = 5 + (words.indexOf(id.replace(/^hot-/, "")) % 3)
    assert.equal(hits30d, 5, `${id} 应在最低命中档被跳过`)
  }
  // 7 次与 6 次命中的候选必须全部 pin 上
  const pinnedIds = new Set(result.changes.pinned.map((item) => item.id))
  for (const word of words) {
    const index = words.indexOf(word)
    if (5 + (index % 3) > 5) assert.ok(pinnedIds.has(`hot-${word}`), `hot-${word} 命中更高，应被 pin`)
  }

  for (const item of result.changes.pinned) {
    assert.ok(words.includes(item.id.replace(/^hot-/, "")), `${item.id} 应为达标候选`)
    const got = await globalStore.get(item.id)
    assert.equal(got?.pinned, true)
    assert.equal(got?.pinnedBy, "review")
    const raw = await readFile(join(globalRoot, "entries", `${item.id}.md`), "utf8")
    assert.ok(raw.includes("pinned_by: review"))
  }
  // INDEX.jsonl 也带 pinnedBy，context 钩子从索引读时才能区分自动/手工 pin
  const indexJsonl = await readFile(join(globalRoot, "INDEX.jsonl"), "utf8")
  const pinnedIndexLine = indexJsonl.split("\n").find((line) => line.includes('"id":"hot-alpha"'))
  assert.ok(pinnedIndexLine?.includes('"pinnedBy":"review"'), "INDEX.jsonl 应带 pinnedBy: review")
  // 未达阈值 / 窗口外 / 摘要 都不 pin
  for (const id of ["low-hits", "old-hits", "summary-hot"]) {
    const got = await globalStore.get(id)
    assert.equal(got?.pinned, false, `${id} 不应被 pin`)
    assert.equal(got?.pinnedBy, undefined)
  }
  // 统一渲染器复算：自动 pin 全部在自动预算内展示（≤ HOT_AUTO_LIMIT 条且自动行 ≤ HOT_AUTO_TOTAL_CHARS）
  const pinnedRows = (await globalStore.list()).filter((item) => item.pinned)
  const rendered = renderHotLayer(
    pinnedRows.map((item) => ({
      key: `global\u0000${item.id}`,
      id: item.id,
      label: "全局",
      title: item.title,
      pinnedBy: item.pinnedBy,
    })),
  )
  assert.equal(rendered.shownManual.length, 0)
  assert.equal(rendered.shownAuto.length, result.changes.pinned.length)
  assert.equal(rendered.hiddenAuto.length, 0, "已接受的自动 pin 必须全部能展示")
  const autoCost = result.changes.pinned.reduce((sum, item) => {
    const got = pinnedRows.find((row) => row.id === item.id) as Entry
    return sum + `- [全局] ${got.id} — ${got.title}`.length + 1
  }, 0)
  assert.ok(autoCost <= HOT_AUTO_TOTAL_CHARS, `自动行 ${autoCost} 应 ≤ ${HOT_AUTO_TOTAL_CHARS}`)
})

// ------------------------------------------------------------------ 热层渲染器（review.ts 与 context 钩子共用）

type TestHotRow = { key: string; id: string; label: string; title: string; pinnedBy?: string }

function hotRow(id: string, extra?: Partial<TestHotRow>): TestHotRow {
  return { key: `global\u0000${id}`, id, label: "全局", title: `title ${id}`, ...extra }
}

function autoBudgetUsed(rendered: ReturnType<typeof renderHotLayer>, rows: TestHotRow[]): number {
  const suffixLen = rendered.hiddenAuto.length > 0 ? `\n…（还有 ${rendered.hiddenAuto.length} 条自动 pin 未展示）`.length : 0
  const shownSet = new Set(rendered.shownAuto)
  const linesCost = rows
    .filter((row) => shownSet.has(row.key))
    .reduce((sum, row) => {
      const title = row.title.length > HOT_LINE_CHARS ? `${row.title.slice(0, HOT_LINE_CHARS)}…` : row.title
      return sum + `- [${row.label}] ${row.id} — ${title}`.length + 1
    }, 0)
  return linesCost + suffixLen
}

test("renderHotLayer: 空输入不注入；顺序 header → 手工 pin 全部 → 自动 pin；标题超 80 字截断；pinnedBy≠review 算手工", () => {
  const empty = renderHotLayer([])
  assert.equal(empty.text, "")
  assert.deepEqual(empty.shown, [])
  assert.deepEqual(empty.shownManual, [])
  assert.deepEqual(empty.shownAuto, [])
  assert.deepEqual(empty.hiddenAuto, [])

  const longTitle = "长".repeat(100)
  const rows: TestHotRow[] = [
    hotRow("auto-1", { pinnedBy: "review", title: "auto one" }),
    hotRow("manual-1", { title: "manual one" }),
    hotRow("manual-2", { pinnedBy: "owner", title: longTitle }),
    hotRow("auto-2", { pinnedBy: "review", title: "auto two" }),
  ]
  const rendered = renderHotLayer(rows)
  assert.deepEqual(rendered.shownManual, ["global\u0000manual-1", "global\u0000manual-2"])
  assert.deepEqual(rendered.shownAuto, ["global\u0000auto-1", "global\u0000auto-2"])
  assert.deepEqual(rendered.hiddenAuto, [])
  assert.deepEqual(rendered.shown, ["global\u0000manual-1", "global\u0000manual-2", "global\u0000auto-1", "global\u0000auto-2"])
  const expectedLines = [
    HOT_HEADER,
    "- [全局] manual-1 — manual one",
    `- [全局] manual-2 — ${"长".repeat(HOT_LINE_CHARS)}…`,
    "- [全局] auto-1 — auto one",
    "- [全局] auto-2 — auto two",
  ]
  assert.equal(rendered.text, expectedLines.join("\n"))
  assert.ok(!rendered.text.includes("未展示"))

  // 只有手工 pin（pinnedBy 缺失与其它值）也不受限
  const manualOnly = renderHotLayer([hotRow("m1"), hotRow("m2", { pinnedBy: "someone" })])
  assert.equal(manualOnly.shownManual.length, 2)
  assert.equal(manualOnly.shownAuto.length, 0)
  assert.ok(manualOnly.text.startsWith(`${HOT_HEADER}\n- [全局] m1 — title m1\n- [全局] m2 — title m2`))
})

test("renderHotLayer: 手工 pin 任意多条全部展示、不占额度；自动 pin 只展示前 HOT_AUTO_LIMIT 条并提示剩余（N 只算自动）", () => {
  const manualRows = Array.from({ length: 12 }, (_, index) =>
    hotRow(`m-${String(index).padStart(2, "0")}`, {
      title: `${"手工 pin 条目标题比较长一些用来占位置 ".repeat(2)}${index}`,
    }),
  )
  const autoRows = Array.from({ length: 10 }, (_, index) =>
    hotRow(`a-${String(index).padStart(2, "0")}`, { pinnedBy: "review", title: `auto ${index}` }),
  )
  // 故意交错输入：渲染后手工仍全部排在自动前面，且自动按各自原顺序取前 8
  const rows: TestHotRow[] = []
  for (let index = 0; index < 12; index++) {
    if (index < 10) rows.push(autoRows[index])
    rows.push(manualRows[index])
  }
  const rendered = renderHotLayer(rows)
  assert.equal(rendered.shownManual.length, 12, "手工 pin 全部展示")
  assert.equal(rendered.shownAuto.length, HOT_AUTO_LIMIT)
  assert.deepEqual(rendered.hiddenAuto, ["global\u0000a-08", "global\u0000a-09"], "超出上限的是最后两条自动 pin")
  assert.ok(rendered.text.endsWith("\n…（还有 2 条自动 pin 未展示）"))
  assert.ok(!rendered.text.includes("a-08"), "未展示的自动 pin 不出现在热层行里")
  // 顺序：header → 手工（原序）→ 自动（原序）；所有手工 id 都在第一条自动之前
  const lines = rendered.text.split("\n")
  assert.equal(lines[0], HOT_HEADER)
  for (let index = 0; index < 12; index++) {
    assert.ok(lines[1 + index].includes(`m-${String(index).padStart(2, "0")}`))
  }
  for (let index = 0; index < HOT_AUTO_LIMIT; index++) {
    assert.ok(lines[1 + 12 + index].includes(`a-${String(index).padStart(2, "0")}`))
  }
  // 手工行不计预算：即使总文案 > 800 也全展示；自动消费（行 + 提示）仍 ≤ HOT_AUTO_TOTAL_CHARS
  assert.ok(rendered.text.length > HOT_AUTO_TOTAL_CHARS, "含手工 pin 的总文案可以超过自动预算")
  assert.ok(autoBudgetUsed(rendered, rows) <= HOT_AUTO_TOTAL_CHARS)
})

test("renderHotLayer: 自动 pin 受 HOT_AUTO_TOTAL_CHARS 字符预算（自动行 + 未展示提示合计 ≤ 800）", () => {
  const rows = Array.from({ length: 12 }, (_, index) =>
    hotRow(`long-${String(index).padStart(2, "0")}`, {
      pinnedBy: "review",
      title: `很长的标题用来测试热层字符预算约束 ${"y".repeat(100)} ${index}`,
    }),
  )
  const rendered = renderHotLayer(rows)
  assert.ok(rendered.shownAuto.length >= 1)
  assert.ok(rendered.shownAuto.length < HOT_AUTO_LIMIT, "长标题装不满 8 条额度，应被字符预算截断")
  assert.equal(rendered.hiddenAuto.length, rows.length - rendered.shownAuto.length)
  assert.ok(rendered.text.endsWith(`\n…（还有 ${rendered.hiddenAuto.length} 条自动 pin 未展示）`))
  const used = autoBudgetUsed(rendered, rows)
  assert.ok(used <= HOT_AUTO_TOTAL_CHARS, `自动行 + 提示 ${used} 应 ≤ ${HOT_AUTO_TOTAL_CHARS}`)
  // 再多放一条（仍要带剩余提示）会超预算 → 说明已到上限
  const nextHidden = rows.find((row) => row.key === rendered.hiddenAuto[0]) as TestHotRow
  const nextTitle = nextHidden.title.length > HOT_LINE_CHARS ? `${nextHidden.title.slice(0, HOT_LINE_CHARS)}…` : nextHidden.title
  const nextCost = `- [${nextHidden.label}] ${nextHidden.id} — ${nextTitle}`.length + 1
  const remainingIfAdded = rendered.hiddenAuto.length - 1
  const suffixIfAdded = remainingIfAdded > 0 ? `\n…（还有 ${remainingIfAdded} 条自动 pin 未展示）`.length : 0
  if (rendered.shownAuto.length < HOT_AUTO_LIMIT) {
    const linesOnly = used - `\n…（还有 ${rendered.hiddenAuto.length} 条自动 pin 未展示）`.length
    assert.ok(linesOnly + nextCost + suffixIfAdded > HOT_AUTO_TOTAL_CHARS, "再放一条应超出预算")
  }
})

test("review: 手工 pin 全部展示且不占自动额度；低 hits/无使用/旧的手工 pin 也不被降级、置换或遗忘", async (t) => {
  const world = await makeWorld()
  t.after(world.cleanup)
  const { globalStore, globalRoot } = world
  const manualWords = ["alpha", "bravo", "charlie", "delta", "echo", "foxtrot"]
  // 6 条手工 pin（无 pinned_by）；其中 foxtrot 是 200 天前、从未使用的旧手工 pin
  for (let index = 0; index < manualWords.length; index++) {
    const word = manualWords[index]
    const old = word === "foxtrot"
    await globalStore.create(
      entry({
        id: `manual-${word}`,
        tier: "global",
        title: `manual pinned ${word}`,
        body: `manual body ${word}`,
        pinned: true,
        domain: "tooling",
        domainVia: "explicit",
        ...(old ? { created: iso(260), updated: iso(200) } : { updated: iso(30 - index) }),
      }),
    )
  }
  // pinned_by 非 "review" 也算手工 pin
  await globalStore.create(
    entry({
      id: "manual-other",
      tier: "global",
      title: "manual other source",
      body: "manual other body",
      pinned: true,
      pinnedBy: "owner",
      domain: "tooling",
      domainVia: "explicit",
      updated: iso(28),
    }),
  )
  // 8 条达标候选（近 30 天 5~7 次）：自动池额度 8 条全空 → 应全部 pin（手工 pin 不占额度）
  const hotWords = ["one", "two", "three", "four", "five", "six", "seven", "eight"]
  for (const word of hotWords) {
    await globalStore.create(
      entry({
        id: `hot-${word}`,
        tier: "global",
        title: `hot candidate ${word}`,
        body: `hot body ${word}`,
        domain: "tooling",
        domainVia: "explicit",
      }),
    )
  }
  await writeUsage(
    globalRoot,
    hotWords.map((word, index) => ({ id: `hot-${word}`, daysAgo: 2, count: 5 + (index % 3) })),
  )

  const result = await runReview({ globalStore, now: NOW })
  assert.deepEqual(result.errors, [])
  assert.equal(result.changes.pinned.length, hotWords.length, "手工 pin 不占额度 → 8 条候选全部可 pin")
  assert.equal(result.candidates.pinBudgetSkipped.length, 0)
  assert.equal(result.changes.unpinned.length, 0, "手工 pin 永不自动降")
  assert.equal(result.candidates.unpin.length, 0)

  // 人工 pin 原值不变（含 200 天无使用的旧手工 pin 与 pinned_by≠review 的）
  for (const word of manualWords) {
    const got = await globalStore.get(`manual-${word}`)
    assert.equal(got?.pinned, true, `manual-${word} 应保持 pin`)
    assert.equal(got?.pinnedBy, undefined)
  }
  const other = await globalStore.get("manual-other")
  assert.equal(other?.pinned, true)
  assert.equal(other?.pinnedBy, "owner")

  // 统一渲染器复算：7 条手工 pin（含旧 pin）全部展示且排在自动 pin 之前；8 条自动 pin 全在自动预算内
  const pinnedRows = (await globalStore.list()).filter((item) => item.pinned)
  const rows = pinnedRows.map((item) => ({
    key: `global\u0000${item.id}`,
    id: item.id,
    label: "全局",
    title: item.title,
    pinnedBy: item.pinnedBy,
  }))
  const rendered = renderHotLayer(rows)
  assert.equal(rendered.shownManual.length, manualWords.length + 1, "手工 pin 全部展示")
  assert.equal(rendered.shownAuto.length, hotWords.length)
  assert.equal(rendered.hiddenAuto.length, 0)
  assert.ok(rendered.text.startsWith(HOT_HEADER))
  const otherPos = rendered.text.indexOf("manual-other")
  const hotPos = rendered.text.indexOf("hot-one")
  assert.ok(otherPos > HOT_HEADER.length && hotPos > otherPos, "手工 pin 行应排在自动 pin 行之前")
  assert.ok(!rendered.text.includes("未展示"), "自动 pin 全展示，不应有截断提示")
  assert.ok(autoBudgetUsed(rendered, rows) <= HOT_AUTO_TOTAL_CHARS)

  // INDEX.jsonl：每行带 pinnedBy；自动 pin 为 "review"，手工 pin 为空串（context 钩子据此区分，且旧索引缺字段会回退全量读）
  const indexJsonl = await readFile(join(globalRoot, "INDEX.jsonl"), "utf8")
  const indexLines = indexJsonl.split("\n").filter((line) => line.trim().length > 0)
  assert.ok(indexLines.find((line) => line.includes('"id":"hot-one"'))?.includes('"pinnedBy":"review"'))
  assert.ok(indexLines.find((line) => line.includes('"id":"manual-alpha"'))?.includes('"pinnedBy":""'))
  assert.ok(indexLines.every((line) => line.includes('"pinnedBy"')))
})

test("review: 自动池满（8 条auto）时，高 hits 候选置换最低 (hits30d,hitsTotal) 的既有自动 pin；dry_run 同模拟、幂等", async (t) => {
  const world = await makeWorld()
  t.after(world.cleanup)
  const { globalStore, globalRoot } = world
  const autoWords = ["alpha", "bravo", "charlie", "delta", "echo", "foxtrot", "golf", "low"]
  for (const word of autoWords) {
    await globalStore.create(
      entry({
        id: `auto-${word}`,
        tier: "global",
        title: `auto pinned ${word}`,
        body: `auto body ${word}`,
        pinned: true,
        pinnedBy: "review",
        domain: "tooling",
        domainVia: "explicit",
        updated: iso(10),
      }),
    )
  }
  // 手工 pin（低使用/旧）也不可被置换
  await globalStore.create(
    entry({
      id: "manual-keeper",
      tier: "global",
      title: "manual keeper",
      body: "manual keeper body",
      pinned: true,
      domain: "tooling",
      domainVia: "explicit",
      created: iso(260),
      updated: iso(200),
    }),
  )
  // 新候选：近 30 天 9 次（高于既有 8 条 auto 的 5~6 次）
  await globalStore.create(
    entry({
      id: "hot-big",
      tier: "global",
      title: "hot big newcomer",
      body: "hot big body",
      domain: "tooling",
      domainVia: "explicit",
      updated: iso(1),
    }),
  )
  await writeUsage(globalRoot, [
    ...autoWords.map((word) => ({ id: `auto-${word}`, daysAgo: 5, count: word === "low" ? 5 : 6 })),
    { id: "hot-big", daysAgo: 1, count: 9 },
  ])

  const before = await snapshotEntries(globalRoot)
  const dry = await runReview({ globalStore, now: NOW, dryRun: true })
  assert.equal(dry.dryRun, true)
  assert.equal(dry.changes.written, 0)
  assert.equal(dry.changes.pinned.length, 1)
  assert.equal(dry.changes.pinned[0].id, "hot-big")
  assert.equal(dry.changes.pinned[0].replaced, "auto-low")
  assert.equal(dry.changes.unpinned.length, 1)
  assert.equal(dry.changes.unpinned[0].id, "auto-low")
  assert.equal(dry.changes.unpinned[0].reason, "displaced")
  assert.equal(dry.changes.unpinned[0].replacedBy, "hot-big")
  assert.equal(dry.candidates.pinBudgetSkipped.length, 0)
  assert.deepEqual(await snapshotEntries(globalRoot), before, "dry_run 不改文件")

  const result = await runReview({ globalStore, now: NOW })
  assert.deepEqual(result.errors, [])
  assert.equal(result.changes.pinned.length, 1)
  assert.equal(result.changes.pinned[0].id, "hot-big")
  assert.equal(result.changes.pinned[0].replaced, "auto-low")
  assert.equal(result.changes.unpinned.length, 1)
  assert.equal(result.changes.unpinned[0].id, "auto-low")
  assert.equal(result.changes.unpinned[0].reason, "displaced")
  assert.equal(result.changes.unpinned[0].replacedBy, "hot-big")
  assert.equal(result.candidates.pinBudgetSkipped.length, 0)

  const big = await globalStore.get("hot-big")
  assert.equal(big?.pinned, true)
  assert.equal(big?.pinnedBy, "review")
  const low = await globalStore.get("auto-low")
  assert.equal(low?.pinned, false)
  assert.equal(low?.pinnedBy, undefined)
  assert.equal(low?.updated, iso(10), "被置换 unpin 不改 updated")
  assert.equal(big?.updated, iso(1), "pin 不改 updated")
  const lowRaw = await readFile(join(globalRoot, "entries", "auto-low.md"), "utf8")
  assert.ok(!lowRaw.includes("pinned: true") && !lowRaw.includes("pinned_by"))
  const bigRaw = await readFile(join(globalRoot, "entries", "hot-big.md"), "utf8")
  assert.ok(bigRaw.includes("pinned: true") && bigRaw.includes("pinned_by: review"))
  // 自动池仍 8 条；手工 pin 不动；被置换条目留 history 快照可回滚
  const pinnedAll = (await globalStore.list()).filter((item) => item.pinned)
  assert.equal(pinnedAll.filter((item) => item.pinnedBy === "review").length, HOT_AUTO_LIMIT)
  assert.equal(pinnedAll.filter((item) => item.pinnedBy !== "review").length, 1)
  assert.equal((await globalStore.get("manual-keeper"))?.pinned, true)
  assert.equal((await globalStore.get("manual-keeper"))?.pinnedBy, undefined)
  assert.ok((await readDirSafe(join(globalRoot, "history", "auto-low"))).length >= 1)

  // 第二次跑：幂等（auto-low 虽 hits30d=5 达标，但自动池已满且不优于最低的 6 次自动 pin → 不置换）
  const afterFirst = await snapshotEntries(globalRoot)
  const second = await runReview({ globalStore, now: NOW })
  assertNoChanges(second.changes)
  assert.deepEqual(await snapshotEntries(globalRoot), afterFirst)
  assert.ok(second.candidates.pinBudgetSkipped.includes("[全局] auto-low"))
})

test("review: 不严格优于最低自动 pin 的候选不置换（进 pinBudgetSkipped）；hits30d 相同但 hitsTotal 更高可置换", async (t) => {
  const world = await makeWorld()
  t.after(world.cleanup)
  const { globalStore, globalRoot } = world
  const autoWords = ["alpha", "bravo", "charlie", "delta", "echo", "foxtrot", "golf", "low"]
  for (const word of autoWords) {
    await globalStore.create(
      entry({
        id: `auto-${word}`,
        tier: "global",
        title: `auto pinned ${word}`,
        body: `auto body ${word}`,
        pinned: true,
        pinnedBy: "review",
        domain: "tooling",
        domainVia: "explicit",
        updated: iso(10),
      }),
    )
  }
  await globalStore.create(
    entry({ id: "hot-more", tier: "global", title: "hot more total", body: "hot more body", domain: "tooling", domainVia: "explicit", updated: iso(1) }),
  )
  await globalStore.create(
    entry({ id: "hot-tie", tier: "global", title: "hot tie low total", body: "hot tie body", domain: "tooling", domainVia: "explicit", updated: iso(0) }),
  )
  await writeUsage(globalRoot, [
    ...autoWords.map((word) => ({ id: `auto-${word}`, daysAgo: 5, count: word === "low" ? 5 : 6 })),
    // 最低的既有 auto pin：hits30d=5、hitsTotal=6（多出来的一次来自 100 天前）
    { id: "auto-low", daysAgo: 100, count: 1 },
    // hot-more：hits30d=5、hitsTotal=7 → 严格优于 (5,6)；hot-tie：(5,5) → 不优于任何自动 pin
    { id: "hot-more", daysAgo: 1, count: 5 },
    { id: "hot-more", daysAgo: 100, count: 2 },
    { id: "hot-tie", daysAgo: 1, count: 5 },
  ])

  const result = await runReview({ globalStore, now: NOW })
  assert.deepEqual(result.errors, [])
  // hot-more 置换掉 auto-low（(5,7) > (5,6)）
  assert.deepEqual(result.changes.pinned.map((item) => `${item.id}<-${item.replaced}`), ["hot-more<-auto-low"])
  assert.deepEqual(
    result.changes.unpinned.map((item) => `${item.id}:${item.reason}:${item.replacedBy}`),
    ["auto-low:displaced:hot-more"],
  )
  // hot-tie 不严格优于当前最低的自动 pin → 只进 pinBudgetSkipped，不置换
  assert.deepEqual(result.candidates.pinBudgetSkipped, ["[全局] hot-tie"])
  assert.equal((await globalStore.get("hot-tie"))?.pinned, false)
  assert.equal((await globalStore.get("auto-low"))?.pinned, false)
  const pinnedAutos = (await globalStore.list()).filter((item) => item.pinned && item.pinnedBy === "review")
  assert.equal(pinnedAutos.length, HOT_AUTO_LIMIT)
  assert.ok(pinnedAutos.some((item) => item.id === "hot-more"))
  assert.ok(!pinnedAutos.some((item) => item.id === "hot-tie"))
})

test("review: 长标题候选受 HOT_AUTO_TOTAL_CHARS 预算约束（含未展示提示 ≤ 800），接受者必能展示、被拒者必有提示", async (t) => {
  const world = await makeWorld()
  t.after(world.cleanup)
  const { globalStore, globalRoot } = world
  const words = ["alpha", "bravo", "charlie", "delta", "echo", "foxtrot", "golf", "hotel"]
  const longTitle = "很长的标题用来测试热层字符预算约束".repeat(6) // 36 字，触发 80 字截断
  for (let index = 0; index < words.length; index++) {
    await globalStore.create(
      entry({
        id: `long-${words[index]}`,
        tier: "global",
        title: `${longTitle} ${words[index]} ${"x".repeat(30)}`,
        body: `long body ${words[index]}`,
        domain: "tooling",
        domainVia: "explicit",
      }),
    )
  }
  await writeUsage(
    globalRoot,
    words.map((word, index) => ({ id: `long-${word}`, daysAgo: 2, count: 6 + (index % 3) })),
  )

  const result = await runReview({ globalStore, now: NOW })
  assert.deepEqual(result.errors, [])
  assert.ok(result.changes.pinned.length >= 1, "预算内至少能 pin 一条")
  assert.ok(result.changes.pinned.length < HOT_AUTO_LIMIT, "长标题装不满 8 条额度（受字符预算约束）")
  assert.equal(result.changes.pinned.length + result.candidates.pinBudgetSkipped.length, words.length)
  assert.equal(result.candidates.pinBudgetSkipped.length, words.length - result.changes.pinned.length)

  // 统一渲染器复算：被接受的自动 pin 全部展示；未接受的在 hiddenAuto 且有提示；自动行 + suffix ≤ 800
  const pinnedRows = (await globalStore.list()).filter((item) => item.pinned)
  const rows = pinnedRows.map((item) => ({
    key: `global\u0000${item.id}`,
    id: item.id,
    label: "全局",
    title: item.title,
    pinnedBy: item.pinnedBy,
  }))
  const rendered = renderHotLayer(rows)
  assert.equal(rendered.shownManual.length, 0)
  assert.equal(rendered.shownAuto.length, result.changes.pinned.length)
  // 未接受的候选保持未 pin，不进热层（热层里只有已接受者）→ 无未展示提示
  assert.equal(rendered.hiddenAuto.length, 0)
  assert.ok(!rendered.text.includes("未展示"))
  assert.ok(
    autoBudgetUsed(rendered, rows) <= HOT_AUTO_TOTAL_CHARS,
    `自动行（+提示）应 ≤ ${HOT_AUTO_TOTAL_CHARS}`,
  )
  // 再加一条未 pin 的长标题候选进自动预算验证：自动行 + 未展示提示仍 ≤ 800（预算边界由渲染器测试覆盖）
})

// ------------------------------------------------------------------ T7-5 unpin

test("review: pinned_by=review 且 90 天无使用 → unpin；人工 pin 不动", async (t) => {
  const world = await makeWorld()
  t.after(world.cleanup)
  const { globalStore, globalRoot } = world
  const base = (id: string, extra: Partial<Entry>) =>
    entry({ id, tier: "global", title: `entry ${id}`, body: `body ${id} detail`, domain: "tooling", domainVia: "explicit", ...extra })
  await globalStore.create(base("auto-idle", { pinned: true, pinnedBy: "review" }))
  await globalStore.create(base("auto-never", { pinned: true, pinnedBy: "review" }))
  await globalStore.create(base("auto-fresh", { pinned: true, pinnedBy: "review" }))
  await globalStore.create(
    base("manual-old", { pinned: true, created: iso(260), updated: iso(200) }),
  )
  await globalStore.create(base("manual-other", { pinned: true, pinnedBy: "owner" }))
  await writeUsage(globalRoot, [
    { id: "auto-idle", daysAgo: 100, count: 1 },
    { id: "auto-fresh", daysAgo: 10, count: 2 },
  ])

  const result = await runReview({ globalStore, now: NOW })
  assert.deepEqual(result.changes.unpinned.map((item) => item.id).sort(), ["auto-idle", "auto-never"])
  const idle = await globalStore.get("auto-idle")
  assert.equal(idle?.pinned, false)
  assert.equal(idle?.pinnedBy, undefined)
  const idleRaw = await readFile(join(globalRoot, "entries", "auto-idle.md"), "utf8")
  assert.ok(!idleRaw.includes("pinned_by"), "unpin 后应清掉 pinned_by 字段")
  assert.ok(!idleRaw.includes("pinned: true"))
  for (const id of ["auto-fresh", "manual-old", "manual-other"]) {
    const got = await globalStore.get(id)
    assert.equal(got?.pinned, true, `${id} 应保持 pin`)
  }
  assert.equal((await globalStore.get("manual-other"))?.pinnedBy, "owner")
  assert.ok(await globalStore.get("manual-old"), "人工 pin 的旧条目不被遗忘")
})

// ------------------------------------------------------------------ T7-6 遗忘

test("review: 180 天未更新且未使用 → archive（≤10 条，最旧优先，可恢复；pinned/summary/近期使用不动）", async (t) => {
  const world = await makeWorld()
  t.after(world.cleanup)
  const { globalStore, globalRoot } = world
  const words = [
    "alpha", "bravo", "charlie", "delta", "echo", "foxtrot",
    "golf", "hotel", "india", "juliet", "kilo", "lima",
  ]
  for (let index = 0; index < words.length; index++) {
    const word = words[index]
    const age = 190 + (index + 1) * 5 // 195 ~ 250 天
    await globalStore.create(
      entry({
        id: `legacy-${word}`,
        tier: "global",
        title: `legacy ${word} record`,
        body: `details for ${word} only`,
        domain: "tooling",
        domainVia: "explicit",
        created: iso(age),
        updated: iso(age),
      }),
    )
  }
  await globalStore.create(
    entry({ id: "recent-one", tier: "global", title: "recent part", body: "recent body", domain: "tooling", domainVia: "explicit" }),
  )
  await globalStore.create(
    entry({
      id: "old-pinned",
      tier: "global",
      title: "old pinned",
      body: "old pinned body",
      pinned: true,
      domain: "tooling",
      domainVia: "explicit",
      created: iso(200),
      updated: iso(200),
    }),
  )
  await globalStore.create(
    entry({
      id: "old-summary",
      tier: "global",
      title: "old summary",
      body: "old summary body",
      type: "summary",
      domain: "tooling",
      domainVia: "explicit",
      created: iso(200),
      updated: iso(200),
    }),
  )
  await globalStore.create(
    entry({
      id: "old-used",
      tier: "global",
      title: "old but used",
      body: "old but used body",
      domain: "tooling",
      domainVia: "explicit",
      created: iso(200),
      updated: iso(200),
    }),
  )
  await writeUsage(globalRoot, [{ id: "old-used", daysAgo: 10, count: 1 }])

  const result = await runReview({ globalStore, now: NOW })
  assert.equal(result.changes.archived.length, 10, "单次归档上限 10 条")
  const archivedIds = result.changes.archived.map((item) => item.id).sort()
  // 最旧的 10 条 = index 2..11（age 205 ~ 250）
  const expected = words.slice(2).map((word) => `legacy-${word}`).sort()
  assert.deepEqual(archivedIds, expected)

  for (const id of archivedIds) {
    assert.equal(await globalStore.get(id), undefined, `${id} 应从 entries/ 移走`)
  }
  for (const id of ["legacy-alpha", "legacy-bravo", "recent-one", "old-pinned", "old-summary", "old-used"]) {
    assert.ok(await globalStore.get(id), `${id} 不应被归档`)
  }
  // archive 里能找到（带 @时间戳，不覆盖）
  const archivedFiles = (await readDirSafe(join(globalRoot, "archive"))).filter((file) => file.endsWith(".md"))
  assert.equal(archivedFiles.length, 10)
  for (const id of archivedIds) {
    const match = archivedFiles.find((file) => file.startsWith(`${id}@`))
    assert.ok(match, `archive/ 里应有 ${id}@<时间戳>.md`)
    const raw = await readFile(join(globalRoot, "archive", match as string), "utf8")
    assert.ok(raw.includes(`id: ${id}`))
  }
})

// ------------------------------------------------------------------ T7-7 近重复合并

test("review: 近重复合并（标题/正文 Jaccard 阈值、canonical 取较新或正文较长）；低相似只列候选", async (t) => {
  const world = await makeWorld()
  t.after(world.cleanup)
  const { globalStore, globalRoot } = world
  const base = (id: string, extra: Partial<Entry>) =>
    entry({ id, tier: "global", domain: "tooling", domainVia: "explicit", ...extra })

  // 标题近似：J = 10/11 ≈ 0.91
  await globalStore.create(
    base("merge-a", {
      title: "Windows 终端中文乱码解决方法",
      body: "正文甲：处理编码问题，步骤先检查代码页与控制台字体设置。",
      updated: iso(2),
    }),
  )
  await globalStore.create(
    base("merge-b", {
      title: "Windows 终端中文乱码解决方法（补充）",
      body: "正文乙：另一份不同的记录，谈一下其它环境细节和排查顺序。",
      updated: iso(20),
    }),
  )
  // 正文近似：15 个共享英文词元 + 2 个额外词元 → J = 15/17 ≈ 0.88；updated 并列 → 正文更长者 canonical
  const shared = "connection pool parameters timeout retry queue limit worker thread cache expire idle max total active pending"
  await globalStore.create(
    base("body-c", {
      title: "数据库连接池参数记录甲",
      body: `${shared} extraalpha extrabeta`,
      updated: iso(5),
    }),
  )
  await globalStore.create(
    base("body-d", {
      title: "完全不同的另一个标题内容说明",
      body: shared,
      updated: iso(5),
    }),
  )
  // 待合并候选：标题 J = 10/14 ≈ 0.71（≥0.5 且 <0.75），正文不相似
  await globalStore.create(
    base("cand-e", {
      title: "数据库连接超时重试配置说明",
      body: "数据库连接超时重试第一份记录：只谈现象与日志定位。",
    }),
  )
  await globalStore.create(
    base("cand-f", {
      title: "数据库连接超时重试配置指南",
      body: "另一份完全不同的正文：说明服务器配置项和部署步骤。",
    }),
  )

  const result = await runReview({ globalStore, now: NOW })
  assert.deepEqual(result.changes.merged.map((item) => `${item.id}->${item.supersededBy}`).sort(), [
    "body-d->body-c",
    "merge-b->merge-a",
  ])
  const b = await globalStore.get("merge-b")
  assert.equal(b?.status, "superseded")
  assert.equal(b?.supersededBy, "merge-a")
  const d = await globalStore.get("body-d")
  assert.equal(d?.status, "superseded")
  assert.equal(d?.supersededBy, "body-c")
  // 未误伤
  for (const id of ["merge-a", "body-c", "cand-e", "cand-f"]) {
    assert.equal((await globalStore.get(id))?.status, "active", `${id} 应保持 active`)
  }
  // 覆盖前旧版本进 history/（可恢复）
  const historyFiles = await readDirSafe(join(globalRoot, "history", "merge-b"))
  assert.ok(historyFiles.length >= 1, "被改写的条目应留 history 快照")
  // 低相似只列候选，不动
  assert.ok(
    result.candidates.mergeReview.some(
      (item) => (item.a === "cand-e" && item.b === "cand-f") || (item.a === "cand-f" && item.b === "cand-e"),
    ),
  )
  assert.equal(result.candidates.autoMerge.length, 2)
  assert.ok(result.reportPath)
  const report = await readFile(result.reportPath as string, "utf8")
  assert.ok(report.includes("待合并候选"))
  assert.ok(report.includes("cand-e") && report.includes("cand-f"))
})

// ------------------------------------------------------------------ T7-7 孤儿域归并

test("review: 孤儿域（自建、active<2）相似度 ≥25% → 自动改 domain 并入；内置域/低相似只报告", async (t) => {
  const world = await makeWorld()
  t.after(world.cleanup)
  const { globalStore } = world
  const base = (id: string, extra: Partial<Entry>) =>
    entry({ id, tier: "global", domainVia: "explicit", updated: iso(5), ...extra })

  await globalStore.create(
    base("tool-1", {
      title: "opencode 插件加载顺序说明",
      body: "插件加载顺序说明：入口先解析依赖再初始化，注意配置目录只读。",
      tags: ["opencode", "plugin"],
      domain: "tooling",
    }),
  )
  await globalStore.create(
    base("tool-2", {
      title: "opencode 插件依赖检查清单",
      body: "插件依赖检查清单：逐项核对版本号和安装路径，缺一个就报错。",
      tags: ["opencode", "plugin"],
      domain: "tooling",
    }),
  )
  await globalStore.create(
    base("tool-3", {
      title: "opencode 插件目录结构规范",
      body: "插件目录结构规范：每条记忆一个文件，索引只是可重建缓存。",
      tags: ["opencode", "plugin"],
      domain: "tooling",
    }),
  )
  await globalStore.create(
    base("orphan-1", {
      title: "opencode 插件加载顺序与依赖检查说明",
      body: "插件加载顺序与依赖检查说明：入口先解析依赖再初始化，核对版本号和安装路径，注意配置目录只读。",
      tags: ["opencode", "plugin"],
      domain: "legacy-tool",
    }),
  )
  await globalStore.create(
    base("builtin-orphan", {
      title: "基金定投回撤记录",
      body: "投资组合的定投回撤记录与再平衡阈值说明。",
      tags: ["fund"],
      domain: "investment",
    }),
  )

  const result = await runReview({ globalStore, now: NOW })
  assert.deepEqual(
    result.changes.domains.map((item) => `${item.id}:${item.from}->${item.to}`),
    ["orphan-1:legacy-tool->tooling"],
  )
  const orphan = await globalStore.get("orphan-1")
  assert.equal(orphan?.domain, "tooling")
  assert.equal(orphan?.domainVia, "content")
  assert.ok((orphan?.domainScore ?? 0) >= 0.25)
  // 内置域孤儿（investment，仅 1 条）即使存在也不自动归并
  const builtin = await globalStore.get("builtin-orphan")
  assert.equal(builtin?.domain, "investment")
  assert.ok(result.candidates.orphanSkipped.some((item) => item.domain === "investment"))
})

test("review: 内置域孤儿即使相似度很高也不自动归并（只报告）", async (t) => {
  const world = await makeWorld()
  t.after(world.cleanup)
  const { globalStore } = world
  const base = (id: string, extra: Partial<Entry>) =>
    entry({ id, tier: "global", domainVia: "explicit", updated: iso(5), tags: ["opencode", "plugin"], ...extra })
  await globalStore.create(
    base("t1", { title: "opencode 插件加载顺序说明", body: "插件加载顺序说明：入口先解析依赖再初始化。", domain: "tooling" }),
  )
  await globalStore.create(
    base("t2", { title: "opencode 插件依赖检查清单", body: "插件依赖检查清单：逐项核对版本号和安装路径。", domain: "tooling" }),
  )
  await globalStore.create(
    base("inv1", {
      title: "opencode 插件加载顺序说明（补充）",
      body: "插件加载顺序说明：入口先解析依赖再初始化，再补充说明顺序。",
      domain: "investment",
    }),
  )
  const result = await runReview({ globalStore, now: NOW })
  assert.equal(result.changes.domains.length, 0)
  assert.equal((await globalStore.get("inv1"))?.domain, "investment")
  const skipped = result.candidates.orphanSkipped.find((item) => item.domain === "investment")
  assert.ok(skipped)
  assert.equal(skipped?.reason, "内置域不自动归并")
})

// ------------------------------------------------------------------ T7-8 跨项目晋升

test("review: 跨项目晋升——两个项目层同主题 → 全局新建「跨项目共性：…」，来源 related 回写；重复跑不重复建", async (t) => {
  const world = await makeWorld()
  t.after(world.cleanup)
  const { globalStore, projectStore, otherStore, globalRoot, projectRoot, otherRoot } = world

  await projectStore.create(
    entry({
      id: "wecom-a",
      tier: "project",
      title: "企业微信机器人 Webhook 发送消息 踩坑",
      body: "A 项目里的企业微信机器人 webhook 发送消息踩坑记录：签名校验与超时重试。",
      tags: ["wecom", "webhook"],
      projects: ["projA"],
      domain: "tooling",
      domainVia: "explicit",
      updated: iso(3),
    }),
  )
  await otherStore.create(
    entry({
      id: "wecom-b",
      tier: "project",
      title: "企业微信机器人 Webhook 发送消息 注意点",
      body: "B 项目里的企业微信机器人 webhook 发送消息注意点：限流频率与重试间隔。",
      tags: ["wecom", "webhook"],
      projects: ["projB"],
      domain: "tooling",
      domainVia: "explicit",
      updated: iso(4),
    }),
  )
  await otherStore.create(
    entry({
      id: "unrelated-b",
      tier: "project",
      title: "excel pivot table formatting",
      body: "unrelated spreadsheet formatting note",
      tags: ["misc"],
      projects: ["projB"],
      domain: "delivery",
      domainVia: "explicit",
    }),
  )
  // 登记 projB（通过 registerProject 落到 <global>/projects.json）
  assert.equal(await registerProject(globalRoot, otherRoot), true)

  const first = await runReview({ globalStore, projectStore, now: NOW })
  assert.deepEqual(first.errors, [])
  assert.equal(first.changes.promoted.length, 1)
  const promoted = first.changes.promoted[0]
  assert.equal(promoted.created, true)
  assert.equal(promoted.globalId, promoted.globalId.toLowerCase())
  const globalEntry = await globalStore.get(promoted.globalId)
  assert.ok(globalEntry, "全局层应新建晋升条目")
  assert.ok(globalEntry?.title.startsWith("跨项目共性："))
  assert.equal(globalEntry?.type, "fact")
  assert.equal(globalEntry?.status, "active")
  assert.deepEqual([...(globalEntry?.tags ?? [])].sort(), ["webhook", "wecom"])
  assert.ok(globalEntry?.projects.includes("projA"))
  assert.ok(globalEntry?.projects.includes("projB"))
  assert.equal(globalEntry?.domain, "tooling")
  assert.ok(globalEntry?.body.includes("wecom-a") && globalEntry?.body.includes("wecom-b"))
  assert.ok(globalEntry?.related.includes("wecom-a") && globalEntry?.related.includes("wecom-b"))
  // 来源条目 related 回写
  const a = await projectStore.get("wecom-a")
  const b = await otherStore.get("wecom-b")
  assert.ok(a?.related.includes(promoted.globalId))
  assert.ok(b?.related.includes(promoted.globalId))
  // 不相关条目不被动
  const unrelated = await otherStore.get("unrelated-b")
  assert.deepEqual(unrelated?.related, [])
  // 签名写入 state
  assert.deepEqual(first.state.promoted_signatures, [promoted.signature])

  // 第二次跑：不重复建、不重复关联
  const globalBefore = (await globalStore.list()).length
  const second = await runReview({ globalStore, projectStore, now: NOW })
  assert.equal(second.changes.promoted.length, 0)
  assert.equal((await globalStore.list()).length, globalBefore)
  assert.ok(second.candidates.skippedPromoted.includes(promoted.signature))
  const a2 = await projectStore.get("wecom-a")
  assert.equal(a2?.related.filter((id) => id === promoted.globalId).length, 1)
  // 其他项目层没有因非晋升原因被改（只读）
  const otherRaw = await snapshotEntries(otherRoot)
  assert.ok(Object.keys(otherRaw).length === 2)
  assert.ok(projectRoot.length > 0)
})

test("review: 跨项目晋升——全局已有近似 → 只加 related，不新建", async (t) => {
  const world = await makeWorld()
  t.after(world.cleanup)
  const { globalStore, projectStore, otherStore, globalRoot, otherRoot } = world

  await globalStore.create(
    entry({
      id: "cross-existing",
      tier: "global",
      title: "跨项目共性：deploy script rollback steps guide",
      body: "既有全局条目",
      tags: ["deploy", "rollback"],
      projects: ["projA", "projB"],
      domain: "tooling",
      domainVia: "explicit",
      updated: iso(2),
    }),
  )
  await projectStore.create(
    entry({
      id: "deploy-a",
      tier: "project",
      title: "deploy script rollback steps guide",
      body: "A 项目的部署脚本回滚步骤记录，含前置检查与验证。",
      tags: ["deploy", "rollback"],
      domain: "tooling",
      domainVia: "explicit",
    }),
  )
  await otherStore.create(
    entry({
      id: "deploy-b",
      tier: "project",
      title: "deploy script rollback steps guide notes",
      body: "B 项目的部署脚本回滚步骤注意事项，含失败恢复。",
      tags: ["deploy", "rollback"],
      domain: "tooling",
      domainVia: "explicit",
    }),
  )
  assert.equal(await registerProject(globalRoot, otherRoot), true)

  const result = await runReview({ globalStore, projectStore, now: NOW })
  assert.equal(result.changes.promoted.length, 1)
  assert.equal(result.changes.promoted[0].created, false)
  assert.equal(result.changes.promoted[0].globalId, "cross-existing")
  assert.equal((await globalStore.list()).length, 1, "不应新建第二条全局条目")
  const existing = await globalStore.get("cross-existing")
  assert.ok(existing?.related.includes("deploy-a") && existing?.related.includes("deploy-b"))
  assert.ok((await projectStore.get("deploy-a"))?.related.includes("cross-existing"))
  assert.ok((await otherStore.get("deploy-b"))?.related.includes("cross-existing"))
})

// ------------------------------------------------------------------ T7-9 幂等 / state / 报告

test("review: 幂等——同状态第二次运行零变更，条目与 state 不变", async (t) => {
  const world = await makeWorld()
  t.after(world.cleanup)
  const { globalStore, projectStore, otherStore, globalRoot, projectRoot, otherRoot } = world

  await globalStore.create(
    entry({ id: "hot-alpha", tier: "global", title: "hot entry alpha", body: "hot body alpha", domain: "tooling", domainVia: "explicit" }),
  )
  await globalStore.create(
    entry({
      id: "dusty-omega",
      tier: "global",
      title: "legacy omega record",
      body: "details for omega only",
      domain: "tooling",
      domainVia: "explicit",
      created: iso(260),
      updated: iso(200),
    }),
  )
  await globalStore.create(
    entry({
      id: "dup-new",
      tier: "global",
      title: "Windows 终端中文乱码解决方法",
      body: "正文甲：处理编码问题，步骤先检查代码页与控制台字体设置。",
      domain: "tooling",
      domainVia: "explicit",
      updated: iso(2),
    }),
  )
  await globalStore.create(
    entry({
      id: "dup-old",
      tier: "global",
      title: "Windows 终端中文乱码解决方法（补充）",
      body: "正文乙：另一份不同的记录，谈一下其它环境细节和排查顺序。",
      domain: "tooling",
      domainVia: "explicit",
      updated: iso(20),
    }),
  )
  await writeUsage(globalRoot, [{ id: "hot-alpha", daysAgo: 2, count: 5 }])
  await projectStore.create(
    entry({
      id: "deploy-a",
      tier: "project",
      title: "deploy script rollback steps guide",
      body: "A 项目的部署脚本回滚步骤记录。",
      tags: ["deploy", "rollback"],
      domain: "tooling",
      domainVia: "explicit",
    }),
  )
  await otherStore.create(
    entry({
      id: "deploy-b",
      tier: "project",
      title: "deploy script rollback steps guide notes",
      body: "B 项目的部署脚本回滚步骤注意事项。",
      tags: ["deploy", "rollback"],
      domain: "tooling",
      domainVia: "explicit",
    }),
  )
  assert.equal(await registerProject(globalRoot, otherRoot), true)

  const first = await runReview({ globalStore, projectStore, now: NOW })
  assert.deepEqual(first.errors, [])
  assert.equal(first.changes.pinned.length, 1)
  assert.equal(first.changes.archived.length, 1)
  assert.equal(first.changes.merged.length, 1)
  assert.equal(first.changes.promoted.length, 1)
  assert.ok(first.changes.promoted[0].created)

  const snapGlobal = await snapshotEntries(globalRoot)
  const snapProject = await snapshotEntries(projectRoot)
  const snapOther = await snapshotEntries(otherRoot)
  const stateText = await readFile(reviewStatePath(globalRoot), "utf8")

  const second = await runReview({ globalStore, projectStore, now: NOW })
  assert.deepEqual(second.errors, [])
  assertNoChanges(second.changes)
  assert.deepEqual(await snapshotEntries(globalRoot), snapGlobal)
  assert.deepEqual(await snapshotEntries(projectRoot), snapProject)
  assert.deepEqual(await snapshotEntries(otherRoot), snapOther)
  assert.equal(await readFile(reviewStatePath(globalRoot), "utf8"), stateText)
  // 第二次也写报告（同分钟不覆盖第一份）
  assert.ok(first.reportPath && second.reportPath)
  assert.notEqual(first.reportPath, second.reportPath)
})

test("review: state 更新与报告/REVIEW.md 落盘（保留 interval_days，清提醒字段）", async (t) => {
  const world = await makeWorld()
  t.after(world.cleanup)
  const { globalStore, globalRoot } = world
  await globalStore.create(
    entry({ id: "plain-one", tier: "global", title: "plain entry", body: "plain body", domain: "tooling", domainVia: "explicit" }),
  )
  // 已有 state：周期 14 天、今天刚提醒过
  await writeReviewState(globalRoot, {
    interval_days: 14,
    last_run: "2026-12-07",
    next_due: "2026-12-21",
    last_reminded_date: TODAY,
    promoted_signatures: ["old-signature"],
  })

  const result = await runReview({ globalStore, now: NOW })
  assert.deepEqual(result.errors, [])
  assert.equal(result.state.interval_days, 14)
  assert.equal(result.state.last_run, TODAY)
  assert.equal(result.state.next_due, addDays(TODAY, 14))
  assert.equal(result.state.last_reminded_date, null)
  assert.deepEqual(result.state.promoted_signatures, ["old-signature"])

  const onDisk = await readReviewStateFile(reviewStatePath(globalRoot), TODAY)
  assert.deepEqual(onDisk, result.state)

  // 报告文件名 reviews/YYYYMMDD-HHmm.md，内容含变更/理由/回滚
  assert.ok(result.reportPath)
  assert.ok(result.reportPath?.replace(/\\/g, "/").endsWith("reviews/20261221-1030.md"))
  const report = await readFile(result.reportPath as string, "utf8")
  assert.ok(report.includes("记忆复盘报告"))
  assert.ok(report.includes("回滚提示"))
  assert.ok(report.includes("plain-one"))
  // REVIEW.md 最近一次摘要
  const reviewMd = await readFile(join(globalRoot, "REVIEW.md"), "utf8")
  assert.ok(reviewMd.includes("2026-12-21"))
  assert.ok(reviewMd.includes(addDays(TODAY, 14)))
  // 报告存在
  const reviewFiles = await readDirSafe(join(globalRoot, "reviews"))
  assert.ok(reviewFiles.some((file) => file.endsWith(".md")))
})

// ------------------------------------------------------------------ T7-10 到点提醒

test("review: 提醒判定 dueReminder（到期 / 同日不重复 / 未到期 / 时钟回拨 / 文案）", () => {
  const fresh = defaultReviewState("2026-12-21") // next_due = 2026-12-28
  assert.equal(fresh.next_due, "2026-12-28")
  assert.equal(fresh.last_run, null)
  assert.equal(fresh.last_reminded_date, null)

  assert.equal(dueReminder(fresh, "2026-12-27"), null, "未到期不提醒")
  assert.equal(dueReminder(fresh, "2026-12-01"), null, "日期早于 next_due（时钟异常）不提醒")
  assert.equal(dueReminder(null, "2026-12-28"), null)

  const due = dueReminder(fresh, "2026-12-28")
  assert.ok(due)
  assert.ok(due?.message.includes("⏰ 记忆复盘到期"))
  assert.ok(due?.message.includes("上次 从未"))
  assert.ok(due?.message.includes("周期 7 天"))
  assert.ok(due?.message.includes("memory_review"))
  assert.equal(due?.nextState.last_reminded_date, "2026-12-28")
  assert.equal(fresh.last_reminded_date, null, "不应改原对象")

  // 同一天第二次 → 不提醒
  assert.equal(dueReminder(due?.nextState, "2026-12-28"), null)
  // 次日还没跑 → 继续提醒
  const nextDay = dueReminder(due?.nextState, "2026-12-29")
  assert.ok(nextDay)
  assert.equal(nextDay?.nextState.last_reminded_date, "2026-12-29")

  // 有 last_run 时文案写上次日期
  const withLast = { ...fresh, last_run: "2026-12-14", next_due: "2026-12-21" }
  const due2 = dueReminder(withLast, "2026-12-21")
  assert.ok(due2?.message.includes("上次 2026-12-14"))
})

test("review: 到点提醒流程——setup 初始化 / 到期注入一次 / 同日不重复 / 跑完 review 后进入下一周期", async (t) => {
  const world = await makeWorld()
  t.after(world.cleanup)
  const { globalStore, globalRoot } = world
  clearReviewRemindCache()
  await globalStore.create(
    entry({ id: "plain-one", tier: "global", title: "plain entry", body: "plain body", domain: "tooling", domainVia: "explicit" }),
  )

  // setup：缺失 → 初始化 next_due = today + 7
  const initial = await ensureReviewState(globalRoot, NOW)
  assert.equal(initial?.next_due, "2026-12-28")
  assert.equal(initial?.last_run, null)
  // 已存在则原样保留
  const again = await ensureReviewState(globalRoot, new Date(2026, 11, 30))
  assert.equal(again?.next_due, "2026-12-28")

  // 未到期：不提醒
  assert.equal(await maybeRemindReview(globalRoot, NOW), null)

  // 把 next_due 改成昨天 → 当天首个请求注入提醒并落盘 last_reminded_date
  const state = await readReviewStateFile(reviewStatePath(globalRoot), TODAY)
  await writeReviewState(globalRoot, { ...(state as NonNullable<typeof state>), next_due: "2026-12-20" })
  const first = await maybeRemindReview(globalRoot, new Date(2026, 11, 21, 10, 31))
  assert.ok(first?.includes("⏰ 记忆复盘到期"))
  assert.ok(first?.includes("上次 从未"))
  const afterFirst = await readReviewStateFile(reviewStatePath(globalRoot), TODAY)
  assert.equal(afterFirst?.last_reminded_date, "2026-12-21")
  // 同一天第二次请求不注入
  assert.equal(await maybeRemindReview(globalRoot, new Date(2026, 11, 21, 15, 0)), null)
  // 次日仍未跑 → 再次提醒
  const nextDay = await maybeRemindReview(globalRoot, new Date(2026, 11, 22, 9, 0))
  assert.ok(nextDay?.includes("⏰ 记忆复盘到期"))
  assert.equal((await readReviewStateFile(reviewStatePath(globalRoot), "2026-12-22"))?.last_reminded_date, "2026-12-22")

  // 跑一次 review（12-22）→ last_run/next_due 前进、清 last_reminded_date，之后不再提醒
  const reviewed = await runReview({ globalStore, now: new Date(2026, 11, 22, 9, 30) })
  assert.equal(reviewed.state.last_run, "2026-12-22")
  assert.equal(reviewed.state.next_due, "2026-12-29")
  assert.equal(reviewed.state.last_reminded_date, null)
  assert.equal(await maybeRemindReview(globalRoot, new Date(2026, 11, 22, 12, 0)), null)
  assert.equal(await maybeRemindReview(globalRoot, new Date(2026, 11, 28, 12, 0)), null)
  const dueAgain = await maybeRemindReview(globalRoot, new Date(2026, 11, 29, 8, 0))
  assert.ok(dueAgain?.includes("上次 2026-12-22"))
})

// ------------------------------------------------------------------ projects.json 登记表

test("review: projects.json 登记（存在才登记、去重、坏 JSON 不崩）", async (t) => {
  const world = await makeWorld()
  t.after(world.cleanup)
  const { globalRoot, dir } = world

  // 不存在的目录不登记
  assert.equal(await registerProject(globalRoot, join(dir, "nope", ".opencode", "memory")), false)
  assert.deepEqual(await readProjectsRegistry(globalRoot), [])

  // 存在的项目层登记一次，重复登记去重
  assert.equal(await registerProject(globalRoot, world.projectRoot), true)
  assert.equal(await registerProject(globalRoot, world.projectRoot), false)
  assert.equal(await registerProject(globalRoot, world.otherRoot), true)
  const registry = await readProjectsRegistry(globalRoot)
  assert.equal(registry.length, 2)
  const raw = JSON.parse(await readFile(join(globalRoot, "projects.json"), "utf8"))
  assert.ok(Array.isArray(raw.projects))
  assert.equal(raw.projects.length, 2)

  // 坏 JSON：读不崩，返回空；再次登记会重写成合法文件
  await writeFile(join(globalRoot, "projects.json"), "{ not json", "utf8")
  assert.deepEqual(await readProjectsRegistry(globalRoot), [])
  assert.equal(await registerProject(globalRoot, world.otherRoot), true)
  assert.deepEqual(await readProjectsRegistry(globalRoot), [world.otherRoot])

  // 字段类型不对：不崩
  await writeFile(join(globalRoot, "projects.json"), JSON.stringify({ projects: "oops" }), "utf8")
  assert.deepEqual(await readProjectsRegistry(globalRoot), [])
})

test("review: ensureReviewState 对损坏的 review-state.json 不崩并重置", async (t) => {
  const world = await makeWorld()
  t.after(world.cleanup)
  const { globalRoot } = world
  await writeFile(reviewStatePath(globalRoot), "{ broken", "utf8")
  const state = await ensureReviewState(globalRoot, NOW)
  assert.equal(state?.next_due, "2026-12-28")
  const reread = await readReviewStateFile(reviewStatePath(globalRoot), TODAY)
  assert.equal(reread?.interval_days, 7)

  // 读取时坏 entry 字段容错：缺字段补默认
  await writeFile(reviewStatePath(globalRoot), JSON.stringify({ interval_days: "bad", promoted_signatures: ["a", 3, ""] }), "utf8")
  const tolerant = await readReviewStateFile(reviewStatePath(globalRoot), TODAY)
  assert.equal(tolerant?.interval_days, 7)
  assert.deepEqual(tolerant?.promoted_signatures, ["a"])
})
