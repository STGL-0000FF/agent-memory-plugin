// CLI / 安装卸载逻辑测试（纯 Node 标准库 + 临时目录；不触碰真实配置目录）。
import { test } from "node:test"
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { existsSync } from "node:fs"
import { mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises"
import { join, parse } from "node:path"
import { fileURLToPath } from "node:url"
import {
  installOpenCode,
  mergeAgentsPolicy,
  removeAgentsPolicy,
  resolveConfigDir,
  uninstallOpenCode,
} from "../cli.ts"
import type { Logger } from "../cli.ts"
import { makeTempDir } from "./helpers.ts"

const V03_DIR = fileURLToPath(new URL("..", import.meta.url))
const DIST_CLI = fileURLToPath(new URL("../../dist/cli.js", import.meta.url))
const DIST_SERVER = fileURLToPath(new URL("../../dist/adapters/mcp/server.js", import.meta.url))
const HAS_DIST = existsSync(DIST_CLI) && existsSync(DIST_SERVER)
const noopLog: Logger = () => {}

async function listNames(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true })
  return entries.map((e) => e.name).sort()
}

async function readUtf8(path: string): Promise<string> {
  return readFile(path, "utf8")
}

// ------------------------------------------------------------------ resolveConfigDir

test("resolveConfigDir: --config-dir 优先于 XDG_CONFIG_HOME 与 home 默认值", () => {
  const env = { XDG_CONFIG_HOME: "/tmp/xdg" }
  assert.equal(
    resolveConfigDir({ configDir: "/tmp/explicit", env, home: "/tmp/home" }).endsWith("explicit"),
    true,
  )
  assert.equal(resolveConfigDir({ env, home: "/tmp/home" }).endsWith(join("xdg", "opencode")), true)
  assert.equal(
    resolveConfigDir({ env: {}, home: "/tmp/home" }).endsWith(join(".config", "opencode")),
    true,
  )
})

test("resolveConfigDir: 空白值回退到下一优先级，并拒绝文件系统根目录", () => {
  const env = { XDG_CONFIG_HOME: "   " }
  assert.equal(resolveConfigDir({ configDir: "  ", env, home: "/tmp/home" }).endsWith(join(".config", "opencode")), true)
  const root = parse(V03_DIR).root
  assert.throws(() => resolveConfigDir({ configDir: root }), /Refusing/)
})

// ------------------------------------------------------------------ mergeAgentsPolicy / removeAgentsPolicy

test("mergeAgentsPolicy: 新建 / 追加 / 替换 三种动作", () => {
  const policy = "<!-- memory:begin -->\nPOLICY\n<!-- memory:end -->"

  const created = mergeAgentsPolicy(undefined, policy)
  assert.equal(created.action, "created")
  assert.equal(created.content, policy + "\n")

  const appended = mergeAgentsPolicy("# My rules\nkeep me\n", policy)
  assert.equal(appended.action, "appended")
  assert.equal(appended.content, `# My rules\nkeep me\n\n${policy}\n`)

  const current = `before\n${policy.replace("POLICY", "OLD")}\nafter\n`
  const updated = mergeAgentsPolicy(current, policy)
  assert.equal(updated.action, "updated")
  assert.equal(updated.content, `before\n${policy}\nafter\n`)
})

test("mergeAgentsPolicy: 重复合并不累积；缺少 end 标记时替换到文件末尾；保留 CRLF", () => {
  const policy = "<!-- memory:begin -->\nP\n<!-- memory:end -->"
  const first = mergeAgentsPolicy("user\n", policy)
  const second = mergeAgentsPolicy(first.content, policy)
  assert.equal(second.action, "updated")
  assert.equal(second.content, first.content)
  assert.equal(second.content.split("<!-- memory:begin -->").length, 2)

  const noEnd = mergeAgentsPolicy("head\n<!-- memory:begin -->\nOLD\nmore old\n", policy)
  assert.equal(noEnd.content, `head\n${policy}`)

  const crlf = mergeAgentsPolicy("line1\r\nline2\r\n", policy)
  assert.equal(crlf.action, "appended")
  assert.equal(crlf.content, `line1\r\nline2\r\n\r\n${policy.replace(/\n/g, "\r\n")}\r\n`)
})

