// 可选语义召回（core/embeddings.ts + ops.ts 混合检索）测试：
// 假 embedder 注入（不走网络），另用本地 HTTP stub 测 createEmbedder 的请求 / 分批 / 排序。
import { test } from "node:test"
import assert from "node:assert/strict"
import { existsSync } from "node:fs"
import { readFile } from "node:fs/promises"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { join } from "node:path"
import { createMemory } from "../core/api.ts"
import {
  DEFAULT_EMBEDDING_MIN_SCORE,
  EMBEDDINGS_FILE,
  cosineSimilarity,
  createEmbedder,
  decodeVector,
  encodeVector,
  normalizeVector,
  resolveEmbeddingConfig,
} from "../core/embeddings.ts"
import type { Embedder } from "../core/embeddings.ts"
import { makeTempDir } from "./helpers.ts"

// 假“语义空间”：每个概念一维，同义词组落在同一维（dog ≈ puppy ≈ canine）。
const CONCEPTS: Array<[number, string[]]> = [
  [0, ["dog", "puppy", "hound", "canine"]],
  [1, ["cat", "kitten", "feline"]],
  [2, ["car", "automobile", "vehicle", "sedan"]],
  [3, ["coffee", "espresso", "latte"]],
]

function makeFakeEmbedder(options: { fail?: boolean; minScore?: number } = {}) {
  const calls: string[][] = []
  const embedder: Embedder = {
    model: "fake-embed-v1",
    ...(options.minScore !== undefined ? { minScore: options.minScore } : {}),
    async embed(texts: string[]) {
      calls.push([...texts])
      if (options.fail) throw new Error("embedding service down")
      return texts.map((text) => {
        const lower = text.toLowerCase()
        const vec = new Float32Array(CONCEPTS.length + 1)
        for (const [dim, words] of CONCEPTS) {
          if (words.some((word) => new RegExp(`\\b${word}\\b`).test(lower))) vec[dim] += 1
        }
        vec[CONCEPTS.length] = 0.05
        return vec
      })
    },
  }
  return { embedder, calls }
}

async function setup(prefix: string) {
  const { dir, cleanup } = await makeTempDir(prefix)
  const layout = { globalRoot: join(dir, "global"), projectRoot: join(dir, "project"), currentProject: "demo" }
  return { dir, layout, cleanup }
}

test("resolveEmbeddingConfig: 缺 url/model 不启用；option 优先于 env；key 回退链", () => {
  assert.equal(resolveEmbeddingConfig({}), undefined)
  assert.equal(resolveEmbeddingConfig({ AGENT_MEMORY_EMBEDDING_URL: "http://x/embeddings" }), undefined)
  assert.equal(resolveEmbeddingConfig({ AGENT_MEMORY_EMBEDDING_MODEL: "m" }), undefined)

  const fromEnv = resolveEmbeddingConfig({
    AGENT_MEMORY_EMBEDDING_URL: "http://x/embeddings",
    AGENT_MEMORY_EMBEDDING_MODEL: "bge-m3",
    OPENCODE_API_KEY: "k-oc",
  })
  assert.ok(fromEnv)
  assert.equal(fromEnv.url, "http://x/embeddings")
  assert.equal(fromEnv.model, "bge-m3")
  assert.equal(fromEnv.apiKey, "k-oc")
  assert.equal(fromEnv.minScore, DEFAULT_EMBEDDING_MIN_SCORE)

  assert.equal(
    resolveEmbeddingConfig({
      AGENT_MEMORY_EMBEDDING_URL: "u",
      AGENT_MEMORY_EMBEDDING_MODEL: "m",
      AGENT_MEMORY_EMBEDDING_KEY: "k-own",
      OPENCODE_API_KEY: "k-oc",
      OPENAI_API_KEY: "k-oa",
    })?.apiKey,
    "k-own",
  )
  assert.equal(
    resolveEmbeddingConfig({
      AGENT_MEMORY_EMBEDDING_URL: "u",
      AGENT_MEMORY_EMBEDDING_MODEL: "m",
      OPENAI_API_KEY: "k-oa",
    })?.apiKey,
    "k-oa",
  )
  assert.equal(
    resolveEmbeddingConfig({ AGENT_MEMORY_EMBEDDING_URL: "u", AGENT_MEMORY_EMBEDDING_MODEL: "m" })?.apiKey,
    undefined,
  )

  const fromOption = resolveEmbeddingConfig(
    {
      AGENT_MEMORY_EMBEDDING_URL: "http://env/embeddings",
      AGENT_MEMORY_EMBEDDING_MODEL: "env-model",
      AGENT_MEMORY_EMBEDDING_KEY: "env-key",
    },
    { url: "http://opt/embeddings", model: "opt-model", apiKey: "opt-key", minScore: 0.6 },
  )
  assert.equal(fromOption?.url, "http://opt/embeddings")
  assert.equal(fromOption?.model, "opt-model")
  assert.equal(fromOption?.apiKey, "opt-key")
  assert.equal(fromOption?.minScore, 0.6)
})

