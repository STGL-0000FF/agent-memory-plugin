// createMemory（宿主无关 API）端到端基本链路测试。
// 全部在 mkdtemp 临时目录里跑，零真实记忆数据；结束整目录清理。
import { test } from "node:test"
import assert from "node:assert/strict"
import { readdir, readFile, stat } from "node:fs/promises"
import { join } from "node:path"
import { createMemory } from "../core/api.ts"
import { makeTempDir } from "./helpers.ts"

test("createMemory: save → search → read → list/map → audit → review → move → delete 基本链路", async () => {
  const { dir, cleanup } = await makeTempDir("gm-api-")
  try {
    const globalRoot = join(dir, "global")
    const projectRoot = join(dir, "project")
    const memory = createMemory({ globalRoot, projectRoot, currentProject: "demo-project" })

    // ---- 1. save：全局（带 pinned + 标签）与项目（带显式 domain）
    const savedGlobal = await memory.save({
      scope: "global",
      title: "用户偏好：回复用中文",
      content: "用户要求所有回答使用中文，先给结论再给依据。",
      tags: ["preferences", "language"],
      pinned: true,
    })
    assert.match(savedGlobal, /^已保存全局记忆 /)
    const g1 = /已保存全局记忆 (\S+)/.exec(savedGlobal)?.[1]
    assert.ok(g1, "save 输出里应有新条目 id")
    assert.match(savedGlobal, /标题: 用户偏好：回复用中文/)
    assert.match(savedGlobal, /标签: preferences, language/)
    assert.match(savedGlobal, /已设为热层/)

    const savedProject = await memory.save({
      scope: "project",
      title: "本项目用 node --test 跑测试",
      content: "本仓库测试入口：node --test tests（零第三方依赖）。",
      tags: ["project", "testing"],
      domain: "tooling",
    })
    assert.match(savedProject, /^已保存项目记忆 /)
    const p1 = /已保存项目记忆 (\S+)/.exec(savedProject)?.[1]
    assert.ok(p1)
    assert.match(savedProject, /域\/类型: tooling · fact/)

    // 落盘位置：全局在 globalRoot/entries，项目在 projectRoot/entries
    const g1File = join(globalRoot, "entries", `${g1}.md`)
    const p1File = join(projectRoot, "entries", `${p1}.md`)
    assert.match(await readFile(g1File, "utf8"), /title: 用户偏好：回复用中文/)
    assert.match(await readFile(p1File, "utf8"), /domain: tooling/)

    // ---- 2. search：默认两层都查并标来源；snippet / full；零命中兜底文案
    const hit = await memory.search({ query: "测试" })
    assert.match(hit, /命中 1 条（标题级，当前共 2 条）/)
    assert.ok(hit.includes(`- [项目] ${p1} — 本项目用 node --test 跑测试 · tooling/fact`))

    const screened = await memory.search({ query: "中文", snippet: true })
    assert.ok(screened.includes(`[全局] id: ${g1}`))
    assert.ok(screened.includes("标题: 用户偏好：回复用中文"))
    assert.ok(screened.includes("来源项目: demo-project"))

    const full = await memory.search({ query: "中文", full: true })
    assert.ok(full.includes("用户要求所有回答使用中文，先给结论再给依据。"))

    const missed = await memory.search({ query: "zzzz" })
    assert.match(missed, /^没有找到与「zzzz」相关的记忆（当前共 2 条）。/)

    const scoped = await memory.search({ query: "中文", scope: "project" })
    assert.match(scoped, /^没有找到与「中文」相关的记忆/)

    // ---- 3. upsert：带 id 更新已有条目（标签默认 merge）
    const updated = await memory.save({
      scope: "global",
      id: g1,
      title: "用户偏好：回复用中文（更新）",
      content: "用户要求所有回答使用中文，先给结论再给依据。新增：表格引用出处。",
      tags: ["style"],
    })
    assert.match(updated, new RegExp(`^已更新全局记忆 ${g1}`))
    assert.match(updated, /标题: 用户偏好：回复用中文（更新）/)
    assert.match(updated, /标签: preferences, language, style/)

    // ---- 4. supersedes：口径更新（旧条目标 superseded 并回写 superseded_by）
    const superseding = await memory.save({
      scope: "global",
      title: "用户偏好：回复用中文（v2 口径）",
      content: "中文回复；先结论后依据；引用出处。",
      tags: ["preferences"],
      supersedes: g1,
    })
    const g2 = /已保存全局记忆 (\S+)/.exec(superseding)?.[1]
    assert.ok(g2)
    assert.ok(superseding.includes(`已把旧条目 ${g1}（全局记忆）标为 superseded（被本条替代）`))
    assert.match(await readFile(g1File, "utf8"), /status: superseded/)
    assert.match(await readFile(g1File, "utf8"), new RegExp(`superseded_by: ${g2}`))

    // search 里被替代的条目标「已失效」且降权排在后面
    const hitAgain = await memory.search({ query: "中文" })
    assert.match(hitAgain, /命中 2 条（标题级，当前共 3 条）/)
    assert.ok(hitAgain.includes(`- [全局] ${g1} — 用户偏好：回复用中文（更新）（已失效）`))
    assert.ok(hitAgain.includes(`- [全局] ${g2} — 用户偏好：回复用中文（v2 口径）`))
    assert.ok(hitAgain.indexOf(g2) < hitAgain.indexOf(g1), "未失效的新口径应排在已失效条目之前")

    // ---- 5. read：正文 + 来源项目；superseded 提示；不存在报错
    const readP = await memory.read({ id: p1 })
    assert.ok(readP.includes(`[项目] id: ${p1}`))
    assert.ok(readP.includes("标题: 本项目用 node --test 跑测试"))
    assert.ok(readP.includes("域: tooling · 类型: fact"))
    assert.ok(readP.includes("来源项目: demo-project"))
    assert.ok(readP.includes("本仓库测试入口：node --test tests（零第三方依赖）。"))

    const readG1 = await memory.read({ id: g1, scope: "global" })
    assert.ok(readG1.includes(`· ⚠️ 已失效（被 ${g2} 替代）`))

    assert.equal(await memory.read({ id: "no-such-entry" }), "错误：找不到条目 no-such-entry。")

    // ---- 6. list：两层倒序元信息、过滤、分页
    const listed = await memory.list({})
    assert.match(listed, /^共 3 条，显示第 1-3 条：/)
    for (const id of [g1, g2, p1]) assert.ok(listed.includes(id), `list 应包含 ${id}`)
    assert.ok(listed.includes(`★${g1}`), "pinned 条目应带 ★")

    const listedProject = await memory.list({ scope: "project" })
    assert.match(listedProject, /^共 1 条，显示第 1-1 条：/)
    assert.ok(listedProject.includes(`[项目] ${p1}`))

    const listedByTag = await memory.list({ tags: ["style"] })
    assert.match(listedByTag, /^共 1 条，显示第 1-1 条：/)
    assert.ok(listedByTag.includes(g1))

    const listedEmpty = await memory.list({ tags: ["不存在的标签"] })
    assert.match(listedEmpty, /^记忆为空。/)
    assert.ok(listedEmpty.includes(globalRoot), "空列表也给出当前目录")

    // ---- 7. map：按域聚合
    const mapped = await memory.map({})
    assert.ok(mapped.includes("[全局] 2 条 → "))
    assert.ok(mapped.includes("[项目] 1 条 → 1 个域"))
    assert.ok(mapped.includes("tooling (1)：本项目用 node --test 跑测试"))

    // ---- 8. audit：体检输出
    const audited = await memory.audit({})
    assert.ok(audited.includes(`[全局] 2 条 · 热层 1 条 · ${globalRoot}`))
    assert.ok(audited.includes(`[项目] 1 条 · 热层 0 条 · ${projectRoot}`))
    assert.ok(audited.includes("合计 3 条"))
    assert.ok(audited.includes("陈旧（>90 天未更新）：0 条"))
    assert.ok(audited.includes("无标签：0 条"))
    assert.ok(audited.includes("摘要层：0 条 · 待刷新 0 条"))

    // ---- 9. review：dry_run 只预览、不改任何文件
    const reviewed = await memory.review({ dry_run: true })
    assert.match(reviewed, /^记忆复盘预览（dry_run：未改任何文件）/)
    assert.ok(!(await readdir(globalRoot)).includes("review-state.json"), "dry_run 不应写 review-state.json")

    // ---- 10. move：项目 → 全局（原层归档，历史/快照随迁）
    const moved = await memory.move({ id: p1, to: "global" })
    assert.match(moved, new RegExp(`^已把 ${p1} 从项目记忆搬到全局记忆\\n新文件: `))
    assert.ok(moved.includes("原层已归档（可恢复）。"))
    assert.equal(await memory.read({ id: p1, scope: "project" }), `错误：找不到条目 ${p1}。`)
    assert.ok((await memory.read({ id: p1, scope: "global" })).includes(`[全局] id: ${p1}`))

    // 同层不需要搬 / 找不到条目
    assert.equal(await memory.move({ id: g1, to: "global" }), `条目 ${g1} 已经在全局记忆里，不需要搬动。`)
    assert.equal(await memory.move({ id: "no-such-entry", to: "global" }), "错误：找不到条目 no-such-entry。")

    // ---- 11. delete：默认归档（可恢复），permanent=true 彻底删除
    assert.equal(await memory.delete({ id: g2 }), `已归档记忆：[全局] ${g2}`)
    assert.equal(await memory.read({ id: g2 }), `错误：找不到条目 ${g2}。`)
    assert.ok(
      (await readdir(join(globalRoot, "archive"))).some((file) => file.startsWith(`${g2}@`)),
      "归档目录里应留有 <id>@<时间戳>.md",
    )

    // 直接 save 更新已 superseded 的 g1 需要 id 仍在（还在 entries 里）
    assert.equal(await memory.delete({ id: p1, permanent: true }), `已彻底删除记忆：[全局] ${p1}`)
    await assert.rejects(stat(join(globalRoot, "entries", `${p1}.md`)))
    assert.equal(await memory.delete({ id: "no-such-entry" }), "错误：找不到条目 no-such-entry。")

    // ---- 12. 收尾状态：只剩 g1（已失效），list 与 read 都能看到
    const finalList = await memory.list({})
    assert.match(finalList, /^共 1 条，显示第 1-1 条：/)
    assert.ok(finalList.includes(g1))
    assert.ok((await memory.read({ id: g1 })).includes(`已失效（被 ${g2} 替代）`))
  } finally {
    await cleanup()
  }
})

