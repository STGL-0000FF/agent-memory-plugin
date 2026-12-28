// OpenCode Code Mode 工具名文案测试：
// 9 个工具挂在 memory 命名空间下，Code Mode 实际调用路径是 tools.memory.<name>（tools.memory_search 不存在）。
// 这里断言 OpenCode 适配层给模型看的文案（工具描述 / 命名空间说明 / 指令文件 / 斜杠命令 / 钩子提示 /
// 工具输出 / 热层标题 / 到期提醒）都用 tools.memory.<name>；MCP 侧保持平铺 memory_<name> 不变。
import { test } from "node:test"
import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import {
  MEMORY_NAMESPACE,
  MEMORY_NAMESPACE_DESCRIPTION,
  TOOL_DEFINITIONS,
  TOOL_NAMES,
  formatToolRefs,
  namespaceDescription,
  toolDefinitionsFor,
  toolRef,
} from "../core/tools.ts"
import { SERVER_INSTRUCTIONS } from "../adapters/mcp/server.ts"
import { HOT_HEADER } from "../core/types.ts"
import { defaultReviewState, dueReminder, renderHotLayer } from "../core/review.ts"
import { createMemory } from "../core/api.ts"
import { makeTempDir } from "./helpers.ts"

const V03_DIR = join(fileURLToPath(new URL(".", import.meta.url)), "..")

const FLAT_TOOL_RE = /\bmemory_(save|search|list|map|read|delete|move|audit|review)\b/
const FLAT_TOOL_GLOBAL_RE = /\bmemory_(save|search|list|map|read|delete|move|audit|review)\b/g

test("OpenCode 工具描述 / 命名空间说明用 tools.memory.<name>；MCP 定义与 instructions 保持 memory_<name>", () => {
  assert.equal(MEMORY_NAMESPACE, "memory")
  assert.equal(toolRef("search", "opencode"), "tools.memory.search")
  assert.equal(toolRef("save", "mcp"), "memory_save")
  assert.equal(formatToolRefs("先 memory_search 再 memory_save", "opencode"), "先 tools.memory.search 再 tools.memory.save")
  assert.equal(formatToolRefs("先 memory_search 再 memory_save", "mcp"), "先 memory_search 再 memory_save")

  // 命名空间说明（仅 OpenCode 用）：直接用 Code Mode 路径，不残留平铺名
  assert.ok(MEMORY_NAMESPACE_DESCRIPTION.includes("tools.memory.search"))
  assert.ok(MEMORY_NAMESPACE_DESCRIPTION.includes("tools.memory.save"))
  assert.equal(FLAT_TOOL_RE.test(MEMORY_NAMESPACE_DESCRIPTION), false)
  assert.ok(namespaceDescription("当前目录：\n- [全局] /x").includes("tools.memory.search"))

  // OpenCode 渲染的 9 个工具描述：没有平铺 memory_<name>；出现的 tools.memory.<name> 都是合法工具名
  const opencodeDefs = toolDefinitionsFor("opencode")
  assert.equal(opencodeDefs.length, TOOL_DEFINITIONS.length)
  assert.deepEqual(
    opencodeDefs.map((def) => def.name),
    TOOL_DEFINITIONS.map((def) => def.name),
  )
  for (const def of opencodeDefs) {
    // description 与 schema 里所有 description 都渲染过：没有平铺 memory_<name>；出现的 tools.memory.<name> 都是合法工具名
    const texts = [def.description, JSON.stringify(def.schema)]
    for (const text of texts) {
      assert.equal(FLAT_TOOL_RE.test(text), false, `${def.name} 描述不应出现平铺工具名`)
      for (const match of text.matchAll(/tools\.memory\.([a-z]+)/g)) {
        assert.ok((TOOL_NAMES as string[]).includes(match[1]), `未知工具路径 ${match[0]}`)
      }
    }
  }
  const mapDef = opencodeDefs.find((def) => def.name === "map")
  assert.ok(mapDef?.description.includes("tools.memory.list"))
  assert.ok(mapDef?.description.includes("tools.memory.search"))
  assert.ok(mapDef?.description.includes("tools.memory.read"))
  const saveDef = opencodeDefs.find((def) => def.name === "save")
  const saveSchema = JSON.stringify(saveDef?.schema)
  assert.ok(saveSchema.includes("tools.memory.read"), "schema 里 pinned 字段的描述也要渲染")
  assert.ok(saveSchema.includes("tools.memory.audit"), "schema 里 source 字段的描述也要渲染")

  // MCP：flat 定义原样（memory_<name>），instructions 也保持平铺名
  assert.equal(toolDefinitionsFor("mcp"), TOOL_DEFINITIONS)
  assert.ok(TOOL_DEFINITIONS.find((def) => def.name === "map")?.description.includes("memory_list"))
  assert.ok(SERVER_INSTRUCTIONS.includes("memory_save"))
  assert.ok(SERVER_INSTRUCTIONS.includes("memory_search"))
  assert.equal(SERVER_INSTRUCTIONS.includes("tools.memory."), false)
})