test("向量工具：normalize / cosineSimilarity / base64 往返", () => {
  const a = normalizeVector(Float32Array.from([3, 4]))
  assert.ok(Math.abs(a[0] - 0.6) < 1e-6 && Math.abs(a[1] - 0.8) < 1e-6)
  assert.ok(Math.abs(cosineSimilarity(Float32Array.from([1, 0]), Float32Array.from([1, 0])) - 1) < 1e-9)
  assert.equal(cosineSimilarity(Float32Array.from([1, 0]), Float32Array.from([0, 1])), 0)
  assert.equal(cosineSimilarity(Float32Array.from([1]), Float32Array.from([1, 2])), 0)

  const vec = Float32Array.from([0.5, -0.25, 1.75, 0])
  const round = decodeVector(encodeVector(vec))
  assert.equal(round.length, 4)
  for (let i = 0; i < vec.length; i++) assert.ok(Math.abs(round[i] - vec[i]) < 1e-6)
})

test("语义召回：没有词法重合也能召回同义词；写 embeddings.jsonl 缓存；第二次搜索不重复回填", async () => {
  const { layout, cleanup } = await setup("gm-emb-")
  try {
    const lexical = createMemory(layout)
    const saved = await lexical.save({
      scope: "project",
      title: "My puppy loves the park",
      content: "The puppy runs every morning.",
    })
    const id = /^已保存项目记忆 (\S+)/.exec(saved)?.[1]
    assert.ok(id)

    // 没配置 embedder：纯词法，搜 "canine" 找不到，也不写 embeddings.jsonl
    const miss = await lexical.search({ query: "canine", scope: "project" })
    assert.match(miss, /没有找到/)
    assert.equal(existsSync(join(layout.projectRoot, EMBEDDINGS_FILE)), false)

    // 配置假 embedder：同义词 canine ≈ puppy → 召回
    const { embedder, calls } = makeFakeEmbedder()
    const memory = createMemory(layout, { embedder })
    const hit = await memory.search({ query: "canine", scope: "project" })
    assert.match(hit, /词法\+语义混合/)
    assert.ok(hit.includes(id))
    assert.ok(hit.includes("My puppy loves the park"))

    // 缓存文件：一行记录，model/hash/vec 齐全
    const cacheFile = join(layout.projectRoot, EMBEDDINGS_FILE)
    assert.equal(existsSync(cacheFile), true)
    const lines = (await readFile(cacheFile, "utf8")).trim().split("\n")
    assert.equal(lines.length, 1)
    const record = JSON.parse(lines[0]) as { id: string; model: string; hash: string; vec: string }
    assert.equal(record.id, id)
    assert.equal(record.model, "fake-embed-v1")
    assert.equal(typeof record.hash, "string")
    assert.equal(record.vec.length > 0, true)

    // 第一次搜索：回填条目向量（1 条）+ 查询向量；第二次：只算查询向量
    assert.equal(calls.length, 2)
    assert.deepEqual(calls[0], ["My puppy loves the park\nThe puppy runs every morning."])
    assert.deepEqual(calls[1], ["canine"])
    await memory.search({ query: "canine", scope: "project" })
    assert.equal(calls.length, 3)
    assert.deepEqual(calls[2], ["canine"])
  } finally {
    await cleanup()
  }
})

