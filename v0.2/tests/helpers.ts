// 测试辅助：只使用 Node 内置模块（零第三方依赖）。
// 临时目录一律用 mkdtemp 建在系统临时目录下，测试结束由 cleanup 整目录删除；绝不触碰真实记忆目录。
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Store } from "../plugin/global-memory/storage.ts"
import type { Entry, Tier } from "../plugin/global-memory/types.ts"

export function makeEntry(overrides: Partial<Entry> & { id: string }): Entry {
  const base: Entry = {
    id: overrides.id,
    tier: "global",
    title: "test entry",
    tags: [],
    projects: [],
    created: "2026-01-01T00:00:00.000Z",
    updated: "2026-01-01T00:00:00.000Z",
    pinned: false,
    type: "fact",
    status: "active",
    covers: [],
    related: [],
    body: "",
  }
  return { ...base, ...overrides }
}

export async function makeTempDir(prefix = "gm-test-"): Promise<{ dir: string; cleanup: () => Promise<void> }> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  return {
    dir,
    cleanup: async () => {
      await rm(dir, { recursive: true, force: true })
    },
  }
}

/** 建一个临时 Store；root 为临时目录下的子目录（避免与真实目录重合）。 */
export async function makeTempStore(
  tier: Tier = "global",
): Promise<{ store: Store; dir: string; root: string; cleanup: () => Promise<void> }> {
  const { dir, cleanup } = await makeTempDir()
  const root = join(dir, tier)
  return { store: new Store(tier, root), dir, root, cleanup }
}
