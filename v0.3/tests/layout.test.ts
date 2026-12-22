// 目录解析规则测试（core/layout.ts）：全部用注入的 home / env / exists，不碰真实目录。
import { test } from "node:test"
import assert from "node:assert/strict"
import { join } from "node:path"
import {
  DEFAULT_MEMORY_DIRNAME,
  resolveGlobalMemoryRoot,
  resolveLayout,
  resolveProjectMemoryLayout,
} from "../core/layout.ts"

const home = join("fake-home")
const legacyGlobal = join(home, ".config", "opencode", "memory")

test("resolveGlobalMemoryRoot: 显式 > AGENT_MEMORY_HOME > 旧环境变量 > 旧目录（存在时）> ~/.agent-memory", () => {
  const exists = (path: string) => path === legacyGlobal

  // 1) 显式 directory 最优先（支持 ~ 前缀），压过环境变量与旧目录
  assert.equal(
    resolveGlobalMemoryRoot({
      directory: "~/custom-mem",
      env: { AGENT_MEMORY_HOME: join(home, "env-mem") },
      home,
      exists,
    }),
    join(home, "custom-mem"),
  )

  // 2) AGENT_MEMORY_HOME
  assert.equal(
    resolveGlobalMemoryRoot({ env: { AGENT_MEMORY_HOME: join(home, "env-mem") }, home, exists }),
    join(home, "env-mem"),
  )

  // 3) v0.2 的旧环境变量 OPENCODE_GLOBAL_MEMORY_DIR（保留兼容）
  assert.equal(
    resolveGlobalMemoryRoot({ env: { OPENCODE_GLOBAL_MEMORY_DIR: join(home, "legacy-env") }, home, exists }),
    join(home, "legacy-env"),
  )
  // AGENT_MEMORY_HOME 优先于旧环境变量
  assert.equal(
    resolveGlobalMemoryRoot({
      env: { AGENT_MEMORY_HOME: join(home, "new-env"), OPENCODE_GLOBAL_MEMORY_DIR: join(home, "legacy-env") },
      home,
      exists,
    }),
    join(home, "new-env"),
  )

  // 4) 旧默认目录存在 → 沿用它（向后兼容，不丢老数据）
  assert.equal(resolveGlobalMemoryRoot({ env: {}, home, exists }), legacyGlobal)

  // 5) 旧目录不存在 → ~/.agent-memory
  assert.equal(resolveGlobalMemoryRoot({ env: {}, home, exists: () => false }), join(home, DEFAULT_MEMORY_DIRNAME))
  assert.equal(DEFAULT_MEMORY_DIRNAME, ".agent-memory")

  // XDG_CONFIG_HOME 下的旧目录（v0.2 的 configDirectory 会看 XDG）也算旧目录
  const xdgLegacy = join(home, "xdg", "opencode", "memory")
  assert.equal(
    resolveGlobalMemoryRoot({
      env: { XDG_CONFIG_HOME: join(home, "xdg") },
      home,
      exists: (path) => path === xdgLegacy,
    }),
    xdgLegacy,
  )
})

test("resolveProjectMemoryLayout: 显式项目目录 > AGENT_MEMORY_PROJECT_DIR；旧 .opencode/memory 存在时沿用", () => {
  const workspace = join("work", "demo")
  const legacy = join(workspace, ".opencode", "memory")

  // 旧位置 <项目>/.opencode/memory 存在 → 沿用（兼容 v0.2）
  assert.deepEqual(
    resolveProjectMemoryLayout({ projectDirectory: workspace, env: {}, home, exists: (p) => p === legacy }),
    { projectRoot: legacy, currentProject: "demo" },
  )

  // 旧位置不存在 → <项目>/.agent-memory
  assert.deepEqual(
    resolveProjectMemoryLayout({ projectDirectory: workspace, env: {}, home, exists: () => false }),
    { projectRoot: join(workspace, ".agent-memory"), currentProject: "demo" },
  )

  // 没显式给项目目录 → 环境变量 AGENT_MEMORY_PROJECT_DIR
  assert.deepEqual(
    resolveProjectMemoryLayout({ env: { AGENT_MEMORY_PROJECT_DIR: workspace }, home, exists: () => false }),
    { projectRoot: join(workspace, ".agent-memory"), currentProject: "demo" },
  )

  // 显式项目目录优先于环境变量
  const other = join("work", "other")
  assert.deepEqual(
    resolveProjectMemoryLayout({
      projectDirectory: workspace,
      env: { AGENT_MEMORY_PROJECT_DIR: other },
      home,
      exists: () => false,
    }),
    { projectRoot: join(workspace, ".agent-memory"), currentProject: "demo" },
  )

  // 两者都没有 → 不猜 cwd，不产生项目层
  assert.deepEqual(resolveProjectMemoryLayout({ env: {}, home, exists: () => false }), {})
})

test("resolveLayout: 组合全局层 + 项目层；没有项目目录时只有 globalRoot", () => {
  const workspace = join("work", "demo")
  const globalRoot = join(home, ".agent-memory")

  const withProject = resolveLayout({
    directory: "~/custom-global",
    projectDirectory: workspace,
    env: {},
    home,
    exists: () => false,
  })
  assert.deepEqual(withProject, {
    globalRoot: join(home, "custom-global"),
    projectRoot: join(workspace, ".agent-memory"),
    currentProject: "demo",
  })

  const globalOnly = resolveLayout({ env: {}, home, exists: () => false })
  assert.deepEqual(globalOnly, { globalRoot })
  assert.ok(!("projectRoot" in globalOnly))

  // 环境变量驱动（MCP 适配器的路径来源）：AGENT_MEMORY_HOME / AGENT_MEMORY_PROJECT_DIR
  const fromEnv = resolveLayout({
    env: { AGENT_MEMORY_HOME: join(home, "env-global"), AGENT_MEMORY_PROJECT_DIR: workspace },
    home,
    exists: () => false,
  })
  assert.deepEqual(fromEnv, {
    globalRoot: join(home, "env-global"),
    projectRoot: join(workspace, ".agent-memory"),
    currentProject: "demo",
  })
})
