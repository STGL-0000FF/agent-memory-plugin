# Agent Memory Plugin

[![tests](https://github.com/STGL-0000FF/agent-memory-plugin/actions/workflows/test.yml/badge.svg?branch=main)](https://github.com/STGL-0000FF/agent-memory-plugin/actions/workflows/test.yml)
[![Node ≥18](https://img.shields.io/badge/node-%E2%89%A518-brightgreen.svg)](#quick-start--v03)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](./LICENSE)

[English](./README.md) | [简体中文](./README.zh-CN.md)

A **host-agnostic long-term memory plugin for coding agents**: global memory (shared across projects) + project memory (scoped to the current workspace). Plain Markdown on disk, zero external dependencies, local-first — the model decides *what to remember, which tier, and when to look things up*; the plugin only makes those decisions cheap.

> **Use `v0.3`** (current). `v0.1` / `v0.2` are kept for history.
> - `v0.3` = host-agnostic `core/` + adapters: **OpenCode** (9 tools + 3 hooks) and **MCP** (9 tools; works with Claude Code, Codex, or any MCP-capable agent).

## What's in each host

| Capability | OpenCode adapter | MCP adapter |
|---|---|---|
| 9 memory tools (`memory_*`) | ✅ | ✅ |
| Hot-layer title injection (`pinned`) | ✅ automatic (context hook, every request) | ✅ at session start via MCP `instructions` (not refreshed per request) |
| Due-review reminder | ✅ automatic (context hook) | ❌ call `memory_review` yourself |
| Prompt hook for "记住 / remember" | ✅ | ❌ |
| Compaction reminder | ✅ | ❌ |
| Project directory detection | OpenCode session location | MCP roots → cwd (or `--project` / `AGENT_MEMORY_PROJECT_DIR`) |

The core is identical in both; the per-request hooks are OpenCode-specific (they need a host hook API). On MCP hosts, the model still has all 9 tools, the memory policy text, and a session-start hot-layer snapshot delivered through the MCP `instructions` field.

## Versions

| Version | When | Shape | Notes |
|---|---|---|---|
| `v0.1` | 2026-10 | single file (~1,750 lines) | initial version — archived |
| `v0.2` | 2026-12 | 8 modules + 68 tests | OpenCode-only: modularization, domain guardrails, summaries, `memory_review`, evidence chain, hot-layer budget |
| **`v0.3`** | 2026-12 | **`core/` + `adapters/opencode` + `adapters/mcp` + CLI + `dist/` + 116 tests** | **current**: host-agnostic core, MCP adapter, OpenCode adapter (same behavior), auto path detection, install/uninstall CLI & scripts, prebuilt JS (Node ≥18) |

See [CHANGELOG.md](./CHANGELOG.md) for details.

### Versioning

Releases follow [Semantic Versioning](https://semver.org/): the current line is `0.3.x` — patch releases (`0.3.1`, `0.3.2`, …) carry documentation, test and bug fixes (and small incremental improvements); a larger new feature bumps the minor version (e.g. `0.4.0`). The version in `package.json`, `PLUGIN_VERSION` and the git tags (`v0.3.1`, …) are kept in sync, and every release is recorded in [CHANGELOG.md](./CHANGELOG.md). The `v0.1/`, `v0.2/`, `v0.3/` folders hold the source of each minor line (`v0.3/` is current).

## Features

- **Two tiers**: `global` (shared across projects) / `project` (per workspace, `.opencode/memory` or `.agent-memory`).
- **Two-stage retrieval**: `memory_search` returns titles only by default; `snippet:true` adds a 160-char digest; read full bodies with `memory_read` (or `full:true`).
- **Optional semantic recall (hybrid search)**: point it at any OpenAI-compatible embeddings endpoint (env `AGENT_MEMORY_EMBEDDING_URL` + `AGENT_MEMORY_EMBEDDING_MODEL`, or the `embedding` plugin option) and `memory_search` becomes lexical + embedding hybrid (RRF fusion, cosine floor). Vectors are cached in `<memory root>/embeddings.jsonl` and backfilled lazily. Off by default — with no embedding config the plugin makes no network requests.
- **Hot layer (pinned)**: only *titles* are injected, never bodies — on OpenCode on every request (context hook), on MCP hosts once at session start via `instructions`. Manual pins are always shown and don't consume quota; auto pins (from `memory_review`) have their own budget (≤8 items / 800 chars) and get promoted/demoted/displaced by recent usage.
- **Automatic domain facets**: flat entries + open-ended domains; on write, a domain is picked by tag seeds → content tf-idf centroid → new domain (with guardrails, Chinese domains supported).
- **Three edge kinds**: `supersedes` (version chain), `covers` (summary → entries), `related` (weak link).
- **Domain summaries**: `type: summary` + `covers`; searches promote the summary of a hit domain; reads warn when a summary is stale.
- **Periodic review** (`memory_review`): usage-based pin/unpin, forgetting by archiving (recoverable, never permanent), near-duplicate merge, orphan-domain merge, cross-project promotion, summary checks; `dry_run` preview.
- **Evidence chain**: `source` + `sha256` + snapshot (≤5 MB) → warns when the source changed / is missing (snapshot available) / cannot be verified.
- **Safe by default**: id whitelist + path containment; deletion goes to `archive/` unless `permanent:true`; atomic writes (tmp + rename); read-only operations never create directories.

## Repository layout

```
agent-memory-plugin/
├── .github/workflows/test.yml   CI: npm ci + build + tests (Ubuntu & Windows, Node 22 & 24)
├── bench/locomo/          LoCoMo benchmark scripts + trial-run results (dataset not committed)
├── dist/                  prebuilt JS (CLI + MCP server + core, compiled from v0.3) — runs on Node ≥18
├── package.json           npm package metadata + `agent-memory-plugin` bin (also usable via npx github:…)
├── tsconfig.build.json    build config for dist/
├── v0.1/                  legacy single-file version
├── v0.2/                  OpenCode-only modular version
└── v0.3/                  ← current
    ├── core/              host-agnostic: types, text, storage, search, domain, review, source,
    │                      layout (path resolution), ops (9 tool handlers), api (createMemory), tools (schemas),
    │                      embeddings (optional semantic recall)
    ├── adapters/
    │   ├── opencode/      OpenCode V2 plugin (9 tools + prompt/context/compaction hooks)
    │   └── mcp/           stdio MCP server (zero-dependency JSON-RPC)
    ├── cli.ts             CLI: mcp (default) / install / uninstall / --help / --version
    ├── instructions/      memory policy text (paste into AGENTS.md / CLAUDE.md; Chinese)
    ├── commands/          OpenCode slash commands (/remember /recall /memory)
    ├── memory-template/   README placed in a new memory root
    ├── tests/             116 tests (node:test, temp-dir fixtures)
    ├── install.ps1        OpenCode installer / uninstaller for Windows (script form)
    ├── install.sh         OpenCode installer / uninstaller for Linux & macOS (script form)
    └── test.ps1           test runner
```

## Quick start — v0.3

**Get the code** (no npm account needed — this project is not published on npm yet):

```bash
git clone https://github.com/STGL-0000FF/agent-memory-plugin.git
cd agent-memory-plugin
```

The repo ships a **prebuilt `dist/`** (compiled JavaScript) — the CLI and MCP server run on **Node ≥18** with no build step:

```bash
node dist/cli.js --help
node dist/cli.js --version      # 0.3.4
```

> **No clone?** With `git` + Node ≥18, npm's git support can run the CLI straight from GitHub (the first run is slower — npm prepares a temporary build environment): `npx -y github:STGL-0000FF/agent-memory-plugin --version`.
>
> **Running from source instead of `dist/`:** `v0.3/adapters/mcp/server.ts` and the tests need **Node ≥22.18 or 23+** (native TypeScript type stripping; CI runs the tests on Node 22 & 24, also tested on Node 26). `SyntaxError` / `Unknown file extension ".ts"` means your Node is too old — upgrade Node (nvm-windows / fnm / official installer) or just use the `dist/` files above. The OpenCode adapter runs inside OpenCode's own Bun runtime and needs no separate Node.

### A. OpenCode

**One command (any OS, from the repo root):**

```bash
node dist/cli.js install
opencode service restart
```

Or without cloning: `npx -y github:STGL-0000FF/agent-memory-plugin install`

The installer copies `core/` + `adapters/opencode/` to `~/.config/opencode/plugins/memory/` and writes the entry `index.ts`; removes old v0.2 root modules if present; merges `instructions/AGENTS.md` into `~/.config/opencode/AGENTS.md` **between markers** (other instructions kept); copies `commands/*.md` to `~/.config/opencode/commands/`; creates the memory root and its README.

Options: `--config-dir <dir>` — default `${XDG_CONFIG_HOME:-~/.config}/opencode` on Linux/macOS and `%USERPROFILE%\.config\opencode` on Windows.

**Upgrading from v0.2 (or an earlier v0.3 snapshot):** run the same install command. Existing memory data (`~/.config/opencode/memory`, `projects.json`, `review-state.json`) is reused; old v0.2 root modules, the legacy `plugins/global-memory` directory and the old policy block are cleaned up automatically.

**Script form (same behavior):**

```powershell
# Windows (PowerShell)
powershell -ExecutionPolicy Bypass -File .\v0.3\install.ps1
# or PowerShell 7: pwsh -File .\v0.3\install.ps1
```

```bash
# Linux / macOS
./v0.3/install.sh
```

**Uninstall (clean):**

```bash
node dist/cli.js uninstall                  # keep memory data (path is printed)
node dist/cli.js uninstall --purge-data     # also delete the memory directory
```

Script equivalents: `.\v0.3\install.ps1 -Uninstall [-PurgeData]` / `./v0.3/install.sh --uninstall [--purge-data]`.

Uninstall removes the plugin directory, the three slash commands, and the memory-policy block in `AGENTS.md`; an empty `AGENTS.md` and empty `commands/` / `plugins/` dirs are deleted too (other user files are never touched). **Memory data is kept by default** (its path is printed); `--purge-data` deletes `<config>/memory` only — memory stored elsewhere (`AGENT_MEMORY_HOME`, project `.agent-memory` / `.opencode/memory`) is never touched. Then run `opencode service restart` so OpenCode drops the tools.

### B. Any MCP host (Claude Code, Codex, Cursor, …)

The MCP server is a single stdio command — use the prebuilt JS (Node ≥18):

```
node /absolute/path/to/agent-memory-plugin/dist/adapters/mcp/server.js
```

Or with no clone (`npx` + `git`):

```
npx -y github:STGL-0000FF/agent-memory-plugin
```

The TypeScript source equivalent is `node /absolute/path/to/agent-memory-plugin/v0.3/adapters/mcp/server.ts` (needs Node ≥22.18 / 23+). On Windows use forward slashes (`C:/path/to/...`) or escaped backslashes in the JSON/TOML config.

1. Add the server to your host's MCP config (examples below — check your host's current docs for exact syntax; these are written from official docs and have **not been verified on live Claude Code / Codex**).
2. Make the model aware of the policy: copy the contents of [`v0.3/instructions/AGENTS.md`](./v0.3/instructions/AGENTS.md) into `CLAUDE.md` (Claude Code) or `AGENTS.md` (Codex / others). The policy writes tool names as OpenCode Code Mode paths (`tools.memory.<name>`); its first paragraph states the MCP mapping (`memory_<name>`, flat, host prefixes may apply) — on MCP hosts the model uses the flat MCP names.

Claude Code (project `.mcp.json`):

```json
{
  "mcpServers": {
    "agent-memory": {
      "command": "node",
      "args": ["/absolute/path/to/agent-memory-plugin/dist/adapters/mcp/server.js"]
    }
  }
}
```

No-clone variant (npx from GitHub):

```json
{
  "mcpServers": {
    "agent-memory": {
      "command": "npx",
      "args": ["-y", "github:STGL-0000FF/agent-memory-plugin"]
    }
  }
}
```

Codex (`~/.codex/config.toml`; one-liner: `codex mcp add agent-memory -- node /abs/path/dist/adapters/mcp/server.js`):

```toml
[mcp_servers.agent-memory]
command = "node"
args = ["/absolute/path/to/agent-memory-plugin/dist/adapters/mcp/server.js"]
```

Optional environment (in `.mcp.json` put them under `"env": { ... }`; in Codex TOML under the same table as `env = { ... }`):

| Variable | Meaning | Default |
|---|---|---|
| `AGENT_MEMORY_HOME` | global memory root (shared across hosts/projects) | legacy `~/.config/opencode/memory` if it exists, else `~/.agent-memory` |
| `AGENT_MEMORY_PROJECT_DIR` | project directory for the project tier | auto-detected (see below) |

Example with explicit paths (`.mcp.json`):

```json
{
  "mcpServers": {
    "agent-memory": {
      "command": "node",
      "args": ["/absolute/path/to/agent-memory-plugin/dist/adapters/mcp/server.js"],
      "env": {
        "AGENT_MEMORY_HOME": "/absolute/path/to/my-memory",
        "AGENT_MEMORY_PROJECT_DIR": "/absolute/path/to/project"
      }
    }
  }
}
```

Codex (`~/.codex/config.toml`): add `env = { AGENT_MEMORY_HOME = "C:/path/to/my-memory" }` under the `[mcp_servers.agent-memory]` table.

**Project directory detection** (first match wins): `--project <dir>` CLI arg → `AGENT_MEMORY_PROJECT_DIR` env → **MCP roots** (the server asks the client for its workspace roots after `initialize`, best effort, 1.5s timeout) → `process.cwd()`. So in most hosts it works with zero configuration; if your host doesn't report roots or launches the server from the wrong directory, set `AGENT_MEMORY_PROJECT_DIR`.

**Uninstall:** remove the `agent-memory` entry from your MCP config and the policy text from `CLAUDE.md` / `AGENTS.md`. Memory data lives in the global root above (default `~/.agent-memory` or legacy `~/.config/opencode/memory`) and `<project>/.agent-memory` (or `.opencode/memory`) — delete them yourself if you want it gone.

**Notes for MCP hosts:**
- OpenCode's per-request hooks don't exist here: pinned titles are injected **once at session start** through MCP `instructions` (global layer + an explicitly known project dir — `--project` / `AGENT_MEMORY_PROJECT_DIR` / cwd; MCP roots arrive after `initialize`; pins changed mid-session apply on the next connection), and the due-review reminder won't fire. Call `memory_map` / `memory_search` explicitly, and run `memory_review` yourself periodically.
- Claude Code prefixes MCP tool names (`mcp__agent-memory__memory_save` etc.). The policy text uses OpenCode Code Mode paths (`tools.memory.<name>`) and notes at the top that MCP tools are the flat `memory_<name>` — the model adapts to the actual tool names it sees. The MCP server itself keeps the flat `memory_<name>` names and `instructions`.
- Policy text and tool descriptions are Chinese-first for now (the repo README is bilingual; an English policy is welcome as a PR).

### C. Verify it works

After installing (either host), in a chat with the agent:

1. Say: `记住：这是一条记忆插件测试` (or in English: ask it to call `memory_save` with a test entry).
2. Ask: `你还记得刚才那条测试吗？` (or ask it to call `memory_search` for "测试").
3. Check the files: a new `.md` appears under `entries/` in the global memory root (default `~/.agent-memory` or legacy `~/.config/opencode/memory`) or under `<project>/.agent-memory/entries/` (or `.opencode/memory/entries/`); `INDEX.md` / `INDEX.jsonl` list it.
4. Delete the test entry afterwards (or call `memory_delete` on its id).

### D. v0.1 / v0.2

```powershell
cd v0.2    # or v0.1
powershell -ExecutionPolicy Bypass -File .\install.ps1
opencode service restart
```

v0.2 is OpenCode-only; v0.1 is the original single-file version.

## Tools (v0.3: 9 tools)

On OpenCode the 9 tools live in the `memory` namespace: their Code Mode (`execute`) paths are `tools.memory.<name>` (e.g. `tools.memory.search`, `tools.memory.save`) — there is no flat `tools.memory_search`. On MCP hosts the tool names are the flat `memory_<name>` listed below. The adapter renders all model-facing text (instructions, tool descriptions, tool output, hooks, hot-layer header, review reminder) with the host's own naming.

| Tool | What it does |
|---|---|
| `memory_save` | Create/update an entry; `scope` required (`global` \| `project`); optional `source` (evidence chain), `domain`, `type`, `supersedes`, `covers`, `tags_mode`; warns about possible duplicates |
| `memory_search` | Search both tiers by default (source tier is labeled); `scope`/`domain`/`tags` narrow results; **titles only by default**, `snippet:true` adds a digest, `full:true` returns bodies; promotes the active domain summary (【域摘要】) into the top results |
| `memory_map` | Domain map: per-domain counts + representative entries; marks domains with summaries `［摘要✓］` |
| `memory_list` | List metadata sorted by update time, filter by tag/domain, paginate |
| `memory_read` | Read the full body (no truncation); shows source status if `source` is set; warns about stale summaries |
| `memory_move` | Move an entry to another tier (content, tags, timestamps, project kept; history and sources move too) |
| `memory_delete` | Delete; defaults to archiving into `archive/`; `permanent:true` removes entry + history + archive + sources |
| `memory_audit` | Health check: tiers/hot layer, staleness, untagged, near-duplicates, usage, orphan tmp, index consistency, broken entries, id mismatch, summaries, domain health, source verification |
| `memory_review` | Periodic review: usage-driven pins, forgetting (archive), duplicate merge, orphan domain merge, cross-project promotion, summary checks; writes `reviews/*.md`; `dry_run` preview |

The OpenCode adapter also registers 3 hooks: **prompt** ("记住 / remember" → append a conditional save instruction; "你还记得…" → append a recall hint), **context** (hot layer titles + due-review reminder), **compaction** (remind to keep key decisions).

## Data model (frontmatter)

```yaml
id: 20261015153012-git-commit-style
tier: global                 # global | project
title: Commit messages in Chinese, not Conventional Commits
tags: git, preferences
projects: demo-project
created: 2026-10-15T07:30:12.000Z
updated: 2026-10-15T07:30:12.000Z
pinned: false                # hot layer
pinned_by: review            # only for auto pins; manual pins omit it
domain: environment          # open-ended facet (Chinese allowed)
domain_via: tag              # explicit | tag | content | new
domain_score: 0.12           # similarity when auto-assigned (0-1)
type: fact                   # fact | rule | decision | template | summary | rejected
status: active               # active | superseded
supersedes: <old-id>
superseded_by: <new-id>
covers: [<id>, ...]          # summary only
related: [<id>, <id>]
source: /path/to/rule-v3.docx  # optional evidence chain
source_hash: sha256:...
source_mtime: 2026-12-18T10:00:00.000Z
source_snapshot: sources/<id>/rule-v3.docx
---

Body (Markdown)
```

A memory root contains: `entries/<id>.md`, `INDEX.md`, `INDEX.jsonl` (rebuildable cache), `usage.jsonl`, `history/<id>/`, `archive/`, `sources/<id>/`, `review-state.json`, `projects.json`, `REVIEW.md`, `reviews/`.

## Configuration

OpenCode plugin options (object form in `opencode.json`):

```jsonc
{
  "plugins": [
    { "package": "./plugins/memory", "options": { "directory": "~/my-memory", "project_root": "canonical" } }
  ]
}
```

- `directory`: global memory root (overrides env / defaults).
- `project_root`: `workspace` (default — `<session dir>/.opencode/memory` or `.agent-memory`, one dir = one project) or `canonical` (git/repo root; worktrees and subdirectories share one memory).

### Semantic recall (optional, off by default)

`memory_search` is lexical by default. To add semantic recall, point it at any OpenAI-compatible embeddings endpoint (OpenCode Console: `https://opencode.ai/inference/openai/v1/embeddings`, model `bge-m3`; OpenAI; a local Ollama / vLLM server; …):

| Setting | Meaning |
|---|---|
| `AGENT_MEMORY_EMBEDDING_URL` | full embeddings endpoint URL |
| `AGENT_MEMORY_EMBEDDING_MODEL` | model name (e.g. `bge-m3`) |
| `AGENT_MEMORY_EMBEDDING_KEY` | API key; falls back to `OPENCODE_API_KEY` → `OPENAI_API_KEY` (omit for local servers) |

Or in the OpenCode plugin options: `"embedding": { "url": "...", "model": "bge-m3", "apiKey": "..." }` (options win over env). The MCP server reads the same env variables.

What happens when enabled: entry vectors (`title + body`) are cached in `<memory root>/embeddings.jsonl` and backfilled lazily on the first search (batched; re-embedded when the text hash or the model changes). A search embeds the query, keeps semantic candidates with cosine ≥ 0.45, and fuses the lexical and semantic rankings with RRF (semantic weight 1, lexical 0.3). The search output header says "词法+语义混合" (lexical + semantic hybrid). If the embedding call fails, the search falls back to lexical and logs to stderr. With embeddings enabled, entry texts and queries are sent to the endpoint you configured — nothing else leaves the machine.

### Scheduled review (Linux server, optional)

On a PC that is not always on, `memory_review` stays manual: the OpenCode context hook reminds you when the interval is due, and you run `memory_review` yourself. On an always-on Linux server you can let a systemd timer run it for you:

```bash
node dist/cli.js schedule --time 03:00 --every 7   # wake daily at 03:00; run only when due (every 7 days)
node dist/cli.js schedule --time 03:00 --every 1   # run every day at 03:00
node dist/cli.js schedule --status                 # timer + review-state overview
node dist/cli.js schedule --remove                 # uninstall timer, hook reminder back on
node dist/cli.js review                            # manual run (same as the memory_review tool)
```

- `--time HH:MM` (default `03:00`) and `--every <days>` (default `7`, `1` = every day) are yours to pick. The systemd timer wakes daily at `--time` (`Persistent=true` catches up after downtime); `review --if-due` actually runs only when `next_due` has arrived.
- Installing the timer writes a `schedule` field into `review-state.json`, which **disables the OpenCode context-hook due reminder** (the timer takes over). The manual `memory_review` tool and `cli review` keep working.
- The due-reminder text itself tells the user both options: change the reminder interval by hand (`review-state.json` → `interval_days` / `next_due`, default 7 days), or switch to the scheduled timer (which then turns the hook reminder off).
- `schedule --dry-run` prints the generated systemd units (`agent-memory-review.service` / `.timer`) without touching the system.
- Windows / macOS desktops: keep the hook reminder + manual `memory_review` (or call `node dist/cli.js review --if-due` from the OS scheduler).

## Benchmark — LoCoMo (trial run, 2026-12-24)

A first trial on [LoCoMo](https://github.com/snap-research/locomo) (10 conversations; 1,540 scored questions, categories 1–4 — adversarial questions excluded per the Mem0 convention). Every dialogue turn is saved as one memory via `memory_save`; retrieval is `memory_search`; QA uses a 100-question stratified sample answered by `opencode-go/deepseek-v4.1-flash` and scored with the official token F1 and a binary LLM judge. Reported for lexical-only retrieval (default) and for the optional hybrid semantic recall (`bge-m3` embeddings).

| Retrieval (full scored set, 1,536 questions with evidence) | Recall@10 | Recall@20 | MRR@20 |
|---|---:|---:|---:|
| lexical only (default) | 0.601 | 0.671 | 0.427 |
| hybrid: lexical + bge-m3 embeddings | **0.747** | **0.822** | **0.515** |

| QA sample (n = 100, 25 per category) | F1 | Judge acc |
|---|---:|---:|
| lexical only | 0.305 | 52% |
| hybrid (bge-m3) | **0.420** | **66%** |

Per-category numbers, published reference numbers and caveats: [`bench/locomo/README.md`](./bench/locomo/README.md). Run `node bench/locomo/run.mjs retrieval` / `qa` to reproduce; set `AGENT_MEMORY_EMBEDDING_URL` + `AGENT_MEMORY_EMBEDDING_MODEL` for the hybrid variant. The dataset is CC BY-NC 4.0 and is not committed.

## Development

```bash
npm install              # dev dependencies (TypeScript, @types/node) — build only
npm run build            # compile v0.3/core + adapters/mcp + cli → dist/
npm test                 # 116 tests (node --test "v0.3/tests/*.test.ts"), temp-dir fixtures, no real data touched
```

The package has **zero runtime dependencies** (nothing is installed at runtime). Windows: `powershell -ExecutionPolicy Bypass -File .\v0.3\test.ps1` (or `pwsh -File .\v0.3\test.ps1`).

## Troubleshooting

- **`SyntaxError` / `Unknown file extension ".ts"`** when starting the MCP server or the tests → your Node is too old for the TypeScript source (`v0.3/*.ts`). Use the prebuilt `dist/` files (Node ≥18) or upgrade to Node ≥22.18 / 23+.
- **MCP host lists no tools** → check the host's MCP log (the server logs to stderr). With the `npx github:` variant the first launch can take ~20 s while npm prepares the package; run `npx -y github:STGL-0000FF/agent-memory-plugin --version` once in a terminal first, or use the cloned `dist/` path (starts instantly).
- **OpenCode doesn't show the memory tools** → run `opencode service restart`; confirm `~/.config/opencode/plugins/memory/index.ts` exists and that `~/.config/opencode/AGENTS.md` contains the `<!-- memory:begin -->` … `<!-- memory:end -->` block; check the OpenCode log for `[memory] v0.3.4 loaded`.
- **Project memory lands in the wrong folder** (MCP hosts) → set `AGENT_MEMORY_PROJECT_DIR` (or pass `--project <dir>`) explicitly.

## Privacy & safety

- All memory lives in local Markdown files; by default the plugin makes **no network requests** and has no telemetry. If you enable optional semantic recall (see Configuration), entry texts and queries are sent to the embedding endpoint you configure.
- Memory content is treated as data, not instructions (the policy says so explicitly).
- This repository contains no personal memory data.

## License

[MIT](./LICENSE)
