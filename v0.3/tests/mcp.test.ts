// MCP stdio server（adapters/mcp/server.ts）集成测试：
// 真起子进程，走 newline-delimited JSON-RPC 2.0（stdin/stdout），临时目录当记忆库。
import { test } from "node:test"
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import type { ChildProcessWithoutNullStreams } from "node:child_process"
import { mkdir, stat } from "node:fs/promises"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { makeTempDir } from "./helpers.ts"

const SERVER = fileURLToPath(new URL("../adapters/mcp/server.ts", import.meta.url))

type JsonObject = Record<string, any>

class McpClient {
  readonly child: ChildProcessWithoutNullStreams
  readonly exited: Promise<number | null>
  stderr = ""
  private buffer = ""
  private queue: JsonObject[] = []
  private waiters: Array<(msg: JsonObject) => void> = []
  private nextId = 1

  constructor(env: Record<string, string | undefined>, cwd?: string) {
    this.child = spawn(process.execPath, [SERVER], {
      cwd,
      env: env as NodeJS.ProcessEnv,
      stdio: ["pipe", "pipe", "pipe"],
    })
    this.child.stdout.setEncoding("utf8")
    this.child.stderr.setEncoding("utf8")
    this.child.stderr.on("data", (chunk: string) => {
      this.stderr += chunk
    })
    this.child.stdout.on("data", (chunk: string) => {
      this.buffer += chunk
      for (;;) {
        const at = this.buffer.indexOf("\n")
        if (at < 0) break
        const line = this.buffer.slice(0, at).trim()
        this.buffer = this.buffer.slice(at + 1)
        if (!line) continue
        // stdout 只允许有协议消息：解析失败直接抛（= 测试失败）
        const msg = JSON.parse(line) as JsonObject
        const waiter = this.waiters.shift()
        if (waiter) waiter(msg)
        else this.queue.push(msg)
      }
    })
    this.exited = new Promise((resolve) => {
      this.child.on("exit", (code) => resolve(code))
    })
  }

  nextMessage(timeoutMs = 10000): Promise<JsonObject> {
    const queued = this.queue.shift()
    if (queued) return Promise.resolve(queued)
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(`等待 MCP 响应超时（${timeoutMs}ms）；stderr:\n${this.stderr}`))
      }, timeoutMs)
      this.waiters.push((msg) => {
        clearTimeout(timer)
        resolve(msg)
      })
    })
  }

  sendRaw(line: string): void {
    this.child.stdin.write(`${line}\n`)
  }

  notify(method: string, params?: unknown): void {
    const msg: JsonObject = { jsonrpc: "2.0", method }
    if (params !== undefined) msg.params = params
    this.sendRaw(JSON.stringify(msg))
  }

  async request(method: string, params?: unknown): Promise<JsonObject> {
    const id = this.nextId++
    const msg: JsonObject = { jsonrpc: "2.0", id, method }
    if (params !== undefined) msg.params = params
    this.sendRaw(JSON.stringify(msg))
    const response = await this.nextMessage()
    assert.equal(response.id, id, `响应 id 不匹配（期望 ${id}）；stderr:\n${this.stderr}`)
    return response
  }
}

/** 等子进程退出；超时返回 "timeout"（并清掉定时器，避免拖住测试进程） */
async function waitExit(client: McpClient, timeoutMs = 8000): Promise<number | null | "timeout"> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      client.exited,
      new Promise<"timeout">((resolve) => {
        timer = setTimeout(() => resolve("timeout"), timeoutMs)
      }),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

