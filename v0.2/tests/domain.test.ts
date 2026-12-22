// T6-4 负向测试说明（手动验证，验证完务必恢复，不要提交注入的缺陷）：
//   1) 把 plugin/global-memory/domain.ts 的 NEW_DOMAIN_MIN_BODY_TOKENS 从 20 改成 999
//      → 「autoDomain: 标签种子优先（6 个验收用例）」的 srm 新建、「中文标签 → 中文域名」、「14 个时可新建」应变红；恢复后绿。
//   2) 把 domain.ts 的 NON_BUILTIN_DOMAIN_LIMIT 从 15 改成 0
//      → 「autoDomain: 非内置域达到 15 个上限 → 拦截新建，14 个时可新建」应变红；恢复后绿。
//   3) 把 domain.ts 的 seedDomain 里 tooling 那行删掉（或 TAG_DOMAIN 顺序挪乱）
//      → 「标签种子优先」用例应变红；恢复后绿。
// 说明：DOMAIN_ASSIGN_MIN 阈值本身未被单测直接钉死——内容最近邻用例的分数同时走过 step4 兜底，
//       调高阈值仍会落到同一个域；要负向验证阈值请改用「长正文 + 次优域分数接近」的用例。
import { test } from "node:test"
import assert from "node:assert/strict"
import { autoDomain, domainOf, inferDomain, normalizeDomain, suggestDomainMerges } from "../plugin/global-memory/domain.ts"
import type { Entry } from "../plugin/global-memory/types.ts"
import { makeEntry } from "./helpers.ts"

/** 25 个互不相同的英文词元 → 满足新建域闸 1（正文去重词元 >= 20） */
const LONG_BODY =
  "alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu nu xi omicron pi rho sigma tau upsilon phi chi psi omega"

const corpusOf = (entries: Entry[]) => entries.map((entry) => ({ entry }))

test("autoDomain: 标签种子优先（6 个验收用例）", () => {
  const cases: Array<{ tags: string[]; expected: string }> = [
    { tags: ["powershell", "encoding"], expected: "environment" },
    { tags: ["company", "expense"], expected: "business" },
    { tags: ["opencode", "plugin"], expected: "tooling" },
    { tags: ["minutes", "template"], expected: "delivery" },
  ]
  for (const item of cases) {
    const entry = makeEntry({ id: `seed-${item.expected}`, tags: item.tags, body: "" })
    const choice = autoDomain(entry, [])
    assert.equal(choice.domain, item.expected, `tags=${item.tags.join(",")}`)
    assert.equal(choice.via, "tag")
    assert.equal(choice.created, false)
    assert.ok(choice.score >= 0 && choice.score <= 1)
  }

  // 用例 5：srm + supplier → 新建 srm
  const srmEntry = makeEntry({ id: "new-srm", tags: ["srm", "supplier"], body: LONG_BODY })
  const srm = autoDomain(srmEntry, [])
  assert.equal(srm.domain, "srm")
  assert.equal(srm.via, "new")
  assert.equal(srm.created, true)
  assert.equal(srm.nearest, null)
  assert.equal(srm.score, 0)

  // 用例 6：短正文 → 不新建（归 unclassified）
  const shortEntry = makeEntry({ id: "short", tags: ["badminton"], body: "too short" })
  const short = autoDomain(shortEntry, [])
  assert.equal(short.domain, "unclassified")
  assert.equal(short.via, "content")
  assert.equal(short.created, false)
})

test("autoDomain: 标签种子优先于内容（opencode+plugin 不被已有内容拉走）", () => {
  // 语料里全是 investment 域；标签命中 tooling 种子仍应归 tooling
  const corpusEntry = makeEntry({
    id: "inv-1",
    domain: "investment",
    title: "opencode plugin quant backtest",
    tags: ["quant"],
    body: "opencode plugin quant backtest portfolio fire trading",
  })
  const entry = makeEntry({
    id: "seed-tooling",
    tags: ["opencode", "plugin"],
    title: "opencode plugin quant backtest",
    body: "opencode plugin quant backtest portfolio fire trading",
  })
  const choice = autoDomain(entry, corpusOf([corpusEntry]))
  assert.equal(choice.domain, "tooling")
  assert.equal(choice.via, "tag")
  assert.equal(choice.created, false)
  assert.ok(choice.score >= 0 && choice.score <= 1)
})

test("autoDomain: 内容质心最近邻 → via content", () => {
  const corpusEntry = makeEntry({
    id: "cook-1",
    domain: "cooking",
    title: "recipe",
    tags: ["cooking"],
    body: "boil water",
  })
  const entry = makeEntry({ id: "cook-2", title: "recipe", tags: ["x1"], body: "recipe" })
  const choice = autoDomain(entry, corpusOf([corpusEntry]))
  assert.equal(choice.domain, "cooking")
  assert.equal(choice.via, "content")
  assert.equal(choice.created, false)
  assert.equal(choice.nearest, "cooking")
  assert.ok(choice.score >= 0.1, `score=${choice.score}`)
  assert.ok(choice.score <= 1, `score=${choice.score}`)
})

test("autoDomain: 中文标签 → 中文域名", () => {
  const entry = makeEntry({ id: "cn-domain", tags: ["场地管理"], body: LONG_BODY })
  const choice = autoDomain(entry, [])
  assert.equal(choice.domain, "场地管理")
  assert.equal(choice.via, "new")
  assert.equal(choice.created, true)
})

