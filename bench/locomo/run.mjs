#!/usr/bin/env node
// LoCoMo benchmark runner for agent-memory-plugin (v0.3).
//
//   node bench/locomo/run.mjs retrieval [--data <locomo10.json>] [--out <results.json>]
//   node bench/locomo/run.mjs qa        [--data <locomo10.json>] [--out <results.json>]
//                                       [--sample 100] [--top-k 10] [--seed 20261224]
//                                       [--model deepseek-v4.1-flash] [--judge-model deepseek-v4.1-flash]
//                                       [--concurrency 4] [--api-key-file <file>]
//
// retrieval (A): every dialogue turn becomes one memory; the 1,540 scored questions
//   (categories 1-4, adversarial excluded) are searched with memory_search; reports
//   Recall@10 / Recall@20 / MRR@20 by question category. Local only, zero API cost.
// qa (B): a seeded stratified sample of questions; top-k retrieved memories are passed to an
//   OpenCode Go model for a short answer; scored with the official LoCoMo token F1 and a
//   binary LLM judge (CORRECT/WRONG). Uses OPENCODE_API_KEY or the local OpenCode credential.
//
// Run from the repository root, after `npm run build` (uses dist/core/api.js).

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import {
  CATEGORY_NAMES,
  SCORED_CATEGORIES,
  buildAnswerMessages,
  buildJudgeMessages,
  callOpencodeGo,
  ingestDataset,
  locomoF1,
  mean,
  parseJudgeVerdict,
  parseSearchIds,
  resolveEmbeddingConfig,
  resolveOpencodeGoKey,
  sampleQuestions,
} from "./lib.mjs"

const HERE = dirname(fileURLToPath(import.meta.url))
const DEFAULT_DATA = join(HERE, "data", "locomo10.json")
const DEFAULT_RESULTS_DIR = join(HERE, "results")

function parseArgs(argv) {
  const args = { _: [] }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (!a.startsWith("--")) {
      args._.push(a)
      continue
    }
    const key = a.slice(2)
    const next = argv[i + 1]
    if (next === undefined || next.startsWith("--")) {
      args[key] = true
    } else {
      args[key] = next
      i++
    }
  }
  return args
}

function loadData(dataPath) {
  if (!existsSync(dataPath)) {
    throw new Error(
      `LoCoMo data not found at ${dataPath}\n` +
        "Download it (data is not committed; CC BY-NC 4.0):\n" +
        "  curl -L -o bench/locomo/data/locomo10.json https://raw.githubusercontent.com/snap-research/locomo/main/data/locomo10.json",
    )
  }
  const data = JSON.parse(readFileSync(dataPath, "utf8"))
  if (!Array.isArray(data)) throw new Error("unexpected locomo10.json shape (expected array)")
  return data
}

function round(n, digits = 4) {
  return Math.round(n * 10 ** digits) / 10 ** digits
}

function writeResult(outPath, value) {
  mkdirSync(dirname(outPath), { recursive: true })
  writeFileSync(outPath, `${JSON.stringify(value, null, 2)}\n`, "utf8")
}

// ------------------------------------------------------------------ A: retrieval

function retrievalLabel(embeddingConfig) {
  return embeddingConfig
    ? `hybrid: lexical + ${embeddingConfig.model} embeddings (RRF k=60, w_lex=0.3 / w_sem=1, minScore=${embeddingConfig.minScore})`
    : "lexical only"
}