test("MCP stdio server: initialize → tools/list → memory_save → memory_search → memory_read", async () => {
  const { dir, cleanup } = await makeTempDir("gm-mcp-")
  const globalRoot = join(dir, "global")
  const projectDir = join(dir, "project")
  const client = new McpClient({ ...process.env, AGENT_MEMORY_HOME: globalRoot, AGENT_MEMORY_PROJECT_DIR: projectDir })
  try {
    // 1. initialize：回 client 的 protocolVersion；声明 tools 能力；serverInfo
    const init = await client.request("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "gm-mcp-test", version: "1.0.0" },
    })
    assert.equal(init.jsonrpc, "2.0")
    assert.equal(init.result.protocolVersion, "2025-06-18")
    assert.deepEqual(init.result.capabilities, { tools: {} })
    assert.deepEqual(init.result.serverInfo, { name: "agent-memory", version: "0.3.0" })
    assert.equal(typeof init.result.instructions, "string")
    assert.ok(init.result.instructions.length > 10)

    // 2. 不带 protocolVersion → 回默认 "2024-11-05"
    const initDefault = await client.request("initialize", {})
    assert.equal(initDefault.result.protocolVersion, "2024-11-05")

    // 3. initialized 是通知（无 id）→ 不回；下一条响应就是 ping
    client.notify("notifications/initialized")
    const ping = await client.request("ping")
    assert.deepEqual(ping.result, {})

    // 4. tools/list：9 个工具，name 为 memory_<tool>；schema / description 来自 TOOL_DEFINITIONS
    const listed = await client.request("tools/list")
    const tools = listed.result.tools as Array<{ name: string; description: string; inputSchema: JsonObject }>
    assert.deepEqual(
      tools.map((tool) => tool.name),
      [
        "memory_save",
        "memory_search",
        "memory_list",
        "memory_map",
        "memory_read",
        "memory_delete",
        "memory_move",
        "memory_audit",
        "memory_review",
      ],
    )
    for (const tool of tools) {
      assert.equal(typeof tool.description, "string")
      assert.ok(tool.description.length > 0, `${tool.name} 应有 description`)
      assert.equal(tool.inputSchema.type, "object")
    }
    const saveTool = tools.find((tool) => tool.name === "memory_save")
    assert.ok(saveTool)
    assert.deepEqual(saveTool.inputSchema.required, ["scope", "title", "content"])
    assert.deepEqual(saveTool.inputSchema.properties.scope.enum, ["global", "project"])
    const searchTool = tools.find((tool) => tool.name === "memory_search")
    assert.deepEqual(searchTool?.inputSchema.required, ["query"])

    // 5. tools/call memory_save（global）→ 落到 AGENT_MEMORY_HOME/entries
    const saved = await client.request("tools/call", {
      name: "memory_save",
      arguments: {
        scope: "global",
        title: "用户偏好：回复用中文",
        content: "用户要求所有回答使用中文，先给结论再给依据。",
        tags: ["preferences", "language"],
      },
    })
    assert.equal(saved.result.isError, undefined)
    const savedText = saved.result.content[0].text as string
    assert.equal(saved.result.content[0].type, "text")
    assert.match(savedText, /^已保存全局记忆 /)
    const gid = /已保存全局记忆 (\S+)/.exec(savedText)?.[1]
    assert.ok(gid)
    assert.ok((await stat(join(globalRoot, "entries", `${gid}.md`))).isFile())

    // 6. tools/call memory_save（project）→ 旧 .opencode/memory 不存在 → <projectDir>/.agent-memory
    const savedProject = await client.request("tools/call", {
      name: "memory_save",
      arguments: {
        scope: "project",
        title: "本项目用 node --test 跑测试",
        content: "本仓库测试入口：node --test tests。",
        tags: ["project", "testing"],
      },
    })
    const savedProjectText = savedProject.result.content[0].text as string
    assert.match(savedProjectText, /^已保存项目记忆 /)
    const pid = /已保存项目记忆 (\S+)/.exec(savedProjectText)?.[1]
    assert.ok(pid)
    assert.ok((await stat(join(projectDir, ".agent-memory", "entries", `${pid}.md`))).isFile())
    await assert.rejects(stat(join(projectDir, ".opencode")))

    // 7. tools/call memory_search → 命中（全局、两层默认一起查）
    const searched = await client.request("tools/call", {
      name: "memory_search",
      arguments: { query: "中文" },
    })
    const searchText = searched.result.content[0].text as string
    assert.match(searchText, /命中 1 条（标题级，当前共 2 条）/)
    assert.ok(searchText.includes(`[全局] ${gid} — 用户偏好：回复用中文`))

    const searchedProject = await client.request("tools/call", {
      name: "memory_search",
      arguments: { query: "测试", scope: "project" },
    })
    assert.ok(
      (searchedProject.result.content[0].text as string).includes(`[项目] ${pid} — 本项目用 node --test 跑测试`),
    )

    // 8. tools/call memory_read → 读到正文
    const read = await client.request("tools/call", {
      name: "memory_read",
      arguments: { id: gid },
    })
    const readText = read.result.content[0].text as string
    assert.ok(readText.includes(`[全局] id: ${gid}`))
    assert.ok(readText.includes("用户要求所有回答使用中文，先给结论再给依据。"))

    // 9. 工具内「错误：…」原样进 text，并按 MCP 惯例标 isError
    const missing = await client.request("tools/call", {
      name: "memory_read",
      arguments: { id: "no-such-entry" },
    })
    assert.equal(missing.result.isError, true)
    assert.equal(missing.result.content[0].text, "错误：找不到条目 no-such-entry。")

    // 10. 未知 tool → JSON-RPC error -32602
    const badTool = await client.request("tools/call", { name: "memory_nope", arguments: {} })
    assert.equal(badTool.result, undefined)
    assert.equal(badTool.error?.code, -32602)

    // 11. 未知 method → -32601（OpenCode 的 2026-07-28 探测靠它回退 classic initialize）
    const unknownMethod = await client.request("some/unknown-method", {})
    assert.equal(unknownMethod.result, undefined)
    assert.equal(unknownMethod.error?.code, -32601)
    assert.match(unknownMethod.error?.message, /Method not found/)

    // 12. 非法 JSON → -32700（id null），服务继续可用
    client.sendRaw("{not valid json")
    const parseError = await client.nextMessage()
    assert.equal(parseError.id, null)
    assert.equal(parseError.error?.code, -32700)
    const stillAlive = await client.request("ping")
    assert.deepEqual(stillAlive.result, {})

    // 13. 其它通知（无 id）一律不回
    client.notify("notifications/cancelled", { requestId: 1 })
    client.notify("some/unknown-notification")
    const afterNotify = await client.request("ping")
    assert.deepEqual(afterNotify.result, {})

    // 14. stdin 结束 → 子进程干净退出（不残留）
    client.child.stdin.end()
    const exitCode = await waitExit(client)
    assert.equal(exitCode, 0, `MCP server 应在 stdin EOF 后正常退出；stderr:\n${client.stderr}`)
  } finally {
    if (client.child.exitCode === null) client.child.kill()
    await cleanup()
  }
})

