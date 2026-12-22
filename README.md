# Agent Memory Plugin（global-memory）

[English](./README.md) | [简体中文](./README.zh-CN.md)

A **host-agnostic long-term memory plugin for coding agents**: global memory (shared across projects) + project memory (scoped to the current workspace). Plain Markdown on disk, zero external dependencies, local-first — the model decides *what to remember, which tier, and when to look things up*; the plugin only makes those decisions cheap.

> **v0.3** = universal core + adapters. The core is pure Node.js (only reads/writes Markdown files) and knows nothing about any host; adapters expose it to specific agents:
> - **OpenCode** adapter (V2 plugin API): 9 tools + 3 hooks (hot layer, reminder, compaction)
> - **MCP** adapter: stdio MCP server exposing the same 9 tools (`memory_*`) — use it from Claude Code, Codex, or any MCP-capable agent.
>
> Other hosts: add a thin adapter; the core stays the same.

## Versions

| Version | When | Shape | Notes |
|---|---|---|---|
| `v0.1` | 2026-10 | single file `plugin/global-memory/index.ts` (~1,750 lines) | initial version (8 tools, two tiers, two-stage search, domain facets, 3 edge types) — archived |
| `v0.2` | 2026-12 | 8 modules + 68 tests | OpenCode-only: modularization, domain guardrails, summaries, `memory_review`, evidence chain, hot-layer budget |
| **`v0.3`** | 2026-12 | **`core/` + `adapters/opencode` + `adapters/mcp` + 76 tests** | **current**: host-agnostic core, MCP adapter for any MCP host, OpenCode adapter unchanged in behavior, unified path resolution |

See [CHANGELOG.md](./CHANGELOG.md).

## Features

- **Two tiers**: `global` (shared across projects) / `project` (per workspace).
- **Two-stage retrieval**: `memory_search` returns titles only by default; `snippet:true` adds a 160-char digest; read full bodies with `memory_read` (or `full:true`).
- **Hot layer (pinned)**: only *titles* are always injected, never bodies. Manual pins are always shown and don't consume quota; auto pins (from `memory_review`) have their own budget (≤8 items / 800 chars) and get promoted/demoted/displaced by recent usage.
- **Automatic domain facets**: flat entries + open-ended domains; on write, a domain is picked by tag seeds → content tf-idf centroid → new domain (with guardrails, Chinese domains supported).
- **Three edge kinds**: `supersedes` (version chain for updated facts), `covers` (domain summary → entries), `related` (weak link).
- **Domain summaries**: `type: summary` + `covers`; searches promote the summary of a hit domain; reads warn when a summary is stale.
- **Periodic review** (`memory_review`): usage-based pin/unpin, forget-by-archiving (recoverable, never permanent), near-duplicate merge, orphan-domain merge, cross-project promotion, summary checks; `dry_run` preview available.
- **Evidence chain**: `source` + `sha256` + snapshot (≤5 MB) → warns when the source changed / is missing (snapshot still available) / cannot be verified.
- **Safe by default**: id whitelist + path containment; deletion goes to `archive/` unless `permanent:true`; atomic writes (tmp + rename); read-only operations never create directories.

## Repository layout

```
agent-memory-plugin/
├── v0.1/                  legacy single-file version
├── v0.2/                  OpenCode-only modular version
└── v0.3/                  ← current
    ├── core/              host-agnostic: types, text, storage, search, domain, review, source,
    │                      layout (path resolution), ops (9 tool handlers), api (createMemory), tools (schemas)
    ├── adapters/
    │   ├── opencode/      OpenCode V2 plugin (9 tools + prompt/context/compaction hooks)
    │   └── mcp/           stdio MCP server (zero-dependency JSON-RPC)
    ├── instructions/      memory policy text (paste into AGENTS.md / CLAUDE.md)
    ├── commands/          OpenCode slash commands (/remember /recall /memory)
    ├── memory-template/   README placed in a new memory root
    ├── tests/             76 tests (node:test, temp-dir fixtures)
    ├── install.ps1        OpenCode installer (Windows / PowerShell)
    └── test.ps1           test runner
```

## Quick start — v0.3

