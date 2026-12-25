#!/usr/bin/env node
/**
 * agent-memory-plugin CLI（零运行时依赖，只用 Node 标准库）。
 *
 * 用法：
 *   agent-memory-plugin [mcp] [--project <dir>] [--global <dir>]   启动 stdio MCP server（默认）
 *   agent-memory-plugin install [--config-dir <dir>]               安装 OpenCode 插件（等价 install.ps1 / install.sh）
 *   agent-memory-plugin uninstall [--config-dir <dir>] [--purge-data]
 *   agent-memory-plugin review [--global <dir>] [--dry-run] [--if-due]   跑一次记忆复盘（等价 memory_review）
 *   agent-memory-plugin schedule [--time HH:MM] [--every <days>] [--global <dir>] [--remove] [--status]
 *   agent-memory-plugin --help | -h
 *   agent-memory-plugin --version | -v
 *
 * 资源目录定位：编译产物 `dist/cli.js` → 包内 `../v0.3/`；直接从 `v0.3/cli.ts` 跑 → 自身目录。
 * 安装只拷贝 TS 源码（core/*.ts + adapters/opencode/index.ts），由 OpenCode 的 Bun 直接加载，
 * 不拷贝编译后的 dist。
 */

import { execFileSync } from "node:child_process"
import { copyFileSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join, parse, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { isDirectRun, startServer } from "./adapters/mcp/server.ts"
import { PLUGIN_VERSION } from "./core/types.ts"
import { createOps } from "./core/ops.ts"
import { resolveGlobalMemoryRoot } from "./core/layout.ts"
import {
  SCHEDULE_TIME_PATTERN,
  clearReviewSchedule,
  localDate,
  readReviewStateFile,
  reviewStatePath,
  setReviewSchedule,
} from "./core/review.ts"
import type { ReviewState } from "./core/review.ts"

export const CLI_NAME = "agent-memory-plugin"
export const CLI_VERSION = PLUGIN_VERSION

export const MARKER_BEGIN = "<!-- memory:begin -->"
export const MARKER_END = "<!-- memory:end -->"

/** 旧命名（v0.2 / v0.3 早期）的插件目录名与 AGENTS.md 标记：安装/卸载时顺带清掉，升级不留残余 */
export const PLUGIN_DIR_NAME = "memory"
export const LEGACY_PLUGIN_DIR_NAME = "global-memory"
export const LEGACY_MARKER_BEGIN = "<!-- global-memory:begin -->"
export const LEGACY_MARKER_END = "<!-- global-memory:end -->"

/** 安装时会从插件根目录清理的旧 v0.2 模块（仅这 7 个文件名） */
export const LEGACY_ROOT_MODULES = [
  "types.ts",
  "text.ts",
  "storage.ts",
  "search.ts",
  "domain.ts",
  "review.ts",
  "source.ts",
] as const

/** 卸载时会删除的 3 个 slash command 文件 */
export const COMMAND_NAMES = ["remember.md", "recall.md", "memory.md"] as const

export const CLI_USAGE = `Usage: ${CLI_NAME} [command] [options]

Commands:
  (none), mcp          start the stdio MCP server (default)
  install              install the OpenCode plugin into the OpenCode config dir
  uninstall            remove the OpenCode plugin (keeps memory data by default)
  review               run one memory review (same as the memory_review tool)
  schedule             install a Linux systemd timer that runs review when due:
                       schedule --time 03:00 --every 7   (daily wake; runs only when next_due)

MCP options (passed through to the server):
  --project <dir>      project directory (workspace) for project-tier memory
  --global <dir>       global memory root directory

Install / uninstall options:
  --config-dir <dir>   OpenCode config directory
                       (default: $XDG_CONFIG_HOME/opencode, else ~/.config/opencode)
  --purge-data         with uninstall: also delete the memory store directory

Review / schedule options:
  --global <dir>       global memory root directory (default: AGENT_MEMORY_HOME / ~/.config/opencode/memory / ~/.agent-memory)
  --dry-run            review: preview only; schedule: print systemd units and exit
  --if-due             review: exit without running when today < next_due (used by the timer)
  --time HH:MM         schedule: local time to wake (default 03:00)
  --every <days>       schedule: review interval in days (default 7; 1 = every day)
  --remove             schedule: remove the timer and re-enable the hook reminder
  --status             schedule: show timer status and review-state schedule

General:
  --help, -h           show this help
  --version, -v        print the version

Examples:
  npx -y ${CLI_NAME}
  npx -y ${CLI_NAME} install
  npx -y ${CLI_NAME} uninstall [--purge-data]
  npx -y ${CLI_NAME} install --config-dir "D:\\some\\opencode"
  node dist/cli.js review --dry-run
  node dist/cli.js schedule --time 03:00 --every 7`

// ------------------------------------------------------------------ 纯逻辑（可测试）

export type Logger = (line: string) => void

export type ConfigDirOptions = {
  /** 显式 --config-dir（最高优先级） */
  configDir?: string
  /** 环境变量（默认 process.env）；读取 XDG_CONFIG_HOME */
  env?: Record<string, string | undefined>
  /** 用户主目录（默认 os.homedir()；测试可注入） */
  home?: string
}

function normalizeConfigDir(dir: string): string {
  const resolved = resolve(dir)
  const root = parse(resolved).root
  if (resolved === root) {
    throw new Error(`Refusing to use filesystem root as config dir: ${resolved}`)
  }
  return resolved
}

/** 解析 OpenCode 配置目录：显式 --config-dir > $XDG_CONFIG_HOME/opencode > ~/.config/opencode */
export function resolveConfigDir(options: ConfigDirOptions = {}): string {
  const explicit = options.configDir?.trim()
  if (explicit) return normalizeConfigDir(explicit)
  const env = options.env ?? (process.env as Record<string, string | undefined>)
  const xdg = env.XDG_CONFIG_HOME?.trim()
  if (xdg) return normalizeConfigDir(join(xdg, "opencode"))
  const home = options.home?.trim() || env.USERPROFILE?.trim() || env.HOME?.trim() || homedir()
  return normalizeConfigDir(join(home, ".config", "opencode"))
}

function detectEol(text: string): string {
  return text.includes("\r\n") ? "\r\n" : "\n"
}

export type MergeAction = "created" | "updated" | "appended"

/**
 * 把记忆策略合并进 AGENTS.md：
 * - current 不存在（undefined）→ 新建：策略原文 + 换行
 * - 已有 begin 标记 → 替换 begin..end 段（含标记），保留前后内容
 * - 没有标记 → 追加（空一行分隔），保留已有内容
 */
export function mergeAgentsPolicy(
  current: string | undefined,
  policy: string,
): { content: string; action: MergeAction } {
  // normalize policy line endings so callers can safely convert to the target file's EOL
  const normalizedPolicy = policy.replace(/\r\n?/g, "\n").trimEnd()
  if (current === undefined) {
    return { content: `${normalizedPolicy}\n`, action: "created" }
  }
  const eol = detectEol(current)
  const body = eol === "\n" ? normalizedPolicy : normalizedPolicy.replace(/\n/g, eol)
  const start = current.indexOf(MARKER_BEGIN)
  if (start >= 0) {
    const endMarkerAt = current.indexOf(MARKER_END, start)
    const end = endMarkerAt >= 0 ? endMarkerAt + MARKER_END.length : current.length
    return {
      content: current.slice(0, start) + body + current.slice(end),
      action: "updated",
    }
  }
  const trimmed = current.trimEnd()
  const prefix = trimmed.length > 0 ? trimmed + eol + eol : ""
  return { content: prefix + body + eol, action: "appended" }
}

function removeMarkerSection(
  current: string,
  beginMarker: string,
  endMarker: string,
): { content: string; removed: boolean } {
  const start = current.indexOf(beginMarker)
  if (start < 0) return { content: current, removed: false }
  const endMarkerAt = current.indexOf(endMarker, start)
  const end = endMarkerAt >= 0 ? endMarkerAt + endMarker.length : current.length
  const remaining = current.slice(0, start) + current.slice(end)
  if (remaining.trim().length === 0) return { content: "", removed: true }
  const eol = detectEol(remaining)
  return { content: remaining.trimEnd() + eol, removed: true }
}

/**
 * 从 AGENTS.md 删除 begin..end 标记段（含标记），保留其余内容；
 * 删除后尾部空白被裁掉（若整份只剩空白则写成空文件），与 install.ps1 / install.sh 一致。
 */
export function removeAgentsPolicy(current: string): { content: string; removed: boolean } {
  return removeMarkerSection(current, MARKER_BEGIN, MARKER_END)
}

/** 删除旧命名（`<!-- global-memory:… -->`）的标记段：升级时迁移用，没有则原样返回 */
export function removeLegacyAgentsPolicy(current: string): { content: string; removed: boolean } {
  return removeMarkerSection(current, LEGACY_MARKER_BEGIN, LEGACY_MARKER_END)
}

/** 定位包内 v0.3 资源目录（dist/cli.js → ../v0.3；v0.3/cli.ts → 自身目录） */
export function resolveSourceDir(moduleUrl: string = import.meta.url): string {
  const here = dirname(fileURLToPath(moduleUrl))
  const candidates = [resolve(here, "..", "v0.3"), here]
  for (const dir of candidates) {
    if (
      existsSync(join(dir, "core")) &&
      existsSync(join(dir, "adapters", "opencode", "index.ts")) &&
      existsSync(join(dir, "instructions", "AGENTS.md"))
    ) {
      return dir
    }
  }
  return candidates[0] ?? here
}

// ------------------------------------------------------------------ install / uninstall

export type InstallOptions = ConfigDirOptions & {
  /** 资源目录（默认自动定位包内 v0.3） */
  sourceDir?: string
  /** 日志输出（默认 console.log） */
  log?: Logger
  /** 用于定位资源目录的模块 URL（测试用） */
  moduleUrl?: string
}

export type InstallResult = {
  configDir: string
  pluginDir: string
  agentsAction: MergeAction
  copiedCore: string[]
  removedLegacy: string[]
  legacyPluginRemoved: boolean
  legacyAgentsMigrated: boolean
  copiedCommands: string[]
  memoryReadmeCreated: boolean
}

export function installOpenCode(options: InstallOptions = {}): InstallResult {
  const log = options.log ?? ((line: string) => console.log(line))
  const configDir = resolveConfigDir(options)
  const sourceDir = options.sourceDir ? resolve(options.sourceDir) : resolveSourceDir(options.moduleUrl)

  const coreSource = join(sourceDir, "core")
  const adapterSource = join(sourceDir, "adapters", "opencode", "index.ts")
  const policySource = join(sourceDir, "instructions", "AGENTS.md")
  const commandsSource = join(sourceDir, "commands")
  const memoryTemplateSource = join(sourceDir, "memory-template", "README.md")
  for (const required of [coreSource, adapterSource, policySource, commandsSource, memoryTemplateSource]) {
    if (!existsSync(required)) throw new Error(`Missing package resource: ${required}`)
  }

  log(`config dir: ${configDir}`)

  const pluginDir = join(configDir, "plugins", PLUGIN_DIR_NAME)
  const coreTarget = join(pluginDir, "core")
  const adapterTarget = join(pluginDir, "adapters", "opencode")
  const commandsDir = join(configDir, "commands")
  const agentsPath = join(configDir, "AGENTS.md")
  const memoryRoot = join(configDir, "memory")

  // 1. plugin (entry + core + OpenCode adapter) — TS sources only, never dist
  mkdirSync(coreTarget, { recursive: true })
  mkdirSync(adapterTarget, { recursive: true })
  const copiedCore: string[] = []
  for (const entry of readdirSync(coreSource).sort()) {
    if (!entry.endsWith(".ts")) continue
    const from = join(coreSource, entry)
    if (!statSync(from).isFile()) continue
    copyFileSync(from, join(coreTarget, entry))
    copiedCore.push(entry)
  }
  copyFileSync(adapterSource, join(adapterTarget, "index.ts"))
  writeFileSync(
    join(pluginDir, "index.ts"),
    'export { default } from "./adapters/opencode/index.ts"\n',
    "utf8",
  )
  log(`  [ok] plugin  -> ${pluginDir} (core + adapters/opencode + index.ts)`)

  // 1a. remove the legacy plugin directory (<config>/plugins/global-memory) if present
  const legacyPluginDir = join(configDir, "plugins", LEGACY_PLUGIN_DIR_NAME)
  let legacyPluginRemoved = false
  if (existsSync(legacyPluginDir)) {
    rmSync(legacyPluginDir, { recursive: true, force: true })
    legacyPluginRemoved = true
    log(`  [ok] removed legacy plugin -> ${legacyPluginDir}`)
  }

  // 1b. remove legacy v0.2 root modules left at the plugin root
  const removedLegacy: string[] = []
  for (const name of LEGACY_ROOT_MODULES) {
    const legacy = join(pluginDir, name)
    if (existsSync(legacy)) {
      rmSync(legacy, { force: true })
      removedLegacy.push(name)
    }
  }
  if (removedLegacy.length > 0) {
    log(`  [ok] removed legacy v0.2 root modules: ${removedLegacy.join(", ")}`)
  } else {
    log("  [ok] no legacy v0.2 root modules to clean")
  }

  // 2. global AGENTS.md (merge by markers, keep unrelated user content)
  mkdirSync(configDir, { recursive: true })
  const policy = readFileSync(policySource, "utf8").trimEnd()
  let currentAgents = existsSync(agentsPath) ? readFileSync(agentsPath, "utf8") : undefined
  let legacyAgentsMigrated = false
  if (currentAgents !== undefined) {
    const stripped = removeLegacyAgentsPolicy(currentAgents)
    if (stripped.removed) {
      currentAgents = stripped.content
      legacyAgentsMigrated = true
    }
  }
  const merged = mergeAgentsPolicy(currentAgents, policy)
  writeFileSync(agentsPath, merged.content, "utf8")
  if (legacyAgentsMigrated) log("  [ok] removed legacy AGENTS.md section (migrated)")
  if (merged.action === "created") log("  [ok] AGENTS.md created")
  else if (merged.action === "updated") log("  [ok] AGENTS.md section updated")
  else log("  [ok] AGENTS.md section appended (existing content kept)")

  // 3. global slash commands
  mkdirSync(commandsDir, { recursive: true })
  const copiedCommands: string[] = []
  for (const entry of readdirSync(commandsSource).sort()) {
    if (!entry.endsWith(".md")) continue
    const from = join(commandsSource, entry)
    if (!statSync(from).isFile()) continue
    copyFileSync(from, join(commandsDir, entry))
    copiedCommands.push(entry)
  }
  log(`  [ok] commands -> ${commandsDir} (/remember /recall /memory)`)

  // 4. memory store
  mkdirSync(join(memoryRoot, "entries"), { recursive: true })
  mkdirSync(join(memoryRoot, "archive"), { recursive: true })
  const memoryReadme = join(memoryRoot, "README.md")
  let memoryReadmeCreated = false
  if (!existsSync(memoryReadme)) {
    copyFileSync(memoryTemplateSource, memoryReadme)
    memoryReadmeCreated = true
  }
  log(`  [ok] memory  -> ${memoryRoot}`)

  // 5. global skills (optional; parity with install.ps1 / install.sh)
  const skillsSource = join(sourceDir, "skills")
  if (existsSync(skillsSource) && statSync(skillsSource).isDirectory()) {
    const skillsTarget = join(configDir, "skills")
    mkdirSync(skillsTarget, { recursive: true })
    cpSync(skillsSource, skillsTarget, { recursive: true })
    log(`  [ok] skills  -> ${skillsTarget}`)
  }

  log("")
  log("Done. Restart the OpenCode service so the new tools are picked up:")
  log("  opencode service restart")

  return {
    configDir,
    pluginDir,
    agentsAction: merged.action,
    copiedCore,
    removedLegacy,
    legacyPluginRemoved,
    legacyAgentsMigrated,
    copiedCommands,
    memoryReadmeCreated,
  }
}

export type UninstallOptions = ConfigDirOptions & {
  purgeData?: boolean
  log?: Logger
}

export type UninstallResult = {
  configDir: string
  pluginRemoved: boolean
  legacyPluginRemoved: boolean
  removedCommands: string[]
  agentsSectionRemoved: boolean
  memoryPurged: boolean
  memoryKeptPath?: string
}

export function uninstallOpenCode(options: UninstallOptions = {}): UninstallResult {
  const log = options.log ?? ((line: string) => console.log(line))
  const configDir = resolveConfigDir(options)
  const purgeData = options.purgeData === true

  const pluginDir = join(configDir, "plugins", PLUGIN_DIR_NAME)
  const legacyPluginDir = join(configDir, "plugins", LEGACY_PLUGIN_DIR_NAME)
  const commandsDir = join(configDir, "commands")
  const agentsPath = join(configDir, "AGENTS.md")
  const memoryRoot = join(configDir, "memory")

  log(`config dir: ${configDir}`)
  log("Uninstalling memory ...")

  // 1. plugin directory (current + legacy location)
  let pluginRemoved = false
  if (existsSync(pluginDir)) {
    rmSync(pluginDir, { recursive: true, force: true })
    pluginRemoved = true
    log(`  [ok] removed plugin  -> ${pluginDir}`)
  } else {
    log(`  [skip] plugin not found: ${pluginDir}`)
  }
  let legacyPluginRemoved = false
  if (existsSync(legacyPluginDir)) {
    rmSync(legacyPluginDir, { recursive: true, force: true })
    legacyPluginRemoved = true
    log(`  [ok] removed legacy plugin -> ${legacyPluginDir}`)
  }

  // 1b. remove empty directories left behind (only if empty — user files are never touched)
  const pluginsDir = join(configDir, "plugins")
  if (existsSync(pluginsDir) && readdirSync(pluginsDir).length === 0) {
    rmSync(pluginsDir, { recursive: true, force: true })
    log(`  [ok] removed empty dir -> ${pluginsDir}`)
  }

  // 2. commands (only the three files we install)
  const removedCommands: string[] = []
  for (const name of COMMAND_NAMES) {
    const commandPath = join(commandsDir, name)
    if (existsSync(commandPath)) {
      rmSync(commandPath, { force: true })
      removedCommands.push(name)
    }
  }
  if (removedCommands.length > 0) {
    log(`  [ok] removed commands: ${removedCommands.join(", ")}`)
  } else {
    log(`  [skip] no memory commands found in ${commandsDir}`)
  }
  if (existsSync(commandsDir) && readdirSync(commandsDir).length === 0) {
    rmSync(commandsDir, { recursive: true, force: true })
    log(`  [ok] removed empty dir -> ${commandsDir}`)
  }

  // 3. AGENTS.md marker section (current + legacy markers; other content kept)
  let agentsSectionRemoved = false
  if (existsSync(agentsPath)) {
    const current = readFileSync(agentsPath, "utf8")
    let content = current
    let removedAny = false
    const strip = (fn: (text: string) => { content: string; removed: boolean }) => {
      const result = fn(content)
      if (result.removed) {
        content = result.content
        removedAny = true
      }
    }
    strip(removeAgentsPolicy)
    strip(removeLegacyAgentsPolicy)
    if (removedAny) {
      if (content.trim().length === 0) {
        // the file only held our section → delete the file itself to leave no residue
        rmSync(agentsPath, { force: true })
        log("  [ok] removed memory section from AGENTS.md (empty file deleted)")
      } else {
        writeFileSync(agentsPath, content, "utf8")
        log("  [ok] removed memory section from AGENTS.md")
      }
      agentsSectionRemoved = true
    } else {
      log("  [skip] no memory section markers in AGENTS.md")
    }
  } else {
    log(`  [skip] AGENTS.md not found: ${agentsPath}`)
  }

  // 4. memory data: kept by default, deleted only with --purge-data
  let memoryPurged = false
  let memoryKeptPath: string | undefined
  if (purgeData) {
    if (existsSync(memoryRoot)) {
      rmSync(memoryRoot, { recursive: true, force: true })
      memoryPurged = true
      log(`  [ok] purged memory data -> ${memoryRoot}`)
    } else {
      log(`  [skip] memory data not found: ${memoryRoot}`)
    }
  } else {
    memoryKeptPath = memoryRoot
    log(`  [keep] memory data kept at: ${memoryRoot}`)
    log("         (re-run with uninstall --purge-data to delete it)")
  }

  log("")
  log("Uninstall done. Restart the OpenCode service:")
  log("  opencode service restart")

  return {
    configDir,
    pluginRemoved,
    legacyPluginRemoved,
    removedCommands,
    agentsSectionRemoved,
    memoryPurged,
    ...(memoryKeptPath !== undefined ? { memoryKeptPath } : {}),
  }
}

// ------------------------------------------------------------------ 命令行解析

export type CliIo = {
  out: Logger
  err: Logger
}

type ConfigArgParseResult =
  | { ok: true; configDir?: string; purgeData: boolean; help: boolean }
  | { ok: false; message: string }

function parseInstallArgs(args: readonly string[], allowPurge: boolean): ConfigArgParseResult {
  let configDir: string | undefined
  let purgeData = false
  let help = false
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (arg === undefined) continue
    if (arg === "--help" || arg === "-h") {
      help = true
      continue
    }
    if (arg === "--purge-data" && allowPurge) {
      purgeData = true
      continue
    }
    if (arg === "--config-dir") {
      const value = args[i + 1]
      if (value === undefined || value.trim() === "" || value.startsWith("--")) {
        return { ok: false, message: "--config-dir requires a directory" }
      }
      configDir = value
      i++
      continue
    }
    if (arg.startsWith("--config-dir=")) {
      const value = arg.slice("--config-dir=".length)
      if (value.trim() === "") return { ok: false, message: "--config-dir requires a directory" }
      configDir = value
      continue
    }
    return { ok: false, message: `unknown option: ${arg}` }
  }
  return { ok: true, ...(configDir !== undefined ? { configDir } : {}), purgeData, help }
}