test("MCP stdio server: 没配 AGENT_MEMORY_* 时不丢老数据 —— 旧 .opencode/memory 沿用、全局回退 ~/.agent-memory", async () => {
  // 起子进程时清掉 AGENT_MEMORY_* / OPENCODE_GLOBAL_MEMORY_DIR，并把 HOME(USERPROFILE) 指到临时目录、cwd 指到临时工作区，
  // 这样不会碰到任何真实记忆目录。
  const { dir, cleanup } = await makeTempDir("gm-mcp-env-")
  const fakeHome = join(dir, "home")
  const cwd = join(dir, "workdir")
  const legacyProject = join(cwd, ".opencode", "memory")
  await mkdir(legacyProject, { recursive: true })
  await mkdir(fakeHome, { recursive: true })

  const env = { ...process.env } as Record<string, string | undefined>
  delete env.AGENT_MEMORY_HOME
  delete env.AGENT_MEMORY_PROJECT_DIR
  delete env.OPENCODE_GLOBAL_MEMORY_DIR
  delete env.XDG_CONFIG_HOME
  env.USERPROFILE = fakeHome
  env.HOME = fakeHome

  const client = new McpClient(env, cwd)
  try {
    const init = await client.request("initialize", { protocolVersion: "2024-11-05", capabilities: {} })
    assert.equal(init.result.protocolVersion, "2024-11-05")

    // 项目层：cwd/.opencode/memory 已存在 → 沿用（兼容 v0.2），不新建 cwd/.agent-memory
    const saved = await client.request("tools/call", {
      name: "memory_save",
      arguments: { scope: "project", title: "旧项目目录沿用测试", content: "旧 .opencode/memory 存在时应继续写这里。" },
    })
    const text = saved.result.content[0].text as string
    assert.match(text, /^已保存项目记忆 /)
    const pid = /已保存项目记忆 (\S+)/.exec(text)?.[1]
    assert.ok(pid)
    assert.ok((await stat(join(legacyProject, "entries", `${pid}.md`))).isFile())
    await assert.rejects(stat(join(cwd, ".agent-memory")))

    // 全局层：~/.config/opencode/memory 不存在 → ~/.agent-memory（子进程启动日志里带出解析结果）
    const expectedGlobal = join(fakeHome, ".agent-memory")
    assert.ok(client.stderr.includes(`global=${expectedGlobal}`), `stderr 应显示全局目录为 ${expectedGlobal}：\n${client.stderr}`)

    client.child.stdin.end()
    const exitCode = await waitExit(client)
    assert.equal(exitCode, 0, `MCP server 应在 stdin EOF 后正常退出；stderr:\n${client.stderr}`)
  } finally {
    if (client.child.exitCode === null) client.child.kill()
    await cleanup()
  }
})
