/**
 * 可选语义召回（OpenAI 兼容 embeddings 接口）—— 默认关闭，零依赖（用 Node 内置 fetch）。
 *
 * 不配置就完全不走网络，行为与纯词法版本一致。配置后 memory_search 变成「词法 + 语义」混合检索：
 *   1. 每条记忆的 title + body 用 embedding 模型算一个向量，缓存在 <memory 根>/embeddings.jsonl；
 *      首次检索时惰性批量回填（按内容 hash 判断是否要重算，换模型也自动重算）。
 *   2. 查询同样算向量，和记忆向量算余弦相似度；余弦 ≥ minScore 的进入语义候选。
 *   3. 词法排序与语义排序用 RRF 融合（词法权重较小），取 top-k。
 *
 * 配置（option 优先于环境变量；url 与 model 必须都有，否则视为未启用）：
 *   option.embedding = { url, model, apiKey? }            OpenCode 插件 options
 *   AGENT_MEMORY_EMBEDDING_URL / AGENT_MEMORY_EMBEDDING_MODEL / AGENT_MEMORY_EMBEDDING_KEY
 *   key 缺省回退：OPENCODE_API_KEY → OPENAI_API_KEY（无 key 也可用，如本地 Ollama / vLLM）
 *
 * 隐私：启用后会把你配置的条目文本 / 查询词发给你指定的 embedding 接口。
 */

import { createHash } from "node:crypto"
import { mkdir, readFile, rename, writeFile } from "node:fs/promises"
import { join } from "node:path"

export const EMBEDDINGS_FILE = "embeddings.jsonl"
export const DEFAULT_EMBEDDING_BATCH = 64
export const DEFAULT_EMBEDDING_TIMEOUT_MS = 30000
export const DEFAULT_EMBEDDING_MIN_SCORE = 0.45
export const DEFAULT_EMBEDDING_RETRIES = 2

export type EmbeddingOptions = {
  url?: string
  model?: string
  apiKey?: string
  batchSize?: number
  timeoutMs?: number
  minScore?: number
}

export type EmbeddingConfig = {
  url: string
  model: string
  apiKey?: string
  batchSize: number
  timeoutMs: number
  minScore: number
}

export type Embedder = {
  model: string
  /** 语义候选的余弦下限（低于它不返回）；缺省用 DEFAULT_EMBEDDING_MIN_SCORE */
  minScore?: number
  embed(texts: string[]): Promise<Float32Array[]>
}

export type CachedVector = { model: string; hash: string; vec: Float32Array }

function nonEmpty(value: string | undefined | null): string | undefined {
  if (value == null) return undefined
  const trimmed = value.trim()
  return trimmed ? trimmed : undefined
}

function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.max(min, Math.min(max, Math.round(n)))
}

/** 解析语义召回配置：options 优先，其次环境变量；url 与 model 都缺 → undefined（关闭）。 */
export function resolveEmbeddingConfig(
  env: Record<string, string | undefined> = {},
  options?: EmbeddingOptions,
): EmbeddingConfig | undefined {
  const url = nonEmpty(options?.url) ?? nonEmpty(env.AGENT_MEMORY_EMBEDDING_URL)
  const model = nonEmpty(options?.model) ?? nonEmpty(env.AGENT_MEMORY_EMBEDDING_MODEL)
  if (!url || !model) return undefined
  const apiKey =
    nonEmpty(options?.apiKey) ??
    nonEmpty(env.AGENT_MEMORY_EMBEDDING_KEY) ??
    nonEmpty(env.OPENCODE_API_KEY) ??
    nonEmpty(env.OPENAI_API_KEY)
  const batchSize = clampInt(options?.batchSize, DEFAULT_EMBEDDING_BATCH, 1, 256)
  const timeoutMs = clampInt(options?.timeoutMs, DEFAULT_EMBEDDING_TIMEOUT_MS, 1000, 300000)
  const minScore =
    typeof options?.minScore === "number" && Number.isFinite(options.minScore)
      ? options.minScore
      : DEFAULT_EMBEDDING_MIN_SCORE
  return { url, model, ...(apiKey ? { apiKey } : {}), batchSize, timeoutMs, minScore }
}

/** 用配置造一个 Embedder：自动分批调 /embeddings，失败重试（默认 2 次）。 */
export function createEmbedder(config: EmbeddingConfig): Embedder {
  return {
    model: config.model,
    minScore: config.minScore,
    async embed(texts: string[]): Promise<Float32Array[]> {
      if (texts.length === 0) return []
      const out: Float32Array[] = []
      for (let i = 0; i < texts.length; i += config.batchSize) {
        out.push(...(await requestEmbeddings(config, texts.slice(i, i + config.batchSize))))
      }
      return out
    },
  }
}