test("removeAgentsPolicy: 删除标记段保留外部内容；无标记不变；只剩标记则清空", () => {
  const policy = "<!-- memory:begin -->\nP\n<!-- memory:end -->"
  const removed = removeAgentsPolicy(`before\n${policy}\nafter\n`)
  assert.equal(removed.removed, true)
  assert.equal(removed.content, "before\n\nafter\n")
  assert.equal(removed.content.includes("memory:begin"), false)

  const untouched = removeAgentsPolicy("plain\ncontent")
  assert.equal(untouched.removed, false)
  assert.equal(untouched.content, "plain\ncontent")

  const only = removeAgentsPolicy(`${policy}\n`)
  assert.equal(only.removed, true)
  assert.equal(only.content, "")
})

// ------------------------------------------------------------------ installOpenCode / uninstallOpenCode

test("installOpenCode: 拷贝 TS 源码、合并 AGENTS、命令、记忆模板，并清理旧 v0.2 根模块", async () => {
  const { dir, cleanup } = await makeTempDir("gm-cli-")
  try {
    const configDir = join(dir, "opencode")
    const pluginDir = join(configDir, "plugins", "memory")
    await mkdir(pluginDir, { recursive: true })
    // legacy v0.2 root modules + an unrelated file that must be kept
    await writeFile(join(pluginDir, "types.ts"), "// old\n", "utf8")
    await writeFile(join(pluginDir, "domain.ts"), "// old\n", "utf8")
    await writeFile(join(pluginDir, "keep-me.ts"), "// keep\n", "utf8")
    // existing AGENTS.md without markers
    await writeFile(join(configDir, "AGENTS.md"), "# My own rules\nkeep me\n", "utf8")
    // existing memory README must not be overwritten
    await mkdir(join(configDir, "memory", "entries"), { recursive: true })
    await writeFile(join(configDir, "memory", "README.md"), "custom readme\n", "utf8")
    await writeFile(join(configDir, "memory", "entries", "e1.md"), "entry\n", "utf8")

    const result = installOpenCode({ configDir, sourceDir: V03_DIR, log: noopLog })

    assert.equal(result.configDir, resolveConfigDir({ configDir, env: {} }))
    assert.equal(result.agentsAction, "appended")
    assert.deepEqual(result.removedLegacy.sort(), ["domain.ts", "types.ts"])
    assert.equal(result.memoryReadmeCreated, false)
    assert.deepEqual(result.copiedCommands, ["memory.md", "recall.md", "remember.md"])

    // plugin layout: TS sources only
    const sourceCore = (await readdir(join(V03_DIR, "core"))).filter((n) => n.endsWith(".ts")).sort()
    assert.ok(sourceCore.includes("types.ts") && sourceCore.length >= 10)
    assert.deepEqual([...result.copiedCore].sort(), sourceCore)
    assert.deepEqual(await listNames(join(pluginDir, "core")), sourceCore)
    assert.equal(
      await readUtf8(join(pluginDir, "adapters", "opencode", "index.ts")),
      await readUtf8(join(V03_DIR, "adapters", "opencode", "index.ts")),
    )
    assert.equal(
      await readUtf8(join(pluginDir, "index.ts")),
      'export { default } from "./adapters/opencode/index.ts"\n',
    )
    assert.equal(await readUtf8(join(pluginDir, "types.ts")).catch(() => "MISSING"), "MISSING")
    assert.equal(await readUtf8(join(pluginDir, "domain.ts")).catch(() => "MISSING"), "MISSING")
    assert.equal(await readUtf8(join(pluginDir, "keep-me.ts")), "// keep\n")
    const pluginFiles = await listNames(pluginDir)
    assert.equal(pluginFiles.some((n) => n.endsWith(".js")), false)

    // AGENTS.md merged: user content kept, policy markers added
    const agents = await readUtf8(join(configDir, "AGENTS.md"))
    const policy = (await readUtf8(join(V03_DIR, "instructions", "AGENTS.md")))
      .replace(/\r\n?/g, "\n")
      .trimEnd()
    assert.ok(agents.startsWith("# My own rules\nkeep me\n\n"))
    assert.ok(agents.includes(policy))

    // commands
    for (const name of ["remember.md", "recall.md", "memory.md"]) {
      assert.equal(
        await readUtf8(join(configDir, "commands", name)),
        await readUtf8(join(V03_DIR, "commands", name)),
      )
    }

    // memory store (existing README and entries preserved)
    assert.equal((await stat(join(configDir, "memory", "entries"))).isDirectory(), true)
    assert.equal((await stat(join(configDir, "memory", "archive"))).isDirectory(), true)
    assert.equal(await readUtf8(join(configDir, "memory", "README.md")), "custom readme\n")
    assert.equal(await readUtf8(join(configDir, "memory", "entries", "e1.md")), "entry\n")

    // second install is idempotent for AGENTS.md
    const again = installOpenCode({ configDir, sourceDir: V03_DIR, log: noopLog })
    assert.equal(again.agentsAction, "updated")
    assert.equal(await readUtf8(join(configDir, "AGENTS.md")), agents)
    assert.deepEqual(again.removedLegacy, [])
  } finally {
    await cleanup()
  }
})