test("autoDomain: 短正文拦截新建域（词元 < 20）", () => {
  const entry = makeEntry({ id: "short-new", tags: ["newtag"], body: "one two three" })
  const choice = autoDomain(entry, [])
  assert.equal(choice.created, false)
  assert.notEqual(choice.domain, "newtag")
  assert.equal(choice.domain, "unclassified")
})

test("autoDomain: 非内置域达到 15 个上限 → 拦截新建，14 个时可新建", () => {
  const buildCorpus = (count: number): Entry[] =>
    Array.from({ length: count }, (_, index) =>
      makeEntry({
        id: `peer-${index}`,
        domain: `custom-${String(index).padStart(2, "0")}`,
        title: "unrelated",
        tags: ["unrelated"],
        body: "unrelated",
      }),
    )

  const atLimit = makeEntry({ id: "new-blocked", tags: ["newthing"], body: LONG_BODY })
  const blocked = autoDomain(atLimit, corpusOf(buildCorpus(15)))
  assert.equal(blocked.domain, "unclassified")
  assert.equal(blocked.created, false)
  assert.equal(blocked.via, "content")

  const belowLimit = makeEntry({ id: "new-allowed", tags: ["newthing"], body: LONG_BODY })
  const allowed = autoDomain(belowLimit, corpusOf(buildCorpus(14)))
  assert.equal(allowed.domain, "newthing")
  assert.equal(allowed.via, "new")
  assert.equal(allowed.created, true)
})

test("normalizeDomain: 中文域名、空白/下划线归一、非法值返回 undefined", () => {
  assert.equal(normalizeDomain(undefined), undefined)
  assert.equal(normalizeDomain(null), undefined)
  assert.equal(normalizeDomain(""), undefined)
  assert.equal(normalizeDomain("  Tooling  "), "tooling")
  assert.equal(normalizeDomain("图片_管理"), "图片-管理")
  assert.equal(normalizeDomain("a b"), "a-b")
  assert.equal(normalizeDomain("场地管理"), "场地管理")
  assert.equal(normalizeDomain("中文 域"), "中文-域")
  assert.equal(normalizeDomain("!!!"), undefined)
  assert.equal(normalizeDomain("-"), undefined)
  assert.equal(normalizeDomain("x".repeat(32)), "x".repeat(32))
  assert.equal(normalizeDomain("x".repeat(33)), undefined)
})

test("inferDomain / domainOf: 显式 domain 优先，否则标签种子 → 具体标签 → unclassified", () => {
  assert.equal(inferDomain(makeEntry({ id: "a", domain: "explicit-domain", tags: ["powershell"] })), "explicit-domain")
  assert.equal(inferDomain(makeEntry({ id: "b", tags: ["powershell", "encoding"] })), "environment")
  assert.equal(inferDomain(makeEntry({ id: "c", tags: ["srm"] })), "srm")
  assert.equal(inferDomain(makeEntry({ id: "d", tags: ["srm", "erp"] })), "srm")
  assert.equal(inferDomain(makeEntry({ id: "e", tags: ["selftest"] })), "unclassified")
  assert.equal(inferDomain(makeEntry({ id: "f", tags: ["a"] })), "unclassified")
  assert.equal(inferDomain(makeEntry({ id: "g", tags: [] })), "unclassified")

  assert.equal(domainOf(makeEntry({ id: "h", domain: "custom", tags: ["powershell"] })), "custom")
  assert.equal(domainOf(makeEntry({ id: "i", tags: ["powershell"] })), "environment")
})

test("suggestDomainMerges: 孤儿域给最近域建议，无候选时 target 为 null", () => {
  const entries: Entry[] = [
    makeEntry({
      id: "orphan-1",
      domain: "orphan",
      title: "bing search plugin",
      tags: ["plugin"],
      body: "browser automation search plugin",
    }),
    makeEntry({ id: "tool-1", domain: "tooling", title: "plugin config", tags: ["plugin"], body: "plugin config mcp" }),
    makeEntry({ id: "tool-2", domain: "tooling", title: "plugin session", tags: ["plugin"], body: "plugin session tooling" }),
    makeEntry({ id: "tool-old", domain: "tooling", title: "old plugin", tags: ["plugin"], body: "old plugin", status: "superseded" }),
    makeEntry({ id: "deliv-1", domain: "delivery", title: "minutes template", tags: ["template"], body: "minutes template docx" }),
  ]

  // 自动识别孤儿域（active 条数 < 2）：delivery、orphan（tooling active 2 条不算）
  const automatic = suggestDomainMerges(entries)
  assert.deepEqual(automatic.map((item) => item.domain), ["delivery", "orphan"])
  const orphan = automatic.find((item) => item.domain === "orphan")
  assert.ok(orphan)
  assert.equal(orphan?.count, 1)
  assert.equal(orphan?.target, "tooling")
  assert.ok((orphan?.similarity ?? 0) > 0 && (orphan?.similarity ?? 0) <= 1)

  const delivery = automatic.find((item) => item.domain === "delivery")
  assert.ok(delivery)
  assert.equal(delivery?.count, 1)
  assert.equal(delivery?.target, null)
  assert.equal(delivery?.similarity, 0)

  // 显式传入孤儿名单：不存在的域给 target null
  const ghost = suggestDomainMerges(entries, ["ghost"])
  assert.deepEqual(ghost, [{ domain: "ghost", count: 0, target: null, similarity: 0 }])
})