test("createMemory: 校验错误文案原样返回（不抛异常）", async () => {
  const { dir, cleanup } = await makeTempDir("gm-api-err-")
  try {
    const globalRoot = join(dir, "global")
    const projectRoot = join(dir, "project")
    const memory = createMemory({ globalRoot, projectRoot, currentProject: "demo-project" })

    const badScope = await memory.save({ scope: "foo" as unknown as "global", title: "t", content: "c" })
    assert.equal(badScope, "错误：scope 必须是 global 或 project。")

    assert.equal(await memory.save({ scope: "global", title: "   ", content: "c" }), "错误：title 不能为空。")
    assert.equal(await memory.save({ scope: "global", title: "t", content: "   " }), "错误：content 不能为空。")
    assert.equal(
      await memory.save({ scope: "global", title: "t", content: "c", tags: "not-array" as unknown as string[] }),
      "错误：tags 必须是字符串数组（不能传单个字符串）。",
    )
    assert.equal(
      await memory.save({ scope: "global", title: "t", content: "c", tags_mode: "bogus" as unknown as "merge" }),
      "错误：tags_mode 只能是 merge 或 replace。",
    )
    assert.equal(
      await memory.save({ scope: "global", title: "t", content: "c", domain: "!!!" }),
      "错误：domain「!!!」不合法：只允许小写字母、数字、中文和短横线（空格/下划线会转成短横线；1-32 字符，以字母、数字或中文开头）。",
    )
    assert.equal(
      await memory.save({ scope: "global", title: "t", content: "c", id: "BAD ID" }),
      "错误：id 非法「BAD ID」：只允许小写字母、数字、点、下划线、短横线，以字母或数字开头，最长 121 字符；不能包含路径分隔符或冒号。",
    )
    assert.equal(await memory.save({ scope: "global", id: "missing-entry", title: "t", content: "c" }), "错误：全局记忆里找不到条目 missing-entry。可以先 memory_list 查看现有 id。")

    assert.equal(await memory.search({ query: "  " }), "错误：query 不能为空。")
    assert.match(await memory.search({ query: "x", domain: "!!!" }), /^错误：domain「!!!」不合法/)

    assert.equal(
      await memory.read({ id: "BAD ID" }),
      "错误：id 非法「BAD ID」：只允许小写字母、数字、点、下划线、短横线，以字母或数字开头，最长 121 字符；不能包含路径分隔符或冒号。",
    )
    assert.equal(await memory.delete({ id: "no-such-entry" }), "错误：找不到条目 no-such-entry。")

    // 没有任何条目真的落盘
    await assert.rejects(stat(join(globalRoot, "entries")))
  } finally {
    await cleanup()
  }
})

test("createMemory: 没有项目层时只能写 scope=global", async () => {
  const { dir, cleanup } = await makeTempDir("gm-api-globalonly-")
  try {
    const globalRoot = join(dir, "global")
    const memory = createMemory({ globalRoot })

    const refused = await memory.save({ scope: "project", title: "t", content: "c" })
    assert.match(refused, /^错误：当前没有可用的项目记忆目录（不知道所在项目），只能写 scope=global。\n/)
    assert.ok(refused.includes(`全局: ${globalRoot}`))

    const saved = await memory.save({ scope: "global", title: "只有全局层的条目", content: "没有项目目录也能正常工作。" })
    assert.match(saved, /^已保存全局记忆 /)

    const mapped = await memory.map({})
    assert.ok(mapped.startsWith(`[全局] 1 条 → `))
    assert.ok(!mapped.includes("[项目]"))
  } finally {
    await cleanup()
  }
})
