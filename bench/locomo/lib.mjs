// Shared helpers for the LoCoMo benchmark (zero external dependencies).
//
// Data: snap-research/locomo `data/locomo10.json` (CC BY-NC 4.0; not committed to this repo).
// The benchmark uses the plugin's own compiled core (`dist/core/api.js`) as-is: one isolated
// memory store per conversation, one memory entry per dialogue turn.

import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { join } from "node:path"
import { createEmbedder, createMemory, resolveEmbeddingConfig } from "../../dist/core/api.js"

export { resolveEmbeddingConfig } from "../../dist/core/api.js"

export const CATEGORY_NAMES = {
  1: "multi-hop",
  2: "temporal",
  3: "open-domain",
  4: "single-hop",
  5: "adversarial",
}
/** Categories 1-4 = the 1,540 questions the community scores (category 5 adversarial is excluded). */
export const SCORED_CATEGORIES = [1, 2, 3, 4]

// ------------------------------------------------------------------ LoCoMo token F1 (official normalization + Porter stemmer)

const VOWELS = new Set(["a", "e", "i", "o", "u"])

function isConsonant(word, i) {
  const c = word[i]
  if (VOWELS.has(c)) return false
  if (c === "y") return i === 0 ? true : !isConsonant(word, i - 1)
  return true
}

function measure(stem) {
  // number of VC sequences (Porter's m)
  let m = 0
  let inVowel = false
  for (let i = 0; i < stem.length; i++) {
    if (!isConsonant(stem, i)) inVowel = true
    else if (inVowel) {
      m++
      inVowel = false
    }
  }
  return m
}

function hasVowel(stem) {
  for (let i = 0; i < stem.length; i++) if (!isConsonant(stem, i)) return true
  return false
}

function endsDouble(stem) {
  const n = stem.length
  if (n < 2) return false
  const last = stem[n - 1]
  // Porter: double consonant other than l / s / z ("mill", "miss", "buzz" are kept)
  return last === stem[n - 2] && isConsonant(stem, n - 1) && !"lsz".includes(last)
}

function endsCvc(stem) {
  const n = stem.length
  if (n < 3) return false
  return (
    isConsonant(stem, n - 3) &&
    !isConsonant(stem, n - 2) &&
    isConsonant(stem, n - 1) &&
    !"wxy".includes(stem[n - 1])
  )
}

const STEP2 = [
  ["ational", "ate"], ["tional", "tion"], ["enci", "ence"], ["anci", "ance"], ["izer", "ize"],
  ["bli", "ble"], ["alli", "al"], ["entli", "ent"], ["eli", "e"], ["ousli", "ous"],
  ["ization", "ize"], ["ation", "ate"], ["ator", "ate"], ["alism", "al"], ["iveness", "ive"],
  ["fulness", "ful"], ["ousness", "ous"], ["aliti", "al"], ["iviti", "ive"], ["biliti", "ble"],
  ["logi", "log"],
]

const STEP3 = [
  ["icate", "ic"], ["ative", ""], ["alize", "al"], ["iciti", "ic"], ["ical", "ic"], ["ful", ""], ["ness", ""],
]

const STEP4 = [
  "al", "ance", "ence", "er", "ic", "able", "ible", "ant", "ement", "ment", "ent",
  "ou", "ism", "ate", "iti", "ous", "ive", "ize",
]