test("指令文件 / 斜杠命令 / OpenCode 适配器提示文案只用 tools.memory.<name>（不诱导 tools.memory_search）", async () => {
  // 1) instructions/AGENTS.md：正文只用 tools.memory.<name>；只有说明「MCP 平铺名映射」那一行允许出现 memory_<name>
  const policy = await readFile(join(V03_DIR, "instructions", "AGENTS.md"), "utf8")
  const policyLines = policy.split("\n")
  for (const [index, line] of policyLines.entries()) {
    if (line.includes("MCP")) continue
    assert.equal(FLAT_TOOL_RE.test(line), false, `AGENTS.md 第 ${index + 1} 行出现平铺工具名：${line.slice(0, 80)}`)
  }
  for (const name of ["search", "list", "read", "save", "move", "delete", "audit", "map", "review"]) {
    assert.ok(policy.includes(`tools.memory.${name}`), `AGENTS.md 应提到 tools.memory.${name}`)
  }
  assert.ok(policy.includes("平铺"), "AGENTS.md 开头应说明没有 tools.memory_search 这种平铺写法")

  // 2) commands/*.md：OpenCode 斜杠命令，全部用 Code Mode 路径
  for (const file of ["remember.md", "recall.md", "memory.md"]) {
    const text = await readFile(join(V03_DIR, "commands", file), "utf8")
    assert.equal(FLAT_TOOL_RE.test(text), false, `commands/${file} 出现平铺工具名`)
    assert.ok(text.includes("tools.memory."), `commands/${file} 应使用 tools.memory.<name>`)
  }

  // 3) OpenCode 适配器：钩子提示文案用 tools.memory.*；描述按 OpenCode 渲染；ops / 热层按 OpenCode 渲染
  const adapter = await readFile(join(V03_DIR, "adapters", "opencode", "index.ts"), "utf8")
  assert.ok(adapter.includes("tools.memory.save"))
  assert.ok(adapter.includes("tools.memory.search"))
  assert.ok(adapter.includes("tools.memory.list"))
  assert.ok(adapter.includes("tools.memory.read"))
  assert.ok(adapter.includes('toolDefinitionsFor("opencode")'))
  assert.ok(adapter.includes('toolRefStyle: "opencode"'))
  // 不允许「调用 memory_xxx / 用 memory_xxx / 先 memory_xxx / 反引号 memory_xxx」这类会诱导平铺调用的写法
  assert.equal(/(调用|用|先)\s*memory_(save|search|list|map|read|delete|move|audit|review)/.test(adapter), false)
  assert.equal(/`memory_(save|search|list|map|read|delete|move|audit|review)/.test(adapter), false)
})

test("OpenCode 渲染：工具输出 / 热层标题 / 到期提醒用 tools.memory.<name>；默认（MCP）保持平铺 memory_<name>", async (t) => {
  const { dir, cleanup } = await makeTempDir("gm-opencode-")
  t.after(cleanup)
  const layout = { globalRoot: join(dir, "global"), projectRoot: join(dir, "project"), currentProject: "demo" }

  // 默认（MCP）：工具输出仍是平铺 memory_<name>
  const mcpMemory = createMemory(layout)
  const mcpSaved = await mcpMemory.save({ scope: "global", title: "mcp 层", content: "c", pinned: true })
  assert.ok(mcpSaved.includes("memory_read"))
  assert.equal(mcpSaved.includes("tools.memory."), false)

  // OpenCode：工具输出换成 tools.memory.<name>
  const ocMemory = createMemory({ globalRoot: join(dir, "global"), projectRoot: join(dir, "project"), currentProject: "demo" }, { toolRefStyle: "opencode" })
  const saved = await ocMemory.save({ scope: "global", title: "oc pinned", content: "c", pinned: true })
  assert.ok(saved.includes("tools.memory.read"))
  assert.equal(FLAT_TOOL_RE.test(saved), false, `save 输出残留平铺名：${saved}`)

  const missing = await ocMemory.save({ scope: "global", id: "no-such-id", title: "t", content: "c" })
  assert.ok(missing.includes("tools.memory.list"))
  assert.equal(FLAT_TOOL_RE.test(missing), false, `save 更新不存在的 id 残留平铺名：${missing}`)

  const empty = await ocMemory.search({ query: "zzzz-no-match-zzzz" })
  assert.ok(empty.includes("tools.memory.list"))
  assert.equal(FLAT_TOOL_RE.test(empty), false, `search 无命中输出残留平铺名：${empty}`)

  // 热层标题：OpenCode 用 tools.memory.read，默认用 HOT_HEADER（memory_read）
  const rows = [{ key: "global\u0000x", id: "x", label: "全局", title: "t", pinnedBy: undefined }]
  const ocHot = renderHotLayer(rows, { toolRefStyle: "opencode" })
  assert.ok(ocHot.text.startsWith(formatToolRefs(HOT_HEADER, "opencode")))
  assert.ok(ocHot.text.includes("tools.memory.read"))
  assert.equal(FLAT_TOOL_RE.test(ocHot.text), false)
  assert.ok(renderHotLayer(rows).text.startsWith(HOT_HEADER))

  // 到期提醒（OpenCode context 钩子注入）：调用路径是 tools.memory.review
  const due = dueReminder(defaultReviewState("2026-12-21"), "2026-12-28")
  assert.ok(due)
  assert.ok(due.message.includes("tools.memory.review"))
  assert.equal(FLAT_TOOL_GLOBAL_RE.test(due.message), false, `提醒文案残留平铺名：${due.message}`)
})