// ------------------------------------------------------------------ 定时自动复盘（Linux systemd timer）

export const REVIEW_TIMER_NAME = "agent-memory-review.timer"
export const REVIEW_SERVICE_NAME = "agent-memory-review.service"
export const DEFAULT_REVIEW_TIME = "03:00"
export const DEFAULT_REVIEW_EVERY_DAYS = 7

export type ScheduleUnitOptions = {
  nodePath: string
  cliPath: string
  globalRoot: string
  /** HH:MM */
  time: string
}

function quoteSystemdArg(value: string): string {
  return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`
}

/**
 * 生成 systemd service + timer 单元内容（纯函数，方便测试）。
 * timer 每天在 time 醒来（Persistent=true：关机错过会补跑）；`review --if-due` 只在 next_due 到期那天真正执行。
 */
export function buildReviewSystemdUnits(options: ScheduleUnitOptions): { service: string; timer: string } {
  const exec = [
    quoteSystemdArg(options.nodePath),
    quoteSystemdArg(options.cliPath),
    "review",
    "--global",
    quoteSystemdArg(options.globalRoot),
    "--if-due",
  ].join(" ")
  const service = [
    "[Unit]",
    "Description=agent-memory periodic review (memory_review, runs only when due)",
    "After=local-fs.target",
    "",
    "[Service]",
    "Type=oneshot",
    `ExecStart=${exec}`,
    "",
  ].join("\n")
  const timer = [
    "[Unit]",
    `Description=agent-memory review scheduler (daily wake at ${options.time}, runs when due)`,
    "",
    "[Timer]",
    `OnCalendar=*-*-* ${options.time}:00`,
    "Persistent=true",
    `Unit=${REVIEW_SERVICE_NAME}`,
    "",
    "[Install]",
    "WantedBy=timers.target",
    "",
  ].join("\n")
  return { service, timer }
}

export type ScheduleContext = {
  platform?: NodeJS.Platform
  isRoot?: boolean
  home?: string
  /** 覆盖 systemd 单元目录（测试用） */
  systemdDir?: string
  /** 覆盖调用 systemctl 的方式（测试用） */
  run?: (cmd: string, args: string[]) => string
  now?: Date
}

function resolveSystemdScope(context: ScheduleContext): { dir: string; systemctl: string[] } {
  const platform = context.platform ?? process.platform
  if (platform !== "linux") {
    throw new Error(
      "scheduled review uses systemd (Linux only). On other systems keep the hook reminder + manual memory_review, " +
        "or call `node dist/cli.js review --if-due` from your OS scheduler.",
    )
  }
  const isRoot =
    context.isRoot ?? (typeof process.getuid === "function" ? process.getuid() === 0 : false)
  if (context.systemdDir) {
    return { dir: context.systemdDir, systemctl: isRoot ? ["systemctl"] : ["systemctl", "--user"] }
  }
  if (isRoot) return { dir: "/etc/systemd/system", systemctl: ["systemctl"] }
  const home = context.home ?? homedir()
  return { dir: join(home, ".config", "systemd", "user"), systemctl: ["systemctl", "--user"] }
}

function defaultRunSystemctl(cmd: string, args: string[]): string {
  return execFileSync(cmd, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] })
}

function resolveCliGlobalRoot(explicit?: string): string {
  return resolveGlobalMemoryRoot({
    directory: explicit,
    env: process.env as Record<string, string | undefined>,
    home: homedir(),
  })
}

export type InstallScheduleOptions = ScheduleContext & {
  time?: string
  everyDays?: number
  globalRoot?: string
  cliPath?: string
  nodePath?: string
  log?: Logger
  dryRun?: boolean
}

/** 安装 / 更新 systemd timer 并写入 review-state.json 的 schedule 标记（开启后钩子到期提醒停用）。 */
export async function installReviewSchedule(
  options: InstallScheduleOptions = {},
): Promise<{ timerPath: string; servicePath: string; state?: ReviewState }> {
  const log = options.log ?? ((line: string) => console.log(line))
  const time = String(options.time ?? DEFAULT_REVIEW_TIME).trim()
  if (!SCHEDULE_TIME_PATTERN.test(time)) {
    throw new Error(`--time must be HH:MM (00:00–23:59), got: ${JSON.stringify(options.time)}`)
  }
  const everyDays = Number(options.everyDays ?? DEFAULT_REVIEW_EVERY_DAYS)
  if (!Number.isFinite(everyDays) || everyDays < 1 || everyDays > 365) {
    throw new Error(`--every must be an integer between 1 and 365, got: ${JSON.stringify(options.everyDays)}`)
  }
  const every = Math.round(everyDays)
  const nodePath = options.nodePath ?? process.execPath
  const cliPath = options.cliPath ?? fileURLToPath(import.meta.url)
  const globalRoot = options.globalRoot ?? resolveCliGlobalRoot()
  const units = buildReviewSystemdUnits({ nodePath, cliPath, globalRoot, time })

  if (options.dryRun) {
    log(`# dry-run: would install ${REVIEW_SERVICE_NAME} + ${REVIEW_TIMER_NAME}`)
    log(`# schedule: time=${time} every=${every} day(s) · global=${globalRoot}`)
    log(`--- ${REVIEW_SERVICE_NAME} ---`)
    log(units.service)
    log(`--- ${REVIEW_TIMER_NAME} ---`)
    log(units.timer)
    return { timerPath: "", servicePath: "" }
  }

  const { dir, systemctl } = resolveSystemdScope(options)
  const run = options.run ?? defaultRunSystemctl
  mkdirSync(dir, { recursive: true })
  const servicePath = join(dir, REVIEW_SERVICE_NAME)
  const timerPath = join(dir, REVIEW_TIMER_NAME)
  writeFileSync(servicePath, units.service, "utf8")
  writeFileSync(timerPath, units.timer, "utf8")
  run(systemctl[0], [...systemctl.slice(1), "daemon-reload"])
  run(systemctl[0], [...systemctl.slice(1), "enable", "--now", REVIEW_TIMER_NAME])
  const state = await setReviewSchedule(globalRoot, { time, everyDays: every }, options.now ?? new Date())
  log(`[ok] timer installed -> ${timerPath}`)
  log(`     wakes daily at ${time}; runs review only when due (next_due: ${state.next_due}, every ${every} day(s))`)
  log("     hook due-reminder is now disabled (the timer takes over); manual memory_review still works")
  return { timerPath, servicePath, state }
}