test("installOpenCode: 新建配置目录时创建 AGENTS.md 与 memory/README.md", async () => {
  const { dir, cleanup } = await makeTempDir("gm-cli-new-")
  try {
    const configDir = join(dir, "fresh")
    const result = installOpenCode({ configDir, sourceDir: V03_DIR, log: noopLog })
    assert.equal(result.agentsAction, "created")
    assert.equal(result.memoryReadmeCreated, true)
    assert.equal(
      await readUtf8(join(configDir, "memory", "README.md")),
      await readUtf8(join(V03_DIR, "memory-template", "README.md")),
    )
    const agents = await readUtf8(join(configDir, "AGENTS.md"))
    assert.ok(agents.startsWith("<!-- memory:begin -->"))
  } finally {
    await cleanup()
  }
})

test("installOpenCode: 迁移旧命名（plugins/global-memory 与旧标记段），不丢用户内容", async () => {
  const { dir, cleanup } = await makeTempDir("gm-cli-legacy-")
  try {
    const configDir = join(dir, "opencode")
    const legacyDir = join(configDir, "plugins", "global-memory")
    await mkdir(legacyDir, { recursive: true })
    await writeFile(join(legacyDir, "index.ts"), "// old\n", "utf8")
    await mkdir(join(configDir, "memory", "entries"), { recursive: true })
    await writeFile(join(configDir, "memory", "entries", "keep.md"), "kept\n", "utf8")
    await writeFile(
      join(configDir, "AGENTS.md"),
      "# My rules\n\n<!-- global-memory:begin -->\nOLD POLICY\n<!-- global-memory:end -->\n\ntail\n",
      "utf8",
    )

    const result = installOpenCode({ configDir, sourceDir: V03_DIR, log: noopLog })
    assert.equal(result.legacyPluginRemoved, true)
    assert.equal(result.legacyAgentsMigrated, true)
    assert.equal(existsSync(legacyDir), false)
    assert.equal(existsSync(join(configDir, "plugins", "memory", "index.ts")), true)

    const agents = await readUtf8(join(configDir, "AGENTS.md"))
    assert.equal(agents.includes("<!-- global-memory:begin -->"), false)
    assert.ok(agents.startsWith("# My rules\n"))
    assert.ok(agents.includes("<!-- memory:begin -->"))
    assert.ok(agents.includes("tail"))
    // memory data untouched
    assert.equal(await readUtf8(join(configDir, "memory", "entries", "keep.md")), "kept\n")
  } finally {
    await cleanup()
  }
})