/** Porter stemmer (Porter 1980) — the same stemmer the official LoCoMo F1 script uses. */
export function porterStem(input) {
  let w = String(input).toLowerCase()
  if (w.length <= 2) return w

  // Step 1a
  if (w.endsWith("sses")) w = w.slice(0, -2)
  else if (w.endsWith("ies")) w = w.slice(0, -2)
  else if (w.endsWith("ss")) {
    // unchanged
  } else if (w.endsWith("s")) {
    const stem = w.slice(0, -1)
    if (hasVowel(stem.slice(0, -1))) w = stem
  }

  // Step 1b
  let step1bApplied = false
  if (w.endsWith("eed")) {
    const stem = w.slice(0, -3)
    if (measure(stem) > 0) w = `${stem}ee`
  } else if (w.endsWith("ed")) {
    const stem = w.slice(0, -2)
    if (hasVowel(stem)) {
      w = stem
      step1bApplied = true
    }
  } else if (w.endsWith("ing")) {
    const stem = w.slice(0, -3)
    if (hasVowel(stem)) {
      w = stem
      step1bApplied = true
    }
  }
  if (step1bApplied) {
    if (w.endsWith("at") || w.endsWith("bl") || w.endsWith("iz")) w += "e"
    else if (endsDouble(w)) w = w.slice(0, -1)
    else if (measure(w) === 1 && endsCvc(w)) w += "e"
  }

  // Step 1c
  if (w.endsWith("y")) {
    const stem = w.slice(0, -1)
    if (hasVowel(stem)) w = `${stem}i`
  }

  // Step 2
  for (const [suffix, repl] of STEP2) {
    if (!w.endsWith(suffix)) continue
    const stem = w.slice(0, -suffix.length)
    if (measure(stem) > 0) w = stem + repl
    break
  }

  // Step 3
  for (const [suffix, repl] of STEP3) {
    if (!w.endsWith(suffix)) continue
    const stem = w.slice(0, -suffix.length)
    if (measure(stem) > 0) w = stem + repl
    break
  }

  // Step 4
  let step4Hit = false
  for (const suffix of STEP4) {
    if (!w.endsWith(suffix)) continue
    const stem = w.slice(0, -suffix.length)
    if (measure(stem) > 1) w = stem
    step4Hit = true
    break
  }
  if (!step4Hit && w.endsWith("ion")) {
    const stem = w.slice(0, -3)
    if ((stem.endsWith("s") || stem.endsWith("t")) && measure(stem) > 1) w = stem
  }

  // Step 5a
  if (w.endsWith("e")) {
    const stem = w.slice(0, -1)
    const m = measure(stem)
    if (m > 1 || (m === 1 && !endsCvc(stem))) w = stem
  }
  // Step 5b
  if (w.endsWith("ll") && measure(w) > 1) w = w.slice(0, -1)

  return w
}

const PUNCT = /[!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~]/g

/** Official LoCoMo normalization: drop commas, articles (a/an/the/and), punctuation; lowercase. */
export function normalizeAnswer(value) {
  let s = String(value ?? "").replace(/,/g, "")
  s = s.replace(/\b(a|an|the|and)\b/g, " ")
  s = s.replace(PUNCT, "")
  s = s.toLowerCase()
  return s.split(/\s+/).filter(Boolean).join(" ")
}

function counter(tokens) {
  const m = new Map()
  for (const t of tokens) m.set(t, (m.get(t) ?? 0) + 1)
  return m
}

/** Token-level F1 (official `f1_score`): normalized tokens + Porter stems; multiset overlap. */
export function f1Score(prediction, groundTruth) {
  const p = normalizeAnswer(prediction).split(" ").filter(Boolean).map(porterStem)
  const g = normalizeAnswer(groundTruth).split(" ").filter(Boolean).map(porterStem)
  if (p.length === 0 || g.length === 0) return 0
  const pc = counter(p)
  const gc = counter(g)
  let numSame = 0
  for (const [tok, n] of pc) numSame += Math.min(n, gc.get(tok) ?? 0)
  if (numSame === 0) return 0
  const precision = numSame / p.length
  const recall = numSame / g.length
  return (2 * precision * recall) / (precision + recall)
}

/** Official `f1` for multi-hop answers: split on commas, avg of per-gold max F1. */
export function f1Multi(prediction, groundTruth) {
  const preds = String(prediction).split(",").map((s) => s.trim())
  const golds = String(groundTruth).split(",").map((s) => s.trim())
  let total = 0
  for (const gold of golds) {
    total += Math.max(...preds.map((p) => f1Score(p, gold)))
  }
  return total / golds.length
}

/** Official LoCoMo protocol: category 1 (multi-hop) uses comma-split max F1; others use token F1. */
export function locomoF1(prediction, groundTruth, category) {
  return category === 1 ? f1Multi(prediction, groundTruth) : f1Score(prediction, groundTruth)
}

// ------------------------------------------------------------------ ingest / search via the plugin core

/**
 * Ingest every dialogue turn of every conversation into an isolated memory store.
 * Each conversation gets its own temp memory root, so conversation i cannot leak into j.
 * Returns { ctx: Map<sample_id, { memory, idToTurn, diaToId }>, cleanup }.
 */