/** 卸载 systemd timer 并清掉 schedule 标记（钩子到期提醒恢复）。 */
export async function removeReviewSchedule(
  options: ScheduleContext & { globalRoot?: string; log?: Logger },
): Promise<{ timerPath?: string; state?: ReviewState }> {
  const log = options.log ?? ((line: string) => console.log(line))
  let timerPath: string | undefined
  let dir: string | undefined
  let systemctl: string[] = []
  try {
    const scope = resolveSystemdScope(options)
    dir = scope.dir
    systemctl = scope.systemctl
  } catch {
    // 非 Linux / 没有 systemd：只清状态标记
  }
  if (dir && systemctl.length > 0) {
    const run = options.run ?? defaultRunSystemctl
    timerPath = join(dir, REVIEW_TIMER_NAME)
    const servicePath = join(dir, REVIEW_SERVICE_NAME)
    try {
      run(systemctl[0], [...systemctl.slice(1), "disable", "--now", REVIEW_TIMER_NAME])
    } catch (error) {
      log(`[skip] systemctl disable failed (ignored): ${errorMessage(error)}`)
    }
    for (const file of [timerPath, servicePath]) {
      if (existsSync(file)) rmSync(file, { force: true })
    }
    try {
      run(systemctl[0], [...systemctl.slice(1), "daemon-reload"])
    } catch (error) {
      log(`[skip] systemctl daemon-reload failed (ignored): ${errorMessage(error)}`)
    }
  }
  const globalRoot = options.globalRoot ?? resolveCliGlobalRoot()
  const state = await clearReviewSchedule(globalRoot, options.now ?? new Date())
  log("[ok] schedule removed; hook due-reminder re-enabled (manual memory_review still works)")
  return { ...(timerPath !== undefined ? { timerPath } : {}), state }
}