test("语义缓存：条目内容更新后 hash 变化 → 只重算该条向量", async () => {
  const { layout, cleanup } = await setup("gm-emb-upd-")
  try {
    const { embedder, calls } = makeFakeEmbedder()
    const memory = createMemory(layout, { embedder })
    const saved = await memory.save({
      scope: "project",
      title: "My puppy loves the park",
      content: "The puppy runs every morning.",
    })
    const id = /^已保存项目记忆 (\S+)/.exec(saved)?.[1]
    assert.ok(id)
    await memory.search({ query: "canine", scope: "project" })
    assert.equal(calls.length, 2)

    const updated = await memory.save({
      id,
      scope: "project",
      title: "My puppy loves the park",
      content: "The puppy runs every morning and swims at noon.",
    })
    assert.match(updated, /^已更新项目记忆 /)

    await memory.search({ query: "canine", scope: "project" })
    assert.equal(calls.length, 4)
    assert.equal(calls[2].length, 1)
    assert.match(calls[2][0], /swims at noon/)
    assert.deepEqual(calls[3], ["canine"])
  } finally {
    await cleanup()
  }
})

test("语义召回失败（embedder 抛错）→ 回退纯词法，不抛异常", async () => {
  const { layout, cleanup } = await setup("gm-emb-fail-")
  try {
    const lexical = createMemory(layout)
    await lexical.save({ scope: "project", title: "The dog barks loudly", content: "A dog barks." })
    const { embedder } = makeFakeEmbedder({ fail: true })
    const memory = createMemory(layout, { embedder })

    const out = await memory.search({ query: "dog", scope: "project" })
    assert.ok(out.includes("The dog barks loudly"))
    assert.equal(out.includes("词法+语义混合"), false)

    const none = await memory.search({ query: "canine", scope: "project" })
    assert.match(none, /没有找到/)
  } finally {
    await cleanup()
  }
})

test("混合检索：词法命中 + 语义命中的条目都在结果里（RRF 合并）", async () => {
  const { layout, cleanup } = await setup("gm-emb-hybrid-")
  try {
    const { embedder } = makeFakeEmbedder()
    const memory = createMemory(layout, { embedder })
    await memory.save({
      scope: "project",
      title: "Coffee brewing tips",
      content: "Use freshly ground beans for coffee.",
    })
    await memory.save({
      scope: "project",
      title: "My favourite espresso recipe",
      content: "Espresso needs fine grind and pressure.",
    })
    const out = await memory.search({ query: "coffee", scope: "project", limit: 5 })
    assert.match(out, /词法\+语义混合/)
    assert.ok(out.includes("Coffee brewing tips"))
    assert.ok(out.includes("My favourite espresso recipe"))
  } finally {
    await cleanup()
  }
})

test("createEmbedder：OpenAI 兼容 /embeddings（分批、Bearer key、按 index 排序）", async () => {
  const requests: Array<{ auth: string | undefined; body: { model: string; input: string[] } }> = []
  const server = createServer((req, res) => {
    let raw = ""
    req.on("data", (chunk) => (raw += chunk))
    req.on("end", () => {
      const body = JSON.parse(raw) as { model: string; input: string[] }
      requests.push({ auth: req.headers.authorization, body })
      // 故意倒序返回 → 客户端要按 index 排回来
      const data = body.input
        .map((_, index) => ({ index, embedding: [index + 1, 0, 0] }))
        .reverse()
      res.writeHead(200, { "Content-Type": "application/json" })
      res.end(JSON.stringify({ data }))
    })
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  const port = (server.address() as AddressInfo).port
  try {
    const embedder = createEmbedder({
      url: `http://127.0.0.1:${port}/embeddings`,
      model: "test-embed",
      apiKey: "secret-key",
      batchSize: 2,
      timeoutMs: 5000,
      minScore: 0.45,
    })
    const vectors = await embedder.embed(["a", "b", "c"])
    assert.equal(vectors.length, 3)
    assert.deepEqual(Array.from(vectors[0]), [1, 0, 0])
    assert.deepEqual(Array.from(vectors[1]), [2, 0, 0])
    assert.deepEqual(Array.from(vectors[2]), [1, 0, 0])
    assert.equal(requests.length, 2)
    assert.deepEqual(requests[0].body.input, ["a", "b"])
    assert.deepEqual(requests[1].body.input, ["c"])
    assert.equal(requests[0].body.model, "test-embed")
    assert.equal(requests[0].auth, "Bearer secret-key")
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
})
