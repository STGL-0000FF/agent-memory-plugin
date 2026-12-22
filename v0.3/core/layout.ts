/**
 * 记忆目录解析（宿主无关）——多个宿主（OpenCode / MCP / …）默认读写同一份记忆。
 *
 * 全局层（所有项目共享）按优先级：
 *   1. 显式 directory（OpenCode 插件 options.directory；支持 ~ 前缀）
 *   2. 环境变量 AGENT_MEMORY_HOME
 *   3. 环境变量 OPENCODE_GLOBAL_MEMORY_DIR（v0.2 的旧环境变量，保留兼容）
 *   4. 旧默认目录 ~/.config/opencode/memory（XDG_CONFIG_HOME 优先；存在才用，别丢老数据）
 *   5. 新默认目录 ~/.agent-memory
 *
 * 项目层（只对本项目生效）按优先级：
 *   1. 显式 projectDirectory（OpenCode 由 ctx.location + project_root 选项算出）
 *   2. 环境变量 AGENT_MEMORY_PROJECT_DIR
 *   3. 没有项目目录 → 只有全局层（不猜 cwd；MCP 适配器显式传 process.cwd()）
 *   有项目目录时：<projectDirectory>/.opencode/memory 存在就用它（兼容 v0.2 的旧位置），
 *   否则用 <projectDirectory>/.agent-memory；项目名 = basename(projectDirectory)。
 */

import { existsSync } from "node:fs"
import { homedir } from "node:os"
import { basename, join } from "node:path"

/** 新默认目录名（全局层 / 项目层都用它） */
export const DEFAULT_MEMORY_DIRNAME = ".agent-memory"
/** v0.2 的项目记忆相对路径（存在时继续沿用） */
export const LEGACY_PROJECT_MEMORY_PARTS = [".opencode", "memory"] as const

/** 已解析好的目录布局：createMemory / createOps 的入参 */
export type MemoryLayout = {
  /** 全局层记忆根目录 */
  globalRoot: string
  /** 项目层记忆根目录；没有项目目录时省略（只有全局层） */
  projectRoot?: string
  /** 当前项目名（项目目录的基名）；保存时自动记入来源项目 */
  currentProject?: string
}

export type ResolveLayoutInput = {
  /** 显式全局记忆目录（OpenCode 插件 options.directory）；支持 ~ 前缀 */
  directory?: string
  /** 显式项目目录（工作区目录；OpenCode 由 ctx.location 算出）；支持 ~ 前缀 */
  projectDirectory?: string
  /** 环境变量来源；默认 process.env */
  env?: Record<string, string | undefined>
  /** 目录存在性检查；默认 existsSync（测试可注入） */
  exists?: (path: string) => boolean
  /** 用户主目录；默认 os.homedir()（测试可注入） */
  home?: string
}

function expandHome(input: string, home: string): string {
  if (input === "~") return home
  if (input.startsWith("~/") || input.startsWith("~\\")) return join(home, input.slice(2))
  return input
}

function nonEmpty(value: string | undefined): string | undefined {
  if (value == null) return undefined
  const trimmed = value.trim()
  return trimmed ? trimmed : undefined
}

/** v0.2 的配置目录：XDG_CONFIG_HOME/opencode，否则 ~/.config/opencode */
function legacyConfigDirectory(env: Record<string, string | undefined>, home: string): string {
  const xdg = nonEmpty(env.XDG_CONFIG_HOME)
  if (xdg) return join(expandHome(xdg, home), "opencode")
  return join(home, ".config", "opencode")
}

export function resolveGlobalMemoryRoot(input: ResolveLayoutInput = {}): string {
  const env = input.env ?? process.env
  const home = input.home ?? homedir()
  const exists = input.exists ?? existsSync

  const explicit = nonEmpty(input.directory)
  if (explicit) return expandHome(explicit, home)

  const fromEnv = nonEmpty(env.AGENT_MEMORY_HOME)
  if (fromEnv) return expandHome(fromEnv, home)

  // v0.2 的旧环境变量：设了就用，保持老配置继续生效
  const legacyEnv = nonEmpty(env.OPENCODE_GLOBAL_MEMORY_DIR)
  if (legacyEnv) return expandHome(legacyEnv, home)

  // 旧默认目录（存在才用；别丢老数据）。XDG 路径与 ~/.config 路径都查一遍，去重。
  const legacyCandidates = [join(legacyConfigDirectory(env, home), "memory")]
  const homeLegacy = join(home, ".config", "opencode", "memory")
  if (!legacyCandidates.includes(homeLegacy)) legacyCandidates.push(homeLegacy)
  for (const candidate of legacyCandidates) {
    if (exists(candidate)) return candidate
  }

  return join(home, DEFAULT_MEMORY_DIRNAME)
}

export function resolveProjectMemoryLayout(input: ResolveLayoutInput = {}): {
  projectRoot?: string
  currentProject?: string
} {
  const env = input.env ?? process.env
  const home = input.home ?? homedir()
  const exists = input.exists ?? existsSync

  const raw = nonEmpty(input.projectDirectory) ?? nonEmpty(env.AGENT_MEMORY_PROJECT_DIR)
  if (!raw) return {}
  const workspace = expandHome(raw, home)

  const legacy = join(workspace, ...LEGACY_PROJECT_MEMORY_PARTS)
  const projectRoot = exists(legacy) ? legacy : join(workspace, DEFAULT_MEMORY_DIRNAME)
  return { projectRoot, currentProject: basename(workspace) || undefined }
}

/** 一次算出全局层 + 项目层的 MemoryLayout（规则见文件头注释）。 */
export function resolveLayout(input: ResolveLayoutInput = {}): MemoryLayout {
  const globalRoot = resolveGlobalMemoryRoot(input)
  const { projectRoot, currentProject } = resolveProjectMemoryLayout(input)
  return projectRoot ? { globalRoot, projectRoot, currentProject } : { globalRoot }
}