/** 运行 CLI；返回进程退出码（0 成功，2 参数错误，1 运行时错误） */
export async function runCli(argv: readonly string[], io: Partial<CliIo> = {}): Promise<number> {
  const out = io.out ?? ((line: string) => process.stdout.write(`${line}\n`))
  const err = io.err ?? ((line: string) => process.stderr.write(`${line}\n`))

  const first = argv[0]
  if (first === undefined) {
    startServer({ argv: [] })
    return 0
  }
  if (first === "--help" || first === "-h") {
    out(CLI_USAGE)
    return 0
  }
  if (first === "--version" || first === "-v") {
    out(CLI_VERSION)
    return 0
  }
  if (first === "mcp") {
    // 透传其余参数（--project / --global / --help / ...）给 MCP server
    startServer({ argv: argv.slice(1) })
    return 0
  }
  if (
    first === "--project" ||
    first === "--global" ||
    first.startsWith("--project=") ||
    first.startsWith("--global=")
  ) {
    // 直接启动 MCP server 而不写 `mcp`：全部参数透传
    startServer({ argv: argv.slice() })
    return 0
  }
  if (first === "review") {
    return runReviewCommand(argv.slice(1), out, err)
  }
  if (first === "schedule") {
    return runScheduleCommand(argv.slice(1), out, err)
  }
  if (first === "install") {
    const parsed = parseInstallArgs(argv.slice(1), false)
    if (!parsed.ok) {
      err(`error: ${parsed.message}`)
      err(CLI_USAGE)
      return 2
    }
    if (parsed.help) {
      out(CLI_USAGE)
      return 0
    }
    if (parsed.purgeData) out("Note: --purge-data only takes effect together with uninstall; nothing purged.")
    try {
      installOpenCode({
        ...(parsed.configDir !== undefined ? { configDir: parsed.configDir } : {}),
        log: out,
      })
      return 0
    } catch (error) {
      err(`error: ${errorMessage(error)}`)
      return 1
    }
  }
  if (first === "uninstall") {
    const parsed = parseInstallArgs(argv.slice(1), true)
    if (!parsed.ok) {
      err(`error: ${parsed.message}`)
      err(CLI_USAGE)
      return 2
    }
    if (parsed.help) {
      out(CLI_USAGE)
      return 0
    }
    try {
      uninstallOpenCode({
        ...(parsed.configDir !== undefined ? { configDir: parsed.configDir } : {}),
        purgeData: parsed.purgeData,
        log: out,
      })
      return 0
    } catch (error) {
      err(`error: ${errorMessage(error)}`)
      return 1
    }
  }

  err(`error: unknown command: ${first}`)
  err(CLI_USAGE)
  return 2
}

