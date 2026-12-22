import { test } from "node:test"
import assert from "node:assert/strict"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  expandNeedles,
  idfWeights,
  poolOf,
  scoreEntry,
  similarEntries,
} from "../plugin/global-memory/search.ts"
import { Store } from "../plugin/global-memory/storage.ts"
import { makeEntry } from "./helpers.ts"

test("idfWeights: 空语料给 1；稀有词权重 1，常见词权重按 df 降权", () => {
  const needles = [
    { term: "rare", weight: 1 },
    { term: "common", weight: 1 },
  ]
  const empty = idfWeights(needles, [])
  assert.equal(empty.get("rare"), 1)
  assert.equal(empty.get("common"), 1)

  const corpus = ["common alpha", "common beta", "common gamma"]
  const weights = idfWeights(needles, corpus)
  const rare = weights.get("rare") ?? 0
  const common = weights.get("common") ?? 0
  assert.equal(rare, 1, "df=0 的词权重应为 1")
  const expectedCommon = Math.log(1 + 3 / 4) / Math.log(1 + 3)
  assert.ok(Math.abs(common - expectedCommon) < 1e-9)
  assert.ok(common > 0 && common < 1)
  assert.ok(rare > common)
})

test("scoreEntry: 标题 4 / 标签 3 / 项目 2 / 正文最多 5 次，乘 idf 与词权重", () => {
  const needles = [{ term: "foo", weight: 1 }]
  const weights = new Map([["foo", 1]])

  const scoreOf = (overrides: Partial<Parameters<typeof makeEntry>[0]>) =>
    scoreEntry(makeEntry({ id: "e", ...overrides }), needles, weights)

  assert.equal(scoreOf({ title: "foo guide" }), 4)
  assert.equal(scoreOf({ tags: ["foo"] }), 3)
  assert.equal(scoreOf({ projects: ["foo"] }), 2)
  assert.equal(scoreOf({ body: "foo" }), 1)
  assert.equal(scoreOf({ body: "foo foo foo" }), 3)
  assert.equal(scoreOf({ body: "foo ".repeat(10) }), 5, "正文命中封顶 5")
  assert.equal(scoreOf({ title: "foo", tags: ["foo"], body: "foo" }), 8, "多处命中累加")
  assert.equal(scoreOf({ title: "bar", body: "bar" }), 0)

  // 权重系数生效：标题命中 4 * 0.5 * 0.55
  const weighted = scoreEntry(
    makeEntry({ id: "w", title: "foo" }),
    [{ term: "foo", weight: 0.55 }],
    new Map([["foo", 0.5]]),
  )
  assert.ok(Math.abs(weighted - 4 * 0.5 * 0.55) < 1e-9)
})

test("expandNeedles: 原词权重 1；同义词双向扩展（plugin↔插件、配置↔config）权重 0.55", () => {
  const fromPlugin = expandNeedles("plugin")
  assert.deepEqual(fromPlugin[0], { term: "plugin", weight: 1 })
  assert.ok(fromPlugin.some((item) => item.term === "插件" && item.weight === 0.55))

  const fromChinese = expandNeedles("插件")
  assert.ok(fromChinese.some((item) => item.term === "plugin" && item.weight === 0.55))
  assert.ok(fromChinese.some((item) => item.term === "扩展" && item.weight === 0.55))

  const configFromZh = expandNeedles("配置")
  assert.ok(configFromZh.some((item) => item.term === "config" && item.weight === 0.55))
  assert.ok(configFromZh.some((item) => item.term === "设置" && item.weight === 0.55))

  const configFromEn = expandNeedles("config")
  assert.ok(configFromEn.some((item) => item.term === "配置" && item.weight === 0.55))

  // 长词扩展拆成 bigram
  const timeSync = expandNeedles("时间不准")
  assert.ok(timeSync.some((item) => item.term === "校时" && item.weight === 0.55))
  assert.ok(timeSync.some((item) => item.term === "同步" && item.weight === 0.55))

  // 不重复
  const termsSeen = fromChinese.map((item) => item.term)
  assert.equal(new Set(termsSeen).size, termsSeen.length)
})

test("poolOf: 标题/标签/项目/正文合并并小写", () => {
  const entry = makeEntry({ id: "p", title: "OpenCode", tags: ["Plugin"], projects: ["demo"], body: "BODY Text" })
  assert.equal(poolOf(entry), "opencode plugin demo body text")
})

test("similarEntries: 标题/标签高度重合的候选被找出，自己与被排除，limit 生效", () => {
  const dummy = new Store("global", join(tmpdir(), "gm-unused-store"))
  const target = makeEntry({ id: "own", title: "OpenCode 迁移方案", tags: ["opencode"] })
  const dup = makeEntry({ id: "dup", title: "OpenCode 迁移方案 记录", tags: ["migration"] })
  const dup2 = makeEntry({ id: "dup-2", title: "OpenCode 迁移方案 笔记", tags: ["opencode"] })
  const partial = makeEntry({ id: "partial", title: "迁移方案 草稿", tags: ["notes"] })
  const unrelated = makeEntry({ id: "other", title: "quant backtest portfolio", tags: ["quant"] })
  const selfCopy = makeEntry({ id: "own", title: "OpenCode 迁移方案", tags: ["opencode"] })

  const candidates = [dup, dup2, partial, unrelated, selfCopy].map((entry) => ({ store: dummy, entry }))
  const found = similarEntries(target, candidates, 5)
  const ids = found.map((row) => row.entry.id)
  assert.ok(ids.includes("dup"))
  assert.ok(ids.includes("dup-2"))
  assert.ok(ids.includes("partial"))
  assert.ok(!ids.includes("other"))
  assert.equal(ids.filter((id) => id === "own").length, 0, "同 id 自己被排除")

  const limited = similarEntries(target, candidates, 1)
  assert.equal(limited.length, 1)
  assert.equal(similarEntries(target, candidates).length, 2, "默认 limit 2")

  // 标题没有任何词元 → 空
  assert.deepEqual(similarEntries(makeEntry({ id: "empty", title: "" }), candidates), [])
})