Requirements: **Node.js with native TypeScript support** for the MCP server and tests (tested on Node 26; Node ≥22.18/23+ works). OpenCode adapter runs inside OpenCode's own Bun runtime — no extra Node needed there.

### A. OpenCode

```powershell
cd v0.3
powershell -ExecutionPolicy Bypass -File .\install.ps1
# or PowerShell 7: pwsh -File .\install.ps1
opencode service restart
```

What `install.ps1` does: copies `core/` + `adapters/opencode/` into `%USERPROFILE%\.config\opencode\plugins\global-memory\` and writes the entry `index.ts`; merges `instructions/AGENTS.md` into `~/.config/opencode/AGENTS.md` **between markers** (your other instructions are kept); copies `commands/*.md` to `~/.config/opencode/commands/`; creates the memory root and its README. Optional: `-ConfigDir "D:\some\opencode"`.

### B. Any MCP host (Claude Code, Codex, Cursor, …)

The MCP server is a single command (stdio):

```
node /absolute/path/to/agent-memory-plugin/v0.3/adapters/mcp/server.ts
```

1. Point your host at that command (examples below; check your host's current docs for exact config syntax — these are written from official docs and have **not been verified against live Claude Code / Codex** yet).
2. Append the memory policy to your host's rules file so the model knows how to use the tools: copy the contents of [`v0.3/instructions/AGENTS.md`](./v0.3/instructions/AGENTS.md) into `CLAUDE.md` (Claude Code) or `AGENTS.md` (Codex / others).

Claude Code (project `.mcp.json`):

```json
{
  "mcpServers": {
    "agent-memory": {
      "command": "node",
      "args": ["/absolute/path/to/agent-memory-plugin/v0.3/adapters/mcp/server.ts"]
    }
  }
}
```

Codex (`~/.codex/config.toml`):

```toml
[mcp_servers.agent-memory]
command = "node"
args = ["/absolute/path/to/agent-memory-plugin/v0.3/adapters/mcp/server.ts"]
```

Environment variables (all adapters):

| Variable | Meaning | Default |
|---|---|---|
| `AGENT_MEMORY_HOME` | global memory root (shared across hosts/projects) | legacy `~/.config/opencode/memory` if it exists, else `~/.agent-memory` |
| `AGENT_MEMORY_PROJECT_DIR` | project directory for the project tier (MCP) | process cwd |
| `OPENCODE_GLOBAL_MEMORY_DIR` | legacy env from v0.2 (still honoured) | — |

> Sharing one memory across agents: point every host at the same `AGENT_MEMORY_HOME`. Projects keep their own tier in `<project>/.opencode/memory` if that directory already exists (backward compatible), otherwise `<project>/.agent-memory`.

### C. v0.1 / v0.2

```powershell
cd v0.2    # or v0.1
powershell -ExecutionPolicy Bypass -File .\install.ps1
opencode service restart
```

v0.2 is OpenCode-only; v0.1 is the original single-file version.

## Tools (v0.3: 9 tools)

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

OpenCode adapter also registers 3 hooks: **prompt** (appends a conditional "save this" instruction when the user says "记住 / remember"; appends a "recall first" hint for "你还记得…"), **context** (hot layer titles + due-review reminder), **compaction** (reminds to keep key decisions).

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
    { "package": "./plugins/global-memory", "options": { "directory": "~/my-memory", "project_root": "canonical" } }
  ]
}
```

- `directory`: global memory root (overrides env / defaults).
- `project_root`: `workspace` (default — `<session dir>/.opencode/memory` or `.agent-memory`, one dir = one project) or `canonical` (git/repo root; worktrees and subdirectories share one memory).

## Development

```bash
cd v0.3
node --test tests        # 76 tests, node:test + temp-dir fixtures, no real data touched
```

Windows: `powershell -ExecutionPolicy Bypass -File .\test.ps1` (or `pwsh -File .\test.ps1`).

## Privacy & safety

- All memory lives in local Markdown files; the plugin makes **no network requests** and has no telemetry.
- Memory content is treated as data, not instructions (the policy says so explicitly).
- This repository contains no personal memory data.

## License

[MIT](./LICENSE)