async function runReviewCommand(args: readonly string[], out: Logger, err: Logger): Promise<number> {
  let globalDir: string | undefined
  let dryRun = false
  let ifDue = false
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (arg === undefined) continue
    if (arg === "--help" || arg === "-h") {
      out(CLI_USAGE)
      return 0
    }
    if (arg === "--dry-run") {
      dryRun = true
      continue
    }
    if (arg === "--if-due") {
      ifDue = true
      continue
    }
    if (arg === "--global") {
      const value = args[i + 1]
      if (value === undefined || value.trim() === "" || value.startsWith("--")) {
        err("error: --global requires a directory")
        return 2
      }
      globalDir = value
      i++
      continue
    }
    if (arg.startsWith("--global=")) {
      const value = arg.slice("--global=".length)
      if (value.trim() === "") {
        err("error: --global requires a directory")
        return 2
      }
      globalDir = value
      continue
    }
    err(`error: unknown option for review: ${arg}`)
    return 2
  }

  const globalRoot = resolveCliGlobalRoot(globalDir)
  if (ifDue) {
    const today = localDate(new Date())
    const state = await readReviewStateFile(reviewStatePath(globalRoot), today)
    // 没到期 → 跳过（timer 每天在指定时间醒来，只有 next_due 到期那天才真正执行）
    if (state && today < state.next_due) {
      out(
        `review not due yet: today ${today} < next_due ${state.next_due} (every ${state.interval_days} day(s)) — skipped`,
      )
      return 0
    }
  }

  try {
    const ops = createOps({ globalRoot })
    const result = await ops.handlers.review({ dry_run: dryRun })
    out(result.content)
    return result.content.startsWith("错误：") ? 1 : 0
  } catch (error) {
    err(`error: ${errorMessage(error)}`)
    return 1
  }
}

