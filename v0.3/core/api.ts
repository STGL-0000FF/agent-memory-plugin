/**
 * 宿主无关的记忆 API。
 *
 *   const memory = createMemory({ globalRoot, projectRoot, currentProject })
 *   await memory.save({ scope: "global", title, content })   // → 字符串 content
 *   await memory.search({ query: "…", limit: 5 })
 *   …
 *
 * 9 个方法对应 9 个工具（save / search / list / map / read / delete / move / audit / review），
 * 返回值就是 v0.2 工具返回的 content 字符串（「错误：…」也原样返回，不抛异常）。
 * 需要更多运行时信息（stores / rootsLine / readContextRowsFromIndex / handlers）的宿主用 createOps。
 */

import type { IdInput, ListInput, MoveInput, SaveInput, SearchInput, TierFilter } from "./types.ts"
import { createOps } from "./ops.ts"
import type { MemoryOps, OpsOptions, ToolHandler } from "./ops.ts"
import type { MemoryLayout } from "./layout.ts"

export type { MemoryLayout, ResolveLayoutInput } from "./layout.ts"
export type { MemoryOps, OpsOptions, ToolHandler, ToolResult, ContextRow } from "./ops.ts"
export { createOps } from "./ops.ts"
export { TOOL_DEFINITIONS, TOOL_NAMES, MEMORY_NAMESPACE, MEMORY_NAMESPACE_DESCRIPTION, namespaceDescription } from "./tools.ts"
export type { ToolDefinition, ToolName } from "./tools.ts"
export {
  createEmbedder,
  resolveEmbeddingConfig,
  cosineSimilarity,
  normalizeVector,
  EMBEDDINGS_FILE,
} from "./embeddings.ts"
export type { Embedder, EmbeddingConfig, EmbeddingOptions } from "./embeddings.ts"

export type MapInput = { scope?: TierFilter }
export type AuditInput = { stale_days?: number }
export type ReviewInput = { dry_run?: boolean }

export type MemoryApi = {
  save(input: SaveInput): Promise<string>
  search(input: SearchInput): Promise<string>
  list(input?: ListInput): Promise<string>
  map(input?: MapInput): Promise<string>
  read(input: IdInput): Promise<string>
  delete(input: IdInput): Promise<string>
  move(input: MoveInput): Promise<string>
  audit(input?: AuditInput): Promise<string>
  review(input?: ReviewInput): Promise<string>
}

/** 把 handler（返回 { content }，与 v0.2 execute 一致）包成「返回字符串」的 API */
function wrap(handler: ToolHandler): (input?: unknown) => Promise<string> {
  return async (input?: unknown) => (await handler(input ?? {})).content
}

export function apiFromOps(ops: MemoryOps): MemoryApi {
  return {
    save: (input) => wrap(ops.handlers.save)(input),
    search: (input) => wrap(ops.handlers.search)(input),
    list: (input) => wrap(ops.handlers.list)(input),
    map: (input) => wrap(ops.handlers.map)(input),
    read: (input) => wrap(ops.handlers.read)(input),
    delete: (input) => wrap(ops.handlers.delete)(input),
    move: (input) => wrap(ops.handlers.move)(input),
    audit: (input) => wrap(ops.handlers.audit)(input),
    review: (input) => wrap(ops.handlers.review)(input),
  }
}

/** 宿主无关入口：给一份已解析的目录布局，拿到 9 个记忆方法（每个都返回字符串 content）。 */
export function createMemory(layout: MemoryLayout, options: OpsOptions = {}): MemoryApi {
  return apiFromOps(createOps(layout, options))
}