export async function ingestDataset(data) {
  const work = mkdtempSync(join(tmpdir(), "locomo-bench-"))
  const ctx = new Map()
  try {
    // Optional hybrid retrieval: set AGENT_MEMORY_EMBEDDING_URL + AGENT_MEMORY_EMBEDDING_MODEL
    // (e.g. OpenCode Go: https://opencode.ai/inference/openai/v1/embeddings + bge-m3). Unset = lexical only.
    const embeddingConfig = resolveEmbeddingConfig(process.env)
    const embedder = embeddingConfig ? createEmbedder(embeddingConfig) : undefined
    if (embeddingConfig) console.error(`[bench] semantic recall enabled · ${embeddingConfig.model}`)
    for (const sample of data) {
      const conv = sample.conversation ?? {}
      const sessions = Object.keys(conv)
        .filter((k) => /^session_\d+$/.test(k))
        .sort((a, b) => Number(a.slice(8)) - Number(b.slice(8)))
      const safeId = String(sample.sample_id).replace(/[^a-zA-Z0-9_-]/g, "_")
      const root = join(work, safeId)
      const memory = createMemory(
        {
          globalRoot: join(root, "global"),
          projectRoot: join(root, "project"),
          currentProject: String(sample.sample_id),
        },
        embedder ? { embedder } : {},
      )
      const idToTurn = new Map()
      const diaToId = new Map()
      for (const s of sessions) {
        const sessionNo = Number(s.slice(8))
        const dateTime = String(conv[`${s}_date_time`] ?? "")
        for (const turn of conv[s]) {
          const dia = turn.dia_id
          const text = String(turn.text ?? "").trim()
          if (!dia || !text) continue
          const reply = await memory.save({
            scope: "project",
            title: text,
            content: `${turn.speaker}: ${text}\n(Session ${sessionNo}, ${dateTime})`,
          })
          const m = /^已保存项目记忆 (\S+)/.exec(reply)
          if (!m) throw new Error(`memory_save failed for ${dia}: ${reply.slice(0, 160)}`)
          idToTurn.set(m[1], {
            dia,
            speaker: turn.speaker,
            text,
            session: sessionNo,
            dateTime,
          })
          diaToId.set(dia, m[1])
        }
      }
      ctx.set(sample.sample_id, { memory, idToTurn, diaToId })
    }
    return { ctx, work, cleanup: () => rmSync(work, { recursive: true, force: true }) }
  } catch (error) {
    rmSync(work, { recursive: true, force: true })
    throw error
  }
}

/** Pull the ids out of memory_search's title-level output (`- [项目] <id> — <title> · ...`). */
export function parseSearchIds(text) {
  const out = []
  for (const m of String(text).matchAll(/^- \[[^\]]+\] (\S+) — /gm)) out.push(m[1])
  return out
}

// ------------------------------------------------------------------ OpenCode Go API (OpenAI-compatible chat completions)

const GO_BASE_URL = "https://opencode.ai/inference/go/openai/v1"

/**
 * Find the OpenCode Go API key: env OPENCODE_API_KEY / OPENCODE_GO_API_KEY,
 * explicit --api-key-file, or the local OpenCode credential store (`opencode.db`, integration `opencode-go`).
 * Scripts never print the key.
 */
export async function resolveOpencodeGoKey({ apiKeyFile } = {}) {
  const fromEnv = process.env.OPENCODE_API_KEY || process.env.OPENCODE_GO_API_KEY
  if (fromEnv && fromEnv.trim()) return { key: fromEnv.trim(), via: "env" }
  if (apiKeyFile) {
    const key = readFileSync(apiKeyFile, "utf8").trim()
    if (!key) throw new Error(`empty API key file: ${apiKeyFile}`)
    return { key, via: "file" }
  }
  const home = homedir()
  const dbPath =
    process.env.OPENCODE_DB ||
    join(process.env.XDG_DATA_HOME || join(home, ".local", "share"), "opencode", "opencode.db")
  try {
    const { DatabaseSync } = await import("node:sqlite")
    const db = new DatabaseSync(dbPath, { readOnly: true })
    const row = db
      .prepare("select value from credential where integration_id = 'opencode-go' and active = 1 limit 1")
      .get()
    db.close()
    if (row?.value) {
      const parsed = JSON.parse(row.value)
      if (parsed?.key) return { key: parsed.key, via: "opencode.db" }
    }
  } catch {
    // fall through to the error below
  }
  throw new Error(
    "No OpenCode Go API key found. Set OPENCODE_API_KEY, pass --api-key-file <file>, " +
      "or sign in with `opencode auth login` (integration opencode-go in opencode.db).",
  )
}