async function runScheduleCommand(args: readonly string[], out: Logger, err: Logger): Promise<number> {
  let time = DEFAULT_REVIEW_TIME
  let everyDays = DEFAULT_REVIEW_EVERY_DAYS
  let globalDir: string | undefined
  let remove = false
  let status = false
  let dryRun = false
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (arg === undefined) continue
    if (arg === "--help" || arg === "-h") {
      out(CLI_USAGE)
      return 0
    }
    if (arg === "--remove") {
      remove = true
      continue
    }
    if (arg === "--status") {
      status = true
      continue
    }
    if (arg === "--dry-run") {
      dryRun = true
      continue
    }
    const takeValue = (name: string): string | undefined | null => {
      const value = args[i + 1]
      if (value === undefined || value.trim() === "" || value.startsWith("--")) {
        err(`error: ${name} requires a value`)
        return null
      }
      i++
      return value
    }
    if (arg === "--time") {
      const value = takeValue("--time")
      if (value === null) return 2
      time = value as string
      continue
    }
    if (arg.startsWith("--time=")) {
      time = arg.slice("--time=".length)
      continue
    }
    if (arg === "--every") {
      const value = takeValue("--every")
      if (value === null) return 2
      everyDays = Number(value)
      continue
    }
    if (arg.startsWith("--every=")) {
      everyDays = Number(arg.slice("--every=".length))
      continue
    }
    if (arg === "--global") {
      const value = takeValue("--global")
      if (value === null) return 2
      globalDir = value as string
      continue
    }
    if (arg.startsWith("--global=")) {
      globalDir = arg.slice("--global=".length)
      continue
    }
    err(`error: unknown option for schedule: ${arg}`)
    return 2
  }

  const globalRoot = resolveCliGlobalRoot(globalDir)
  if (status) {
    const today = localDate(new Date())
    const state = await readReviewStateFile(reviewStatePath(globalRoot), today)
    if (state?.schedule?.enabled) {
      out(
        `schedule: enabled · ${state.schedule.time} every ${state.schedule.every_days} day(s) · next_due ${state.next_due} · last_run ${state.last_run ?? "never"}`,
      )
    } else {
      out(`schedule: not enabled · hook reminder ${state ? "active" : "no review-state yet"} · next_due ${state?.next_due ?? "-"}`)
    }
    try {
      const { systemctl } = resolveSystemdScope({})
      const run = defaultRunSystemctl
      const active = run(systemctl[0], [...systemctl.slice(1), "is-active", REVIEW_TIMER_NAME]).trim()
      out(`systemd timer: ${REVIEW_TIMER_NAME} → ${active}`)
    } catch (error) {
      out(`systemd timer: unavailable (${errorMessage(error)})`)
    }
    return 0
  }
  try {
    if (remove) {
      await removeReviewSchedule({ globalRoot, log: out })
      return 0
    }
    await installReviewSchedule({
      time,
      everyDays,
      globalRoot,
      log: out,
      ...(dryRun ? { dryRun: true } : {}),
    })
    return 0
  } catch (error) {
    err(`error: ${errorMessage(error)}`)
    return 1
  }
}

function errorMessage(error: unknown): string {
  return (error as { message?: string })?.message ?? String(error)
}

// 仅作为脚本入口运行时执行（被 import 时不产生副作用）
if (isDirectRun(import.meta.url)) {
  const code = await runCli(process.argv.slice(2))
  if (code !== 0) process.exitCode = code
}