async function runRetrieval(args) {
  const dataPath = resolve(typeof args.data === "string" ? args.data : DEFAULT_DATA)
  const outPath = resolve(typeof args.out === "string" ? args.out : join(DEFAULT_RESULTS_DIR, "retrieval.json"))
  const data = loadData(dataPath)
  const embeddingConfig = resolveEmbeddingConfig(process.env)

  const t0 = Date.now()
  const { ctx, cleanup } = await ingestDataset(data)
  console.error(`[retrieval] ingested ${data.length} conversations in ${((Date.now() - t0) / 1000).toFixed(1)}s`)

  const perQuestion = []
  let totalQa = 0
  try {
    for (let si = 0; si < data.length; si++) {
      const sample = data[si]
      const c = ctx.get(sample.sample_id)
      for (const qa of sample.qa) {
        totalQa++
        if (!SCORED_CATEGORIES.includes(qa.category)) continue
        const evidence = Array.isArray(qa.evidence) ? qa.evidence : []
        const text = await c.memory.search({ query: qa.question, limit: 20, scope: "project" })
        const ids = parseSearchIds(text)
        const retrieved = ids.map((id) => c.idToTurn.get(id)?.dia ?? null)
        let firstRank = null
        for (let i = 0; i < retrieved.length; i++) {
          if (retrieved[i] && evidence.includes(retrieved[i])) {
            firstRank = i + 1
            break
          }
        }
        perQuestion.push({
          sample_id: sample.sample_id,
          category: qa.category,
          category_name: CATEGORY_NAMES[qa.category],
          question: qa.question,
          gold: String(qa.answer ?? ""),
          evidence,
          retrieved,
          hit10: firstRank !== null && firstRank <= 10,
          hit20: firstRank !== null,
          first_hit_rank: firstRank,
        })
      }
      console.error(`[retrieval] ${sample.sample_id} (${si + 1}/${data.length}) done`)
    }
  } finally {
    cleanup()
  }

  const withEvidence = perQuestion.filter((q) => q.evidence.length > 0)
  const agg = (rows) => ({
    n: rows.length,
    recall_at_10: round(mean(rows.map((r) => (r.hit10 ? 1 : 0)))),
    recall_at_20: round(mean(rows.map((r) => (r.hit20 ? 1 : 0)))),
    mrr_at_20: round(mean(rows.map((r) => (r.first_hit_rank ? 1 / r.first_hit_rank : 0)))),
  })
  const byCategory = SCORED_CATEGORIES.map((cat) => {
    const rows = withEvidence.filter((q) => q.category === cat)
    return {
      category: cat,
      name: CATEGORY_NAMES[cat],
      ...agg(rows),
      no_evidence_questions: perQuestion.filter((q) => q.category === cat && q.evidence.length === 0).length,
    }
  })

  const result = {
    meta: {
      benchmark: "LoCoMo (snap-research/locomo, locomo10.json)",
      task: "retrieval-only (no LLM): one memory per dialogue turn via memory_save; memory_search top-20",
      retrieval: retrievalLabel(embeddingConfig),
      embedding_model: embeddingConfig?.model ?? null,
      scored_categories: SCORED_CATEGORIES,
      excluded: "category 5 (adversarial) — excluded per the Mem0 / memory-benchmarks LoCoMo protocol",
      plugin_version: "0.3.3",
      generated_at: new Date().toISOString(),
      elapsed_s: round((Date.now() - t0) / 1000, 1),
    },
    counts: {
      qa_total: totalQa,
      scored: perQuestion.length,
      scored_with_evidence: withEvidence.length,
      scored_without_evidence: perQuestion.length - withEvidence.length,
    },
    overall: agg(withEvidence),
    by_category: byCategory,
    per_question: perQuestion,
  }
  writeResult(outPath, result)

  console.log("LoCoMo retrieval (categories 1-4, per-turn memories, memory_search top-20)")
  console.log(`scored=${result.counts.scored} (with evidence ${result.counts.scored_with_evidence})`)
  console.table([
    ...byCategory.map((c) => ({ category: `${c.category} ${c.name}`, n: c.n, "R@10": c.recall_at_10, "R@20": c.recall_at_20, "MRR@20": c.mrr_at_20 })),
    { category: "all", n: result.overall.n, "R@10": result.overall.recall_at_10, "R@20": result.overall.recall_at_20, "MRR@20": result.overall.mrr_at_20 },
  ])
  console.log(`wrote ${outPath}`)
}

// ------------------------------------------------------------------ B: QA (OpenCode Go)

function formatMemories(retrievedTurns) {
  return retrievedTurns
    .map((t, i) => `[${i + 1}] (Session ${t.session}, ${t.dateTime}) ${t.speaker}: ${t.text}`)
    .join("\n")
}

async function pool(items, concurrency, worker) {
  const results = new Array(items.length)
  let next = 0
  const runners = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    for (;;) {
      const i = next++
      if (i >= items.length) return
      results[i] = await worker(items[i], i)
    }
  })
  await Promise.all(runners)
  return results
}