export async function callOpencodeGo({ model, messages, apiKey, temperature = 0, timeoutMs = 120000, maxRetries = 3 }) {
  const body = { model, messages, temperature, stream: false }
  let lastError
  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      const res = await fetch(`${GO_BASE_URL}/chat/completions`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${apiKey}`,
          "Content-Type": "application/json",
          "User-Agent": "agent-memory-locomo-bench/0.3",
          "x-opencode-session": "agent-memory-locomo-bench",
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      })
      if (!res.ok) {
        const text = await res.text().catch(() => "")
        throw new Error(`HTTP ${res.status}: ${text.slice(0, 300)}`)
      }
      const json = await res.json()
      const msg = json.choices?.[0]?.message ?? {}
      return {
        content: String(msg.content ?? "").trim(),
        usage: json.usage ?? null,
        model: json.model ?? model,
      }
    } catch (error) {
      lastError = error
      if (attempt < maxRetries) await new Promise((r) => setTimeout(r, 1500 * attempt))
    }
  }
  throw lastError
}

// ------------------------------------------------------------------ prompts

/** Compact answer prompt. Retrieval memories are formatted by the caller. */
export function buildAnswerMessages(question, memoriesText) {
  return [
    {
      role: "system",
      content:
        "You answer questions about a long conversation between two people, using only the retrieved memories supplied. " +
        "Be concise and specific.",
    },
    {
      role: "user",
      content:
        `Memories retrieved from the conversation (each line starts with the session date and speaker):\n` +
        `${memoriesText || "(none)"}\n\n` +
        `Question: ${question}\n` +
        `Answer with a short phrase only (no explanation, no "Answer:" prefix). ` +
        `Use the dates in the memories for time questions. If the memories do not contain the answer, reply "Not mentioned".`,
    },
  ]
}

/** Judge prompt (binary CORRECT / WRONG; paraphrases, list partial credit and date tolerance allowed). */
export function buildJudgeMessages({ question, gold, generated }) {
  return [
    {
      role: "system",
      content: "You evaluate whether a generated answer matches a gold answer. Reply with one word only: CORRECT or WRONG.",
    },
    {
      role: "user",
      content:
        `You will be given a question, a gold answer, and a generated answer.\n` +
        `Mark CORRECT if the generated answer states the same fact as the gold answer — paraphrases and extra detail are fine.\n` +
        `If the gold answer is a list, at least one correct item from it counts as CORRECT.\n` +
        `Dates within 14 days of each other count as CORRECT.\n` +
        `Mark WRONG if the generated answer contradicts the gold answer, is off-topic, or says it does not know / not mentioned.\n\n` +
        `Question: ${question}\n` +
        `Gold answer: ${gold}\n` +
        `Generated answer: ${generated}\n\n` +
        `Reply with ONE word: CORRECT or WRONG.`,
    },
  ]
}

/** Extract the last standalone CORRECT / WRONG verdict from the judge's reply. */
export function parseJudgeVerdict(text) {
  const matches = String(text).match(/\b(CORRECT|WRONG)\b/g)
  if (!matches || matches.length === 0) return null
  return matches[matches.length - 1]
}

/** Deterministic PRNG (mulberry32) so samples are reproducible across machines. */
export function mulberry32(seed) {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/** Stratified sample of n questions (evenly across scored categories 1-4), deterministic in (data, seed). */
export function sampleQuestions(data, n, seed = 20261224) {
  const rng = mulberry32(seed)
  const byCat = new Map(SCORED_CATEGORIES.map((c) => [c, []]))
  for (const sample of data) {
    for (const qa of sample.qa ?? []) {
      const cat = qa.category
      if (!byCat.has(cat)) continue
      byCat.get(cat).push({ sample_id: sample.sample_id, qa })
    }
  }
  const cats = SCORED_CATEGORIES
  const base = Math.floor(n / cats.length)
  let extra = n % cats.length
  const picked = []
  for (const cat of cats) {
    const pool = byCat.get(cat)
    // stable sort before shuffling so the result does not depend on object/array ordering subtleties
    pool.sort((a, b) => {
      const ka = `${a.sample_id}\u0000${a.qa.question}`
      const kb = `${b.sample_id}\u0000${b.qa.question}`
      return ka < kb ? -1 : ka > kb ? 1 : 0
    })
    // Fisher-Yates with seeded RNG over a copy
    const arr = pool.slice()
    for (let i = arr.length - 1; i > 0; i--) {
      const j = Math.floor(rng() * (i + 1))
      ;[arr[i], arr[j]] = [arr[j], arr[i]]
    }
    const take = base + (extra > 0 ? 1 : 0)
    if (extra > 0) extra--
    picked.push(...arr.slice(0, Math.min(take, arr.length)).map((item) => ({ ...item, category: cat })))
  }
  return picked
}

/** Mean helper. */
export function mean(arr) {
  if (arr.length === 0) return 0
  return arr.reduce((a, b) => a + b, 0) / arr.length
}