test("uninstallOpenCode: 清理旧命名（plugins/global-memory 与旧标记段）残留", async () => {
  const { dir, cleanup } = await makeTempDir("gm-cli-legacy-un-")
  try {
    const configDir = join(dir, "opencode")
    const legacyDir = join(configDir, "plugins", "global-memory")
    await mkdir(legacyDir, { recursive: true })
    await writeFile(join(legacyDir, "index.ts"), "// old\n", "utf8")
    await writeFile(
      join(configDir, "AGENTS.md"),
      "mine\n<!-- global-memory:begin -->\nOLD\n<!-- global-memory:end -->\n",
      "utf8",
    )

    const result = uninstallOpenCode({ configDir, log: noopLog })
    assert.equal(result.legacyPluginRemoved, true)
    assert.equal(result.pluginRemoved, false)
    assert.equal(result.agentsSectionRemoved, true)
    assert.equal(existsSync(legacyDir), false)
    assert.equal(existsSync(join(configDir, "plugins")), false)
    assert.equal(await readUtf8(join(configDir, "AGENTS.md")), "mine\n")
  } finally {
    await cleanup()
  }
})

test("uninstallOpenCode: 默认保留 memory 数据，并清理插件/命令/AGENTS 段", async () => {
  const { dir, cleanup } = await makeTempDir("gm-cli-un-")
  try {
    const configDir = join(dir, "opencode")
    await mkdir(configDir, { recursive: true })
    await writeFile(join(configDir, "AGENTS.md"), "my rules\n", "utf8")
    await mkdir(join(configDir, "commands"), { recursive: true })
    await writeFile(join(configDir, "commands", "other.md"), "other\n", "utf8")
    installOpenCode({ configDir, sourceDir: V03_DIR, log: noopLog })
    await writeFile(join(configDir, "memory", "entries", "keep.md"), "kept\n", "utf8")

    const result = uninstallOpenCode({ configDir, log: noopLog })
    assert.equal(result.pluginRemoved, true)
    assert.deepEqual(result.removedCommands.sort(), ["memory.md", "recall.md", "remember.md"])
    assert.equal(result.agentsSectionRemoved, true)
    assert.equal(result.memoryPurged, false)
    assert.equal(result.memoryKeptPath, join(configDir, "memory"))
    assert.equal(existsSync(join(configDir, "plugins", "memory")), false)
    assert.equal(existsSync(join(configDir, "commands", "remember.md")), false)
    assert.equal(existsSync(join(configDir, "commands", "recall.md")), false)
    assert.equal(existsSync(join(configDir, "commands", "memory.md")), false)
    assert.equal(await readUtf8(join(configDir, "commands", "other.md")), "other\n")
    assert.equal(await readUtf8(join(configDir, "AGENTS.md")), "my rules\n")
    assert.equal(await readUtf8(join(configDir, "memory", "entries", "keep.md")), "kept\n")
  } finally {
    await cleanup()
  }
})

test("uninstallOpenCode: purgeData 删除 memory 目录；缺失目标时安全跳过", async () => {
  const { dir, cleanup } = await makeTempDir("gm-cli-purge-")
  try {
    const configDir = join(dir, "opencode")
    installOpenCode({ configDir, sourceDir: V03_DIR, log: noopLog })
    const result = uninstallOpenCode({ configDir, purgeData: true, log: noopLog })
    assert.equal(result.memoryPurged, true)
    assert.equal(existsSync(join(configDir, "memory")), false)
    // a fresh install leaves nothing behind: empty AGENTS.md and empty dirs are removed too
    assert.equal(existsSync(join(configDir, "AGENTS.md")), false)
    assert.equal(existsSync(join(configDir, "commands")), false)
    assert.equal(existsSync(join(configDir, "plugins")), false)

    const second = uninstallOpenCode({ configDir, purgeData: true, log: noopLog })
    assert.equal(second.pluginRemoved, false)
    assert.deepEqual(second.removedCommands, [])
    assert.equal(second.agentsSectionRemoved, false)
    assert.equal(second.memoryPurged, false)
  } finally {
    await cleanup()
  }
})

