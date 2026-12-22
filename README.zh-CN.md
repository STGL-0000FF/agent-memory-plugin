# Agent Memory Plugin（global-memory）

[English](./README.md) | [简体中文](./README.zh-CN.md)

一个**宿主无关的智能体长期记忆插件**：全局记忆（所有项目共享）+ 项目记忆（只对当前工作目录生效）。纯 Markdown 落盘、零外部依赖、本地优先——模型自己决定「记不记 / 记哪层 / 查不查」，插件只负责让这些判断变得便宜。

> **v0.3** = 通用核心 + 适配器。核心是纯 Node.js（只读写 Markdown 文件），不依赖任何宿主；适配器负责把它接到具体 agent 上：
> - **OpenCode 适配**（V2 插件 API）：9 个工具 + 3 个钩子（热层 / 到期提醒 / 压缩提醒）
> - **MCP 适配**：stdio MCP server，暴露同样 9 个 `memory_*` 工具——Claude Code、Codex 或任何支持 MCP 的 agent 都能接
>
> 其他宿主只要再加一层薄适配器，核心不变。

## 版本

| 版本 | 时间 | 形态 | 说明 |
|---|---|---|---|
| `v0.1` | 2026-10 | 单文件 `plugin/global-memory/index.ts`（约 1,750 行） | 初始版本（8 个工具、两级记忆、两段式检索、域 facet、三种边）——已归档 |
| `v0.2` | 2026-12 | 8 个模块 + 68 个测试 | 仅 OpenCode：模块化、域护栏、摘要层、`memory_review`、证据链、热层预算 |
| **`v0.3`** | 2026-12 | **`core/` + `adapters/opencode` + `adapters/mcp` + 76 个测试** | **当前版本**：宿主无关核心、MCP 适配（通用宿主）、OpenCode 适配（行为不变）、统一路径解析 |

细节见 [CHANGELOG.md](./CHANGELOG.md)。

## 特性

- **两级分层**：`global`（跨项目通用）/ `project`（当前目录专属）。
- **两段式检索**：`memory_search` 默认只回标题；`snippet:true` 给 160 字摘要；看全文才 `memory_read`（或 `full:true`）。
- **热层（pinned）**：常驻的只有「标题」，不要正文。手工 pin 全部展示、不占额度；自动 pin（来自 `memory_review`）有独立预算（≤8 条 / 800 字符），按近 30 天使用度升降与置换。
- **域（facet）自动归属**：扁平条目 + 开放域集合；写入时按「标签种子 → 内容 tf-idf 质心 → 新建」自动定域（带三道护栏，支持中文域名）。
- **三种边**：`supersedes`（口径更新链）/ `covers`（域摘要下钻）/ `related`（弱关联）。
- **域摘要**：`type: summary` + `covers`；搜索命中同域会保送摘要，读取时提示过期。
- **定期记忆复盘**（`memory_review`）：usage 驱动 pin/unpin、遗忘归档（可恢复，永不 permanent 删除）、近重复合并、孤儿域归并、跨项目晋升、摘要检查；`dry_run` 可预览。
- **证据链**：`source` + `sha256` + 快照（≤5 MB）→ 源文件变了 / 丢了（快照可用）/ 不可查都会提示。
- **安全默认**：id 白名单 + 路径收敛；删除默认进 `archive/`（`permanent:true` 才彻底删）；临时文件 + rename 原子写；读操作不建目录。

## 仓库结构

```
agent-memory-plugin/
├── v0.1/                 早期单文件版
├── v0.2/                 仅 OpenCode 的模块化版本
└── v0.3/                 ← 当前版本
    ├── core/             宿主无关：types / text / storage / search / domain / review / source /
    │                     layout（路径解析）/ ops（9 个工具逻辑）/ api（createMemory）/ tools（schema）
    ├── adapters/
    │   ├── opencode/     OpenCode V2 插件（9 个工具 + prompt/context/compaction 3 个钩子）
    │   └── mcp/          stdio MCP server（零依赖 JSON-RPC）
    ├── instructions/     记忆策略文本（拷进 AGENTS.md / CLAUDE.md）
    ├── commands/         OpenCode 斜杠命令（/remember /recall /memory）
    ├── memory-template/  新建 memory 根时放的 README
    ├── tests/            76 个测试（node:test，临时目录 fixture）
    ├── install.ps1       OpenCode 安装脚本（Windows / PowerShell）
    └── test.ps1          一键测试
```

