import { test } from "node:test"
import assert from "node:assert/strict"
import {
  assertEntryId,
  hash6,
  normalizeCoverIds,
  normalizeProjects,
  normalizeTags,
  normalizeType,
  oneLine,
  parseList,
  slugify,
  snippet,
  terms,
  validateEntryId,
} from "../plugin/global-memory/text.ts"

test("validateEntryId: 合法 id 通过并 trim", () => {
  assert.deepEqual(validateEntryId("abc"), { id: "abc" })
  assert.deepEqual(validateEntryId("a1-b_c.d"), { id: "a1-b_c.d" })
  assert.deepEqual(validateEntryId("0"), { id: "0" })
  assert.deepEqual(validateEntryId("  trimmed  "), { id: "trimmed" })
  // 最长 121 字符（1 + 120）
  const maxId = "a".repeat(121)
  assert.deepEqual(validateEntryId(maxId), { id: maxId })
})

test("validateEntryId: 非法 id 全部拒绝并给出明确错误", () => {
  const bad = [
    "",
    "   ",
    ".",
    "..",
    "../x",
    "..\\x",
    "a/b",
    "a\\b",
    "a:b",
    "ABC",
    "-abc",
    ".abc",
    "with space",
    "中文id",
    "a".repeat(122),
  ]
  for (const value of bad) {
    const result = validateEntryId(value)
    assert.ok("error" in result, `应拒绝 ${JSON.stringify(value)}`)
    if ("error" in result) {
      assert.match(result.error, /错误：id/)
    }
  }
  const empty = validateEntryId("")
  assert.ok("error" in empty && empty.error.includes("不能为空"))
})

test("assertEntryId: 合法返回 trim 后的 id，非法抛错", () => {
  assert.equal(assertEntryId("  good-id  "), "good-id")
  assert.throws(() => assertEntryId("../../x"), /非法/)
  assert.throws(() => assertEntryId("..\\x"), /非法/)
  assert.throws(() => assertEntryId(""), /不能为空/)
  assert.throws(() => assertEntryId("A:B", "covers 条目 id"), /covers 条目 id/)
})

test("parseList: 逗号拆分、去空、去 BOM、压平换行", () => {
  assert.deepEqual(parseList(undefined), [])
  assert.deepEqual(parseList(""), [])
  assert.deepEqual(parseList("a, b ,, c"), ["a", "b", "c"])
  assert.deepEqual(parseList("\uFEFFa, b"), ["a", "b"])
  assert.deepEqual(parseList("line1\nline2, next"), ["line1 line2", "next"])
})

test("normalizeTags: 逗号/非数组报错，小写去 # 去重", () => {
  assert.deepEqual(normalizeTags(undefined), { tags: [] })
  assert.deepEqual(normalizeTags(null), { tags: [] })

  const notArray = normalizeTags("opencode")
  assert.ok(notArray.error)
  assert.match(notArray.error ?? "", /必须是字符串数组/)

  const comma = normalizeTags(["a, b"])
  assert.ok(comma.error)
  assert.match(comma.error ?? "", /不能包含逗号或换行/)

  const newline = normalizeTags(["a\nb"])
  assert.ok(newline.error)
  assert.match(newline.error ?? "", /不能包含逗号或换行/)

  const notString = normalizeTags([123])
  assert.ok(notString.error)
  assert.match(notString.error ?? "", /每一项都必须是字符串/)

  const ok = normalizeTags([" #Foo ", "foo", "Bar", "bar", "  ", "opencode"])
  assert.equal(ok.error, undefined)
  assert.deepEqual(ok.tags, ["foo", "bar", "opencode"])
})

test("normalizeProjects: 去重、trim、非数组/非字符串报错", () => {
  assert.deepEqual(normalizeProjects(undefined), { projects: [] })
  assert.deepEqual(normalizeProjects(null), { projects: [] })

  const notArray = normalizeProjects("proj")
  assert.ok(notArray.error)
  assert.match(notArray.error ?? "", /必须是字符串数组/)

  const notString = normalizeProjects([1])
  assert.ok(notString.error)

  const ok = normalizeProjects(["  My Project  ", "My Project", "other", ""])
  assert.equal(ok.error, undefined)
  assert.deepEqual(ok.projects, ["My Project", "other"])
})

test("normalizeCoverIds: 逐个校验 id、去重、非法报错", () => {
  assert.deepEqual(normalizeCoverIds(undefined), { covers: [] })
  assert.deepEqual(normalizeCoverIds(null), { covers: [] })

  const notArray = normalizeCoverIds("abc")
  assert.ok(notArray.error)

  const notString = normalizeCoverIds([null])
  assert.ok(notString.error)

  const bad = normalizeCoverIds(["../x"])
  assert.ok(bad.error)
  assert.match(bad.error ?? "", /covers 条目 id/)

  const ok = normalizeCoverIds(["a-1", "a-1", "  b-2  "])
  assert.equal(ok.error, undefined)
  assert.deepEqual(ok.covers, ["a-1", "b-2"])
})

test("normalizeType: 大小写/空白归一，非法返回 undefined", () => {
  assert.equal(normalizeType("Rule"), "rule")
  assert.equal(normalizeType(" summary "), "summary")
  assert.equal(normalizeType(undefined), undefined)
  assert.equal(normalizeType("unknown"), undefined)
})

test("text 纯函数：oneLine / slugify / hash6 / terms / snippet", () => {
  assert.equal(oneLine("  a\r\n b\t c  "), "a b c")
  assert.equal(slugify("Hello World! 你好"), "hello-world")
  assert.equal(slugify("纯中文"), "")

  const h = hash6("测试")
  assert.match(h, /^[0-9a-f]{6}$/)
  assert.equal(hash6("测试"), h)

  assert.deepEqual(terms("the OpenCode plugin 迁移方案"), ["opencode", "plugin", "迁移", "移方", "方案"])
  assert.deepEqual(terms("a the of"), [])

  assert.equal(snippet("short body", ["x"], 50), "short body")
  assert.equal(snippet("abcdefghij", ["zzz"], 5), "abcde…")
  const cut = snippet("hello world foo bar baz", ["foo"], 10)
  assert.ok(cut.startsWith("…"))
  assert.ok(cut.includes("foo"))
  assert.ok(cut.endsWith("…"))
})