test("uninstallOpenCode: 新建安装后卸载（保留 memory）也不留空 AGENTS.md 与空目录", async () => {
  const { dir, cleanup } = await makeTempDir("gm-cli-clean-")
  try {
    const configDir = join(dir, "opencode")
    installOpenCode({ configDir, sourceDir: V03_DIR, log: noopLog })
    assert.equal(existsSync(join(configDir, "AGENTS.md")), true)

    const result = uninstallOpenCode({ configDir, log: noopLog })
    assert.equal(result.pluginRemoved, true)
    assert.equal(result.agentsSectionRemoved, true)
    assert.equal(result.memoryPurged, false)
    assert.equal(existsSync(join(configDir, "AGENTS.md")), false)
    assert.equal(existsSync(join(configDir, "commands")), false)
    assert.equal(existsSync(join(configDir, "plugins")), false)
    assert.equal(existsSync(join(configDir, "memory")), true)

    // after --purge-data the config dir only contains what the user had before (here: nothing new)
    uninstallOpenCode({ configDir, purgeData: true, log: noopLog })
    assert.equal(existsSync(join(configDir, "memory")), false)
    assert.deepEqual(await listNames(configDir), [])
  } finally {
    await cleanup()
  }
})

// ------------------------------------------------------------------ 编译产物 CLI（dist 存在时才跑）

test("dist/cli.js: --version / --help / 未知命令退出码", { skip: !HAS_DIST }, () => {
  const version = spawnSync(process.execPath, [DIST_CLI, "--version"], { encoding: "utf8" })
  assert.equal(version.status, 0)
  assert.equal(version.stdout.trim(), "0.3.2")

  const shortVersion = spawnSync(process.execPath, [DIST_CLI, "-v"], { encoding: "utf8" })
  assert.equal(shortVersion.status, 0)
  assert.equal(shortVersion.stdout.trim(), "0.3.2")

  const help = spawnSync(process.execPath, [DIST_CLI, "--help"], { encoding: "utf8" })
  assert.equal(help.status, 0)
  assert.match(help.stdout, /Usage: agent-memory-plugin/)
  assert.match(help.stdout, /install/)
  assert.match(help.stdout, /uninstall/)

  const unknown = spawnSync(process.execPath, [DIST_CLI, "bogus"], { encoding: "utf8" })
  assert.equal(unknown.status, 2)
  assert.match(unknown.stderr, /unknown command: bogus/)
  assert.match(unknown.stderr, /Usage: agent-memory-plugin/)
})

test("dist/cli.js: install / uninstall --purge-data 在临时目录端到端可用", { skip: !HAS_DIST }, async () => {
  const { dir, cleanup } = await makeTempDir("gm-cli-dist-")
  try {
    const configDir = join(dir, "opencode")
    const install = spawnSync(
      process.execPath,
      [DIST_CLI, "install", "--config-dir", configDir],
      { encoding: "utf8" },
    )
    assert.equal(install.status, 0, install.stderr)
    assert.match(install.stdout, /config dir:/)
    assert.match(install.stdout, /opencode service restart/)

    assert.equal(existsSync(join(configDir, "plugins", "memory", "index.ts")), true)
    assert.equal(
      existsSync(join(configDir, "plugins", "memory", "adapters", "opencode", "index.ts")),
      true,
    )
    const coreFiles = await listNames(join(configDir, "plugins", "memory", "core"))
    assert.ok(coreFiles.includes("types.ts"))
    assert.equal(coreFiles.some((n) => n.endsWith(".js")), false)
    assert.equal(existsSync(join(configDir, "commands", "remember.md")), true)
    assert.equal(existsSync(join(configDir, "memory", "README.md")), true)
    assert.match(await readUtf8(join(configDir, "AGENTS.md")), /<!-- memory:begin -->/)

    const uninstall = spawnSync(
      process.execPath,
      [DIST_CLI, "uninstall", "--config-dir", configDir],
      { encoding: "utf8" },
    )
    assert.equal(uninstall.status, 0, uninstall.stderr)
    assert.match(uninstall.stdout, /\[keep\] memory data kept/)
    assert.equal(existsSync(join(configDir, "plugins", "memory")), false)
    assert.equal(existsSync(join(configDir, "plugins")), false)
    assert.equal(existsSync(join(configDir, "commands")), false)
    assert.equal(existsSync(join(configDir, "AGENTS.md")), false)
    assert.equal(existsSync(join(configDir, "memory")), true)

    const purge = spawnSync(
      process.execPath,
      [DIST_CLI, "uninstall", "--config-dir", configDir, "--purge-data"],
      { encoding: "utf8" },
    )
    assert.equal(purge.status, 0, purge.stderr)
    assert.equal(existsSync(join(configDir, "memory")), false)

    const badOption = spawnSync(
      process.execPath,
      [DIST_CLI, "install", "--nope"],
      { encoding: "utf8" },
    )
    assert.equal(badOption.status, 2)
    assert.match(badOption.stderr, /unknown option: --nope/)
  } finally {
    await cleanup()
  }
})