async function requestEmbeddings(config: EmbeddingConfig, input: string[]): Promise<Float32Array[]> {
  const body = JSON.stringify({ model: config.model, input })
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    "User-Agent": "agent-memory-plugin/0.3",
  }
  if (config.apiKey) headers.Authorization = `Bearer ${config.apiKey}`
  let lastError: unknown
  for (let attempt = 0; attempt <= DEFAULT_EMBEDDING_RETRIES; attempt++) {
    try {
      const res = await fetch(config.url, {
        method: "POST",
        headers,
        body,
        signal: AbortSignal.timeout(config.timeoutMs),
      })
      if (!res.ok) {
        const text = await res.text().catch(() => "")
        throw new Error(`HTTP ${res.status}${text ? `：${text.slice(0, 200)}` : ""}`)
      }
      const json = (await res.json()) as { data?: Array<{ embedding?: unknown; index?: number }> }
      const data = Array.isArray(json?.data) ? json.data.slice() : []
      if (data.length !== input.length) {
        throw new Error(`embeddings 返回条数不符：期望 ${input.length}，实际 ${data.length}`)
      }
      if (data.every((item) => typeof item?.index === "number")) {
        data.sort((a, b) => (a.index as number) - (b.index as number))
      }
      return data.map((item) => {
        if (!Array.isArray(item?.embedding)) throw new Error("embeddings 响应缺少 embedding 数组")
        return Float32Array.from(item.embedding as number[])
      })
    } catch (error) {
      lastError = error
      if (attempt < DEFAULT_EMBEDDING_RETRIES) {
        await new Promise((resolve) => setTimeout(resolve, 800 * (attempt + 1)))
      }
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError))
}

// ------------------------------------------------------------------ 向量数学 / 缓存

export function normalizeVector(vec: Float32Array): Float32Array {
  let sum = 0
  for (let i = 0; i < vec.length; i++) sum += vec[i] * vec[i]
  const norm = Math.sqrt(sum)
  if (!norm) return vec.slice()
  const out = new Float32Array(vec.length)
  for (let i = 0; i < vec.length; i++) out[i] = vec[i] / norm
  return out
}

export function cosineSimilarity(a: Float32Array, b: Float32Array): number {
  if (a.length !== b.length || a.length === 0) return 0
  let dot = 0
  let na = 0
  let nb = 0
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i]
    na += a[i] * a[i]
    nb += b[i] * b[i]
  }
  if (!na || !nb) return 0
  return dot / Math.sqrt(na * nb)
}

/** 向量缓存失效判断用：条目文本（title + body）的短 hash。 */
export function contentHash(text: string): string {
  return createHash("sha1").update(text).digest("hex").slice(0, 16)
}

/** 一条记忆参与语义向量的文本（title 在前）。 */
export function embeddingText(entry: { title: string; body: string }): string {
  return `${entry.title}\n${entry.body}`.trim()
}

export function encodeVector(vec: Float32Array): string {
  const buf = Buffer.alloc(vec.length * 4)
  for (let i = 0; i < vec.length; i++) buf.writeFloatLE(vec[i], i * 4)
  return buf.toString("base64")
}

export function decodeVector(b64: string): Float32Array {
  const buf = Buffer.from(b64, "base64")
  const len = Math.floor(buf.length / 4)
  const out = new Float32Array(len)
  for (let i = 0; i < len; i++) out[i] = buf.readFloatLE(i * 4)
  return out
}

/** 读 <memory 根>/embeddings.jsonl（缺失/坏行都忽略，返回空表）。 */
export async function readVectorCache(rootDirectory: string): Promise<Map<string, CachedVector>> {
  const out = new Map<string, CachedVector>()
  try {
    const raw = await readFile(join(rootDirectory, EMBEDDINGS_FILE), "utf8")
    for (const line of raw.split("\n")) {
      const trimmed = line.trim()
      if (!trimmed) continue
      try {
        const item = JSON.parse(trimmed) as { id?: unknown; model?: unknown; hash?: unknown; vec?: unknown }
        if (
          typeof item.id !== "string" ||
          typeof item.model !== "string" ||
          typeof item.hash !== "string" ||
          typeof item.vec !== "string"
        ) {
          continue
        }
        const vec = decodeVector(item.vec)
        if (vec.length === 0) continue
        out.set(item.id, { model: item.model, hash: item.hash, vec })
      } catch {
        // 坏行忽略
      }
    }
  } catch {
    // 文件不存在（还没启用过语义召回）→ 空表
  }
  return out
}

/** 原子写回 embeddings.jsonl（临时文件 + rename）。 */
export async function writeVectorCache(rootDirectory: string, cache: Map<string, CachedVector>): Promise<void> {
  await mkdir(rootDirectory, { recursive: true })
  const lines = [...cache.entries()]
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .map(([id, record]) =>
      JSON.stringify({ id, model: record.model, hash: record.hash, vec: encodeVector(record.vec) }),
    )
  const target = join(rootDirectory, EMBEDDINGS_FILE)
  const tmp = `${target}.tmp-${process.pid}-${Date.now()}`
  await writeFile(tmp, lines.join("\n") + (lines.length > 0 ? "\n" : ""), "utf8")
  await rename(tmp, target)
}
