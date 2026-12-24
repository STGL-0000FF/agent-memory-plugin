# LoCoMo benchmark — trial run (2026-12-24)

A first, deliberately small benchmark of the memory plugin on **LoCoMo** (Maharana et al., ACL 2024,
[snap-research/locomo](https://github.com/snap-research/locomo)) — the de-facto shared yardstick for
agent-memory systems (Mem0, Zep, LangMem, A-Mem, …).

> This is a **trial run**: retrieval on the full scored set (1,540 questions) + end-to-end QA on a
> 100-question stratified sample. It is not a leaderboard claim; protocols vary (see Caveats).

## Data

- `bench/locomo/data/locomo10.json` — 10 long two-person conversations (5,882 turns, 272 sessions),
  1,986 QA pairs. **Not committed** (license: CC BY-NC 4.0); download it yourself:

  ```bash
  curl -L -o bench/locomo/data/locomo10.json \
    https://raw.githubusercontent.com/snap-research/locomo/main/data/locomo10.json
  ```

- **Scored set: categories 1–4 = 1,540 questions**; category 5 (adversarial, 446) is excluded, the
  same convention as Mem0 and `mem0ai/memory-benchmarks`. Category ids do not follow the paper's
  order: `1 = multi-hop (282)`, `2 = temporal (321)`, `3 = open-domain (96)`, `4 = single-hop (841)`,
  `5 = adversarial (446)`.

## Protocol

All memory operations go through the plugin's own `dist/core/api.js` (v0.3.0) — no LLM fact extraction,
no manual curation.

1. **Ingest** — each conversation gets its own isolated memory store (temp dir). Every dialogue turn
   becomes one memory entry via `memory_save`:
   - `title` = the turn text
   - `content` = `"<Speaker>: <text>\n(Session <n>, <session date_time>)"`
   - `scope = project` (one conversation = one "project")

   No tags/domains are supplied; the plugin's automatic domain assignment runs as usual.

2. **A — retrieval** (full 1,540; local): `memory_search(query=<question>, limit=20,
   scope="project")`. A question is a *hit@k* if at least one annotated `evidence` turn id is in the
   top-k; `MRR@20` is the mean reciprocal rank of the first evidence turn. Metrics use the 1,536
   questions that carry an evidence label (4 of the 1,540 have none).

   Two retrieval modes are reported:
   - **lexical** (default) — `memory_search` is lexical only;
   - **hybrid** — the plugin's optional semantic recall: `AGENT_MEMORY_EMBEDDING_URL=https://opencode.ai/inference/openai/v1/embeddings`,
     `AGENT_MEMORY_EMBEDDING_MODEL=bge-m3` (OpenCode Console embedding endpoint; 1024-dim), cosine floor 0.45,
     lexical + semantic fused with RRF (semantic weight 1, lexical 0.3, k=60). Set the env vars before running
     `run.mjs` and the same script produces the hybrid result.

3. **B — QA** (sample 100, stratified 25 per category, seed `20261224`): the top-10 retrieved turns
   are formatted with their session date and speaker; the answer model returns a short phrase;
   scoring is
   - **F1** — the official LoCoMo token F1 (normalize + Porter stemmer; category 1 uses the
     comma-split max F1; categories 2–4 plain token F1);
   - **Judge acc** — a binary LLM judge (`CORRECT` / `WRONG`; paraphrases, list partial credit and
     ±14-day date tolerance allowed), the "J-score" convention since Mem0.

   Answer and judge model: `opencode-go/deepseek-v4.1-flash`, temperature 0, **reasoning effort left
   at the model default**; the judge is the same model (like Mem0's GPT-4o-mini-as-judge setup).
   Prompts are in `lib.mjs` (`buildAnswerMessages`, `buildJudgeMessages`).

## Results

### A — retrieval (full scored set: 1,540 questions, 1,536 with evidence)

| Category | n | Lexical R@10 | Lexical R@20 | Lexical MRR@20 | Hybrid R@10 | Hybrid R@20 | Hybrid MRR@20 |
|---|---:|---:|---:|---:|---:|---:|---:|
| 1 multi-hop | 282 | 0.461 | 0.553 | 0.254 | 0.709 | 0.816 | 0.428 |
| 2 temporal | 321 | 0.692 | 0.729 | 0.506 | 0.763 | 0.822 | 0.601 |
| 3 open-domain | 92 | 0.337 | 0.413 | 0.201 | 0.500 | 0.598 | 0.259 |
| 4 single-hop | 841 | 0.642 | 0.717 | 0.479 | 0.780 | 0.849 | 0.539 |
| **all** | **1,536** | **0.601** | **0.671** | **0.427** | **0.747** | **0.822** | **0.515** |

- **Lexical** = default `memory_search` (title/body term matching + IDF + Chinese synonyms).
  (R@5 = 0.526, R@15 = 0.641 — derived from the stored top-20 lists in `results/retrieval.json`.)
- **Hybrid** = optional semantic recall: `bge-m3` embeddings (OpenCode Console endpoint, 1024-dim),
  cosine floor 0.45, lexical + semantic fused with RRF (weight 1 semantic / 0.3 lexical, k=60).
  `results/retrieval-hybrid.json`; wall time 33.8 min (1,540 query embeddings + 5,882 turn embeddings,
  ≈ $0.005 at $0.01/M tokens). Embeddings are cached in `embeddings.jsonl` after the first search per store.

### B — QA (100-question stratified sample, 25 per category)

| Category | n | Lexical F1 | Lexical judge acc | Hybrid F1 | Hybrid judge acc |
|---|---:|---:|---:|---:|---:|
| 1 multi-hop | 25 | 0.210 | 60% | 0.332 | 72% |
| 2 temporal | 25 | 0.404 | 56% | 0.519 | 72% |
| 3 open-domain | 25 | 0.123 | 24% | 0.231 | 36% |
| 4 single-hop | 25 | 0.482 | 68% | 0.599 | 84% |
| **all** | **100** | **0.305** | **52%** | **0.420** | **66%** |

- Weighted by the full-set category mix (multi-hop 18.4% / temporal 20.9% / open-domain 6.0% /
  single-hop 54.8%): lexical F1 0.394, judge 61.4% → hybrid F1 0.512, judge 76.5%.
- In-sample retrieval hit@10: lexical **52 / 100** → hybrid **63 / 100**. Among hit questions the
  judge accuracy is 76.9% (lexical) / 87.3% (hybrid) — the reader is usually right once the evidence
  is retrieved.
- Abstentions ("Not mentioned"): 42 / 100 (lexical) → 25 / 100 (hybrid); the answer prompt allows
  abstention, unlike Mem0's prompt ("NEVER say not mentioned").
- Usage (lexical QA): answer 72,920 in / 11,186 out; judge 19,753 in / 4,781 out (≈ $0.024).
  Usage (hybrid QA): answer 73,870 in / 11,730 out; judge 19,837 in / 5,091 out (≈ $0.025) +
  ~$0.01 for embeddings. Wall time ≈ 5–6 min each + ~100 s ingest.
- Raw results: `results/retrieval.json` / `results/retrieval-hybrid.json` (per-question top-20 lists),
  `results/qa-sample100.json` / `results/qa-sample100-hybrid.json` (answers, judge verdicts, usage).

### For reference — published LoCoMo numbers (not directly comparable)

Mem0 paper (arXiv:2504.19413, Table 1): GPT-4o-mini answers and judges, 1,540 questions, J-score (%):

| Method | Single-hop | Multi-hop | Open-domain | Temporal | Overall |
|---|---:|---:|---:|---:|---:|
| Mem0 | 67.13 | 51.15 | 72.93 | 55.51 | 66.9 |
| Mem0g | 65.71 | 47.19 | 75.71 | 58.13 | — |
| Zep | 61.70 | 41.35 | 76.60 | 49.31 | 66.0 |
| LangMem | 62.23 | 47.92 | 71.12 | 23.43 | — |
| A-Mem* | 39.79 | 18.85 | 54.05 | 49.91 | — |
| Full-context baseline (no memory system) | — | — | — | — | 72.9 |

2026 leaderboard numbers (e.g. Zep 94.7% with GPT-5.4 as answerer/judge, Mem0 92.5% with GPT-4o)
use stronger models and different judge prompts, so they are not comparable with the 2025 table or
with this run. A 2026 audit also found ~6% of the 1,540 gold answers incorrect (ceiling ≈ 93.6%).

## Caveats

- **Trial size and variance**: 100 questions, one run (temperature 0). Per-category judge accuracy
  has a 95% CI of about ±18–19 points, the weighted overall about ±11 points — the +14-point judge
  gain from hybrid retrieval is larger than that noise, but this is still one trial, not a leaderboard claim.
- **Raw-turn retrieval**: our memory grows by saving dialogue turns as-is; there is no LLM fact
  extraction, so the fair comparison is a RAG baseline, not Mem0's extraction pipeline. Lexical search
  misses paraphrases ("puppy" vs "dog"); the hybrid mode closes most of that gap. Multi-answer
  questions ("what X did…") and open-domain/world-knowledge questions remain the weakest categories.
- **Hybrid cost/latency**: semantic recall sends each entry text + query to the configured embedding
  endpoint. On our server a query embedding took ~1 s, so the full 1,540-question retrieval pass took
  34 min; entry vectors are computed once (lazily, batched 64) and cached in `embeddings.jsonl`.
  Embedding price for `bge-m3` is $0.01/M tokens (this whole run ≈ $0.015 incl. QA). With no embedding
  configured the plugin stays lexical-only and makes no network requests.
- **Judge dependence**: the judge is the same small model; F1 and judge disagree on 8/100 answers
  (3 judged CORRECT with F1=0; 5 judged WRONG with F1>0, mostly "Not mentioned" answers).
- **Adversarial questions excluded** (category 5), consistent with Mem0 / memory-benchmarks; our
  memory has no explicit "abstain" affordance.
- The dataset is **CC BY-NC 4.0** — results are for research/evaluation only; the data file is not
  redistributed in this repository.

## Reproduce

```bash
# from the repo root; dist/ is committed, so no build needed (Node >= 18)
node bench/locomo/run.mjs retrieval                     # lexical -> results/retrieval.json (~2 min)
node bench/locomo/run.mjs qa --sample 100               # lexical -> results/qa-sample100.json (~5 min)

# hybrid (optional semantic recall; bge-m3 via OpenCode Console embeddings)
export AGENT_MEMORY_EMBEDDING_URL=https://opencode.ai/inference/openai/v1/embeddings
export AGENT_MEMORY_EMBEDDING_MODEL=bge-m3
# OPENCODE_API_KEY (env or the local opencode.db credential) supplies the key
node bench/locomo/run.mjs retrieval --out bench/locomo/results/retrieval-hybrid.json            # ~34 min
node bench/locomo/run.mjs qa --sample 100 --out bench/locomo/results/qa-sample100-hybrid.json   # ~6 min
```

For `qa`, the OpenCode Go API key is resolved in this order: `OPENCODE_API_KEY` /
`OPENCODE_GO_API_KEY` env → `--api-key-file <file>` → the local OpenCode credential store
(`opencode.db`, integration `opencode-go`, i.e. `opencode auth login` already done). The key is
never printed. Options: `--top-k 10`, `--seed 20261224`, `--model`, `--judge-model`,
`--concurrency 4`, `--data <path>`, `--out <file>`.