function rpcLines(): string {
  return (
    [
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "test", version: "0" } },
      }),
      JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
      JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
      JSON.stringify({ jsonrpc: "2.0", id: 3, method: "ping" }),
    ].join("\n") + "\n"
  )
}

function parseRpc(stdout: string): Array<Record<string, any>> {
  return stdout
    .split(/\r?\n/)
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as Record<string, any>)
}

test("dist MCP: cli 无参数 / mcp 子命令 / server.js 直接运行都只启动一个 stdio server", { skip: !HAS_DIST }, async () => {
  const { dir, cleanup } = await makeTempDir("gm-cli-mcp-")
  try {
    const projectDir = join(dir, "project")
    const globalDir = join(dir, "global")
    await mkdir(projectDir, { recursive: true })
    await mkdir(globalDir, { recursive: true })
    const flagArgs = ["--project", projectDir, "--global", globalDir]

    const invocations: Array<{ label: string; args: string[] }> = [
      { label: "cli --project/--global", args: [DIST_CLI, ...flagArgs] },
      { label: "cli mcp --project/--global", args: [DIST_CLI, "mcp", ...flagArgs] },
      { label: "server.js direct", args: [DIST_SERVER, ...flagArgs] },
    ]

    for (const { label, args } of invocations) {
      const run = spawnSync(process.execPath, args, {
        input: rpcLines(),
        encoding: "utf8",
        cwd: dir,
        timeout: 15000,
      })
      assert.equal(run.error, undefined, `${label}: spawn error ${String(run.error)}`)
      assert.equal(run.status, 0, `${label}: stderr=${run.stderr}`)
      const messages = parseRpc(run.stdout)
      const init = messages.find((m) => m.id === 1)
      assert.ok(init, `${label}: missing initialize response`)
      assert.equal(init.result.serverInfo.name, "agent-memory")
      assert.equal(init.result.serverInfo.version, "0.3.2")
      const list = messages.find((m) => m.id === 2)
      assert.ok(list, `${label}: missing tools/list response`)
      assert.equal(list.result.tools.length, 9)
      assert.ok(messages.find((m) => m.id === 3), `${label}: missing ping response`)
      // 守卫修正后不应出现双重启动（初始化日志只出现一次）
      const starts = run.stderr.split("stdio ready").length - 1
      assert.equal(starts, 1, `${label}: server started ${starts} times; stderr=${run.stderr}`)
    }
  } finally {
    await cleanup()
  }
})

test("dist MCP: 被 import 时不自动启动（cli 导入 server 不产生副作用）", { skip: !HAS_DIST }, () => {
  const code =
    "import('" +
    new URL("../../dist/adapters/mcp/server.js", import.meta.url).href +
    "').then((m) => { console.log(typeof m.startServer, typeof m.isDirectRun); })"
  const run = spawnSync(process.execPath, ["--input-type=module", "-e", code], {
    encoding: "utf8",
    timeout: 15000,
  })
  assert.equal(run.status, 0, run.stderr)
  assert.equal(run.stdout.trim(), "function function")
  assert.equal(run.stderr.includes("stdio ready"), false)
})