async function runQa(args) {
  const dataPath = resolve(typeof args.data === "string" ? args.data : DEFAULT_DATA)
  const sampleN = Number(args.sample ?? 100)
  const topK = Math.max(1, Math.min(Number(args["top-k"] ?? 10), 30))
  const seed = Number(args.seed ?? 20261224)
  const model = String(args.model ?? "deepseek-v4.1-flash")
  const judgeModel = String(args["judge-model"] ?? model)
  const concurrency = Math.max(1, Math.min(Number(args.concurrency ?? 4), 16))
  const outPath = resolve(
    typeof args.out === "string" ? args.out : join(DEFAULT_RESULTS_DIR, `qa-sample${sampleN}.json`),
  )

  const data = loadData(dataPath)
  const embeddingConfig = resolveEmbeddingConfig(process.env)
  const sample = sampleQuestions(data, sampleN, seed)
  const { key } = await resolveOpencodeGoKey({
    apiKeyFile: typeof args["api-key-file"] === "string" ? args["api-key-file"] : undefined,
  })

  const t0 = Date.now()
  const { ctx, cleanup } = await ingestDataset(data)
  console.error(`[qa] ingested ${data.length} conversations in ${((Date.now() - t0) / 1000).toFixed(1)}s; sample=${sample.length}`)

  const totals = { answer: { calls: 0, prompt_tokens: 0, completion_tokens: 0 }, judge: { calls: 0, prompt_tokens: 0, completion_tokens: 0 } }
  const addUsage = (slot, usage) => {
    const u = usage?.opencode?.tokens ?? usage
    totals[slot].calls++
    totals[slot].prompt_tokens += Number(u?.input ?? u?.prompt_tokens ?? 0)
    totals[slot].completion_tokens += Number(u?.output ?? u?.completion_tokens ?? 0)
  }

  const rows = new Array(sample.length)
  try {
    await pool(sample, concurrency, async (item, idx) => {
      const c = ctx.get(item.sample_id)
      const qa = item.qa
      const gold = String(qa.answer ?? "")
      try {
        const text = await c.memory.search({ query: qa.question, limit: topK, scope: "project" })
        const ids = parseSearchIds(text)
        const turns = ids.map((id) => c.idToTurn.get(id)).filter(Boolean)
        const memoriesText = formatMemories(turns)
        const answerRes = await callOpencodeGo({
          model,
          messages: buildAnswerMessages(qa.question, memoriesText),
          apiKey: key,
        })
        addUsage("answer", answerRes.usage)
        const answer = answerRes.content.replace(/^answer\s*:\s*/i, "").trim()
        const f1 = locomoF1(answer, gold, qa.category)
        const judgeRes = await callOpencodeGo({
          model: judgeModel,
          messages: buildJudgeMessages({ question: qa.question, gold, generated: answer }),
          apiKey: key,
        })
        addUsage("judge", judgeRes.usage)
        const verdict = parseJudgeVerdict(judgeRes.content)
        rows[idx] = {
          sample_id: item.sample_id,
          category: qa.category,
          category_name: CATEGORY_NAMES[qa.category],
          question: qa.question,
          gold,
          evidence: qa.evidence ?? [],
          retrieved_dia: turns.map((t) => t.dia),
          answer,
          f1: round(f1, 4),
          judge_raw: judgeRes.content.slice(0, 200),
          judge_verdict: verdict,
          judge_correct: verdict === "CORRECT" ? 1 : 0,
          error: null,
        }
      } catch (error) {
        rows[idx] = {
          sample_id: item.sample_id,
          category: qa.category,
          category_name: CATEGORY_NAMES[qa.category],
          question: qa.question,
          gold,
          evidence: qa.evidence ?? [],
          retrieved_dia: [],
          answer: "",
          f1: 0,
          judge_raw: "",
          judge_verdict: null,
          judge_correct: 0,
          error: String(error?.message ?? error),
        }
      }
      if ((idx + 1) % 10 === 0) console.error(`[qa] ${idx + 1}/${sample.length} done`)
    })
  } finally {
    cleanup()
  }

  const ok = rows.filter((r) => !r.error)
  const agg = (items) => ({
    n: items.length,
    f1: round(mean(items.map((r) => r.f1))),
    judge_acc: round(mean(items.map((r) => r.judge_correct))),
    judge_unknown: items.filter((r) => r.judge_verdict === null).length,
  })
  const byCategory = SCORED_CATEGORIES.map((cat) => ({
    category: cat,
    name: CATEGORY_NAMES[cat],
    ...agg(rows.filter((r) => r.category === cat)),
  }))

  const result = {
    meta: {
      benchmark: "LoCoMo (snap-research/locomo, locomo10.json)",
      task: `QA on a seeded stratified sample of ${sample.length} scored questions (categories 1-4; adversarial excluded)`,
      retrieval: retrievalLabel(embeddingConfig),
      embedding_model: embeddingConfig?.model ?? null,
      seed,
      sample_size: sample.length,
      top_k: topK,
      answer_model: model,
      judge_model: judgeModel,
      reasoning_effort: "model default",
      temperature: 0,
      protocol:
        "memories = memory_search(query=question, limit=top_k, scope=project) over per-turn memories; " +
        "answer prompt asks for a short phrase; gold = locomo10 answer; " +
        "F1 = official LoCoMo token F1 (normalize + Porter stem; cat 1 comma-split max); " +
        "judge = binary LLM judge (CORRECT/WRONG) with paraphrase/list/date tolerance",
      generated_at: new Date().toISOString(),
      elapsed_s: round((Date.now() - t0) / 1000, 1),
    },
    counts: { sampled: rows.length, ok: ok.length, errors: rows.length - ok.length },
    usage: totals,
    overall: agg(rows),
    by_category: byCategory,
    per_question: rows,
  }
  writeResult(outPath, result)

  console.log("LoCoMo QA sample (categories 1-4, LLM answers from top-k memories)")
  console.table([
    ...byCategory.map((c) => ({ category: `${c.category} ${c.name}`, n: c.n, F1: c.f1, "Judge acc": c.judge_acc })),
    { category: "all", n: result.overall.n, F1: result.overall.f1, "Judge acc": result.overall.judge_acc },
  ])
  console.log(`errors=${result.counts.errors} | usage:`, JSON.stringify(totals))
  console.log(`wrote ${outPath}`)
}

const args = parseArgs(process.argv.slice(2))
const cmd = args._[0]
if (cmd === "retrieval") {
  await runRetrieval(args)
} else if (cmd === "qa") {
  await runQa(args)
} else {
  console.error("usage: node bench/locomo/run.mjs <retrieval|qa> [options] (see header of run.mjs)")
  process.exit(2)
}