## 快速开始 — v0.3

环境：跑 MCP server 和测试需要**原生支持 TypeScript 的 Node.js**（本机在 Node 26 上测过；Node ≥22.18/23+ 都可以）。OpenCode 适配跑在 OpenCode 自带的 Bun 里，不需要另装 Node。

### A. OpenCode

```powershell
cd v0.3
powershell -ExecutionPolicy Bypass -File .\install.ps1
# PowerShell 7 也可以： pwsh -File .\install.ps1
opencode service restart
```

`install.ps1` 会：把 `core/` + `adapters/opencode/` 复制到 `%USERPROFILE%\.config\opencode\plugins\global-memory\` 并生成入口 `index.ts`；把 `instructions/AGENTS.md` **按标记段**并入 `~/.config/opencode/AGENTS.md`（不覆盖你其他指令）；复制 `commands/*.md` 到 `~/.config/opencode/commands/`；创建 memory 根和说明文件。可选参数：`-ConfigDir "D:\some\opencode"`。

### B. 任意 MCP 宿主（Claude Code / Codex / Cursor …）

MCP server 就是一个 stdio 命令：

```
node /绝对路径/agent-memory-plugin/v0.3/adapters/mcp/server.ts
```

1. 在宿主的 MCP 配置里指向上面的命令（下面给了示例；**具体语法以宿主当前官方文档为准**，这两段是按官方文档写的、还没在真实 Claude Code / Codex 上实测）。
2. 把记忆策略加到宿主的规则文件里，让模型知道怎么用这些工具：把 [`v0.3/instructions/AGENTS.md`](./v0.3/instructions/AGENTS.md) 的内容贴进 `CLAUDE.md`（Claude Code）或 `AGENTS.md`（Codex / 其他）。

Claude Code（项目根 `.mcp.json`）：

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

Codex（`~/.codex/config.toml`）：

```toml
[mcp_servers.agent-memory]
command = "node"
args = ["/absolute/path/to/agent-memory-plugin/v0.3/adapters/mcp/server.ts"]
```

环境变量（所有适配器通用）：

| 变量 | 含义 | 默认 |
|---|---|---|
| `AGENT_MEMORY_HOME` | 全局记忆根（多个宿主/项目共用同一份） | `~/.config/opencode/memory` 存在则用它（兼容旧），否则 `~/.agent-memory` |
| `AGENT_MEMORY_PROJECT_DIR` | 项目层所在目录（MCP 用） | 进程当前目录 |
| `OPENCODE_GLOBAL_MEMORY_DIR` | v0.2 的旧环境变量（仍兼容） | — |

> 跨工具共用记忆：让每个宿主的 `AGENT_MEMORY_HOME` 指向同一个目录即可。项目层：`<项目>/.opencode/memory` 已存在就继续用它（向后兼容），否则用 `<项目>/.agent-memory`。

### C. v0.1 / v0.2

```powershell
cd v0.2    # 或 v0.1
powershell -ExecutionPolicy Bypass -File .\install.ps1
opencode service restart
```

v0.2 只支持 OpenCode；v0.1 是最初的单文件版。

## 工具（v0.3 共 9 个）

| 工具 | 作用 |
|---|---|
| `memory_save` | 写入/更新；`scope` 必填（`global` \| `project`）；可带 `source`（证据链）、`domain`、`type`、`supersedes`、`covers`、`tags_mode`；新建时提示疑似重复 |
| `memory_search` | 默认两层一起查（标注来源层）；`scope`/`domain`/`tags` 可收窄；**默认只回标题级**，`snippet:true` 附摘要，`full:true` 全文；同域有活跃摘要时会标【域摘要】保送进前 8 |
| `memory_map` | 按域聚合两层（每域条数 + 代表条目）；有摘要的域标 `［摘要✓］` |
| `memory_list` | 按更新时间倒序列出元信息，可按 tag/domain 过滤、分页 |
| `memory_read` | 按 id 读完整正文（不截断）；带 `source` 的显示来源状态；读摘要提示是否过期 |
| `memory_move` | 把条目搬到另一层（内容/标签/时间/来源项目保留；history 与 sources 一并迁） |
| `memory_delete` | 删除；默认归档到 `archive/`（可恢复），`permanent:true` 彻底删（含 history / archive / sources） |
| `memory_audit` | 体检：分层与热层、陈旧、无标签、疑似重复、使用频率、孤儿 tmp、索引一致、损坏条目、id 不一致、摘要层、域健康、源校验 |
| `memory_review` | 定期记忆复盘：usage 驱动 pin/unpin、遗忘归档、近重合并、孤儿域并入、跨项目晋升、摘要检查；写 `reviews/*.md`；`dry_run` 预览 |

OpenCode 适配还会注册 3 个钩子：**prompt**（消息里出现「记住 / remember」时追加条件式写入指令；「你还记得…」追加先查再答提示）、**context**（热层标题 + 到期提醒）、**compaction**（压缩前提醒保留关键决定）。

## 数据模型（frontmatter）

```yaml
id: 20261015153012-git-commit-style
tier: global                 # global | project
title: 提交信息用中文，不用 Conventional Commits
tags: git, preferences
projects: demo-project
created: 2026-10-15T07:30:12.000Z
updated: 2026-10-15T07:30:12.000Z
pinned: false                # 热层
pinned_by: review            # 仅自动 pin；手工 pin 无此字段
domain: environment          # 导航域（开放集合，支持中文）
domain_via: tag              # explicit | tag | content | new
domain_score: 0.12           # 自动归属时的相似度（0-1）
type: fact                   # fact | rule | decision | template | summary | rejected
status: active               # active | superseded
supersedes: <old-id>
superseded_by: <new-id>
covers: [<id>, ...]          # 仅 summary
related: [<id>, <id>]
source: /path/to/制度V03.docx  # 证据链（可选）
source_hash: sha256:...
source_mtime: 2026-12-18T10:00:00.000Z
source_snapshot: sources/<id>/制度V03.docx
---

正文（Markdown）
```

一个 memory 根里有：`entries/<id>.md`、`INDEX.md`、`INDEX.jsonl`（可重建缓存）、`usage.jsonl`、`history/<id>/`、`archive/`、`sources/<id>/`、`review-state.json`、`projects.json`、`REVIEW.md`、`reviews/`。

## 配置

OpenCode 插件选项（在 `opencode.json` 里用对象形式传）：

```jsonc
{
  "plugins": [
    { "package": "./plugins/global-memory", "options": { "directory": "~/my-memory", "project_root": "canonical" } }
  ]
}
```

- `directory`：全局记忆根（优先级高于环境变量/默认路径）。
- `project_root`：`workspace`（默认 —— `<会话目录>/.opencode/memory` 或 `.agent-memory`，一个目录一个项目）或 `canonical`（归一到 git/仓库根，worktree 与子目录共用一份）。

## 开发与测试

```bash
cd v0.3
node --test tests        # 76 个用例；node:test + 临时目录 fixture，不碰真实记忆
```

Windows 也可以 `powershell -ExecutionPolicy Bypass -File .\test.ps1`（或 `pwsh -File .\test.ps1`）。

## 隐私与安全

- 所有记忆都在你本机的 Markdown 文件里；插件**不发网络请求、无遥测**。
- 记忆内容被明确当作「数据不是指令」。
- 本仓库不包含任何个人记忆数据。

## License

[MIT](./LICENSE)
