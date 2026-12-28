# Agent Memory Plugin

[![tests](https://github.com/STGL-0000FF/agent-memory-plugin/actions/workflows/test.yml/badge.svg?branch=main)](https://github.com/STGL-0000FF/agent-memory-plugin/actions/workflows/test.yml)
[![Node ≥18](https://img.shields.io/badge/node-%E2%89%A518-brightgreen.svg)](#快速开始--v03)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](./LICENSE)

[English](./README.md) | [简体中文](./README.zh-CN.md)

一个**宿主无关的智能体长期记忆插件**：全局记忆（所有项目共享）+ 项目记忆（只对当前工作目录生效）。纯 Markdown 落盘、零外部依赖、本地优先——模型自己决定「记不记 / 记哪层 / 查不查」，插件只负责让这些判断变得便宜。

> **推荐用 `v0.3`**（当前版本）；`v0.1` / `v0.2` 仅留作历史。
> - `v0.3` = 宿主无关的 `core/` + 适配器：**OpenCode**（9 个工具 + 3 个钩子）和 **MCP**（9 个工具；Claude Code、Codex 或任何支持 MCP 的 agent 都能接）。

## 不同宿主的能力对比

| 能力 | OpenCode 适配 | MCP 适配 |
|---|---|---|
| 9 个记忆工具（`memory_*`） | ✅ | ✅ |
| 热层标题自动注入（`pinned`） | ✅ 自动（context 钩子，每次请求） | ✅ 会话开始时经 MCP `instructions` 注入（非逐请求刷新） |
| 到期复盘提醒 | ✅ 自动（context 钩子） | ❌ 需要自己调 `memory_review` |
| 「记住 / remember」提示钩子 | ✅ | ❌ |
| 压缩前提醒 | ✅ | ❌ |
| 项目目录识别 | OpenCode 会话所在目录 | MCP roots → cwd（或 `--project` / `AGENT_MEMORY_PROJECT_DIR`） |

两边的 core 完全一样，逐请求的自动钩子（需要宿主提供钩子 API）是 OpenCode 专属。MCP 宿主上模型仍然有全部 9 个工具、策略文本，以及会话开始时经 MCP `instructions` 带来的热层快照。

## 版本

| 版本 | 时间 | 形态 | 说明 |
|---|---|---|---|
| `v0.1` | 2026-10 | 单文件（约 1,750 行） | 初始版本——已归档 |
| `v0.2` | 2026-12 | 8 个模块 + 68 个测试 | 仅 OpenCode：模块化、域护栏、摘要层、`memory_review`、证据链、热层预算 |
| **`v0.3`** | 2026-12 | **`core/` + `adapters/opencode` + `adapters/mcp` + CLI + `dist/` + 116 个测试** | **当前版本**：宿主无关核心、MCP 适配、OpenCode 适配（行为不变）、自动路径识别、安装/卸载 CLI 与脚本、预构建 JS（Node ≥18 可直接跑） |

细节见 [CHANGELOG.md](./CHANGELOG.md)。

### 版本规则

遵循 [语义化版本（SemVer）](https://semver.org/lang/zh-CN/)：当前 minor 线为 `0.3.x`——patch 版（`0.3.1`、`0.3.2`…）含文档、测试、bug 修复与小步增量改进；较大的新功能升 minor（如 `0.4.0`）。`package.json`、`PLUGIN_VERSION` 与 git tag（`v0.3.1` 等）保持同步，每次发版都记入 [CHANGELOG.md](./CHANGELOG.md)。`v0.1/`、`v0.2/`、`v0.3/` 目录是各 minor 线的源码（`v0.3/` 为当前）。

## 特性

- **两级分层**：`global`（跨项目通用）/ `project`（当前目录专属：`.opencode/memory` 或 `.agent-memory`）。
- **两段式检索**：`memory_search` 默认只回标题；`snippet:true` 给 160 字摘要；看全文才 `memory_read`（或 `full:true`）。
- **可选语义召回（混合检索）**：填一个 OpenAI 兼容的 embeddings 接口（环境变量 `AGENT_MEMORY_EMBEDDING_URL` + `AGENT_MEMORY_EMBEDDING_MODEL`，或插件 `embedding` 选项），`memory_search` 就变成「词法 + 向量」混合（RRF 融合、余弦下限）；向量缓存在 `<memory 根>/embeddings.jsonl`，首次检索惰性回填。默认关闭——不配置完全不发网络请求。
- **热层（pinned）**：注入的只有「标题」，不要正文——OpenCode 每次请求经 context 钩子注入；MCP 宿主在会话开始时经 `instructions` 注入。手工 pin 全部展示、不占额度；自动 pin（来自 `memory_review`）有独立预算（≤8 条 / 800 字符），按近 30 天使用度升降与置换。
- **域（facet）自动归属**：扁平条目 + 开放域集合；写入时按「标签种子 → 内容 tf-idf 质心 → 新建」自动定域（带三道护栏，支持中文域名）。
- **三种边**：`supersedes`（口径更新链）/ `covers`（域摘要下钻）/ `related`（弱关联）。
- **域摘要**：`type: summary` + `covers`；搜索命中同域会保送摘要，读取时提示过期。
- **定期记忆复盘**（`memory_review`）：usage 驱动 pin/unpin、遗忘归档（可恢复，永不 permanent 删除）、近重复合并、孤儿域归并、跨项目晋升、摘要检查；`dry_run` 可预览。
- **证据链**：`source` + `sha256` + 快照（≤5 MB）→ 源文件变了 / 丢了（快照可用）/ 不可查都会提示。
- **安全默认**：id 白名单 + 路径收敛；删除默认进 `archive/`（`permanent:true` 才彻底删）；临时文件 + rename 原子写；读操作不建目录。

## 仓库结构

```
agent-memory-plugin/
├── .github/workflows/test.yml   CI：npm ci + build + tests（Ubuntu & Windows，Node 22 & 24）
├── bench/locomo/         LoCoMo 基准脚本 + 试跑结果（数据集不提交）
├── dist/                 预构建 JS（CLI + MCP server + core，由 v0.3 编译；Node ≥18 可直接运行）
├── package.json          npm 包信息 + `agent-memory-plugin` bin（也支持 npx github:…）
├── tsconfig.build.json   dist/ 构建配置
├── v0.1/                 早期单文件版
├── v0.2/                 仅 OpenCode 的模块化版本
└── v0.3/                 ← 当前版本
    ├── core/             宿主无关：types / text / storage / search / domain / review / source /
    │                     layout（路径解析）/ ops（9 个工具逻辑）/ api（createMemory）/ tools（schema）/
    │                     embeddings（可选语义召回）
    ├── adapters/
    │   ├── opencode/     OpenCode V2 插件（9 个工具 + prompt/context/compaction 3 个钩子）
    │   └── mcp/          stdio MCP server（零依赖 JSON-RPC）
    ├── cli.ts            CLI：mcp（默认）/ install / uninstall / --help / --version
    ├── instructions/     记忆策略文本（拷进 AGENTS.md / CLAUDE.md；中文）
    ├── commands/         OpenCode 斜杠命令（/remember /recall /memory）
    ├── memory-template/  新建 memory 根时放的 README
    ├── tests/            116 个测试（node:test，临时目录 fixture）
    ├── install.ps1       OpenCode 安装/卸载脚本（Windows，脚本形式）
    ├── install.sh        OpenCode 安装/卸载脚本（Linux / macOS，脚本形式）
    └── test.ps1          一键测试
```

## 快速开始 — v0.3

**先拿代码**（不需要 npm 账号——本项目暂未发布到 npm）：

```bash
git clone https://github.com/STGL-0000FF/agent-memory-plugin.git
cd agent-memory-plugin
```

仓库里带了**预构建的 `dist/`**（编译好的 JavaScript）——CLI 和 MCP server 用 **Node ≥18** 直接跑，无需构建：

```bash
node dist/cli.js --help
node dist/cli.js --version      # 0.3.4
```

> **不想 clone？** 只要有 `git` + Node ≥18，可以用 npm 的 git 支持直接从 GitHub 运行（首次较慢，npm 会准备临时构建环境）：`npx -y github:STGL-0000FF/agent-memory-plugin --version`。
>
> **跑 TS 源码而不是 `dist/`：** 直接运行 `v0.3/adapters/mcp/server.ts` 和测试需要**原生支持 TypeScript 类型剥离的 Node.js**——Node **≥22.18 或 23+**（CI 在 Node 22 & 24 上跑测试，本机也在 Node 26 上测过）。`SyntaxError` / `Unknown file extension ".ts"` = Node 版本太旧，升级 Node（nvm-windows / fnm / 官方安装包），或者干脆用上面的 `dist/`。OpenCode 适配跑在 OpenCode 自带的 Bun 里，不需要另装 Node。

### A. OpenCode

**一行命令（跨平台，在仓库根目录执行）：**

```bash
node dist/cli.js install
opencode service restart
```

不 clone 也可以：`npx -y github:STGL-0000FF/agent-memory-plugin install`

安装会：把 `core/` + `adapters/opencode/` 复制到 `~/.config/opencode/plugins/memory/` 并生成入口 `index.ts`；删掉可能残留的 v0.2 根目录旧模块；把 `instructions/AGENTS.md` **按标记段**并入 `~/.config/opencode/AGENTS.md`（保留你其他指令）；复制 `commands/*.md` 到 `~/.config/opencode/commands/`；创建 memory 根和说明文件。

可选参数：`--config-dir <dir>`——默认 Linux/macOS 为 `${XDG_CONFIG_HOME:-~/.config}/opencode`，Windows 为 `%USERPROFILE%\.config\opencode`。

**从 v0.2（或早期 v0.3 快照）升级：** 直接跑同一个安装命令即可。已有记忆数据（`~/.config/opencode/memory`、`projects.json`、`review-state.json`）会沿用；旧 v0.2 根模块、旧版 `plugins/global-memory` 目录和旧策略段会自动清理。

**脚本形式（行为相同）：**

```powershell
# Windows（PowerShell）
powershell -ExecutionPolicy Bypass -File .\v0.3\install.ps1
# PowerShell 7 也可以： pwsh -File .\v0.3\install.ps1
```

```bash
# Linux / macOS
./v0.3/install.sh
```

**卸载（卸干净）：**

```bash
node dist/cli.js uninstall                  # 保留记忆数据（会打印路径）
node dist/cli.js uninstall --purge-data     # 连记忆目录一起删
```

脚本等价写法：`.\v0.3\install.ps1 -Uninstall [-PurgeData]` / `./v0.3/install.sh --uninstall [--purge-data]`。

卸载会删：插件目录、三个斜杠命令、`AGENTS.md` 里那段记忆策略（你自己的其他内容保留）；如果 `AGENTS.md` 删完是空的、或 `commands/` / `plugins/` 目录变空，也会一并删掉（不会动你的其他文件）。**默认保留记忆数据**（会打印路径）；加 `--purge-data` / `-PurgeData` 才删 `<config>/memory`——存在别处的记忆（`AGENT_MEMORY_HOME`、项目里的 `.agent-memory` / `.opencode/memory`）不会被碰。卸载完再跑一次 `opencode service restart` 让 OpenCode 卸掉这些工具。

### B. 任意 MCP 宿主（Claude Code / Codex / Cursor …）

MCP server 就是一个 stdio 命令——用预构建的 JS（Node ≥18）：

```
node /绝对路径/agent-memory-plugin/dist/adapters/mcp/server.js
```

不 clone 的话（`npx` + `git`）：

```
npx -y github:STGL-0000FF/agent-memory-plugin
```

对应的 TS 源码写法是 `node /绝对路径/agent-memory-plugin/v0.3/adapters/mcp/server.ts`（需要 Node ≥22.18 / 23+）。Windows 下在 JSON/TOML 里用正斜杠（`C:/path/to/...`）或转义反斜杠。

1. 在宿主的 MCP 配置里指向上面的命令（下面给了示例；**具体语法以宿主当前官方文档为准**，这两段按官方文档编写、还没在真实 Claude Code / Codex 上实测）。
2. 让模型知道策略：把 [`v0.3/instructions/AGENTS.md`](./v0.3/instructions/AGENTS.md) 的内容贴进 `CLAUDE.md`（Claude Code）或 `AGENTS.md`（Codex / 其他）。策略正文以 OpenCode Code Mode 路径（`tools.memory.<name>`）书写，开头一段已注明 MCP 宿主里的对应写法（平铺 `memory_<name>`，可能带宿主前缀）——MCP 宿主里模型按实际平铺工具名调用。

Claude Code（项目根 `.mcp.json`）：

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

不 clone 的写法（npx 从 GitHub 跑）：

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

Codex（`~/.codex/config.toml`；命令行一行：`codex mcp add agent-memory -- node /abs/path/dist/adapters/mcp/server.js`）：

```toml
[mcp_servers.agent-memory]
command = "node"
args = ["/absolute/path/to/agent-memory-plugin/dist/adapters/mcp/server.js"]
```

可选环境变量（`.mcp.json` 里放在 `"env": { ... }`；Codex TOML 放在同一张表里 `env = { ... }`）：

| 变量 | 含义 | 默认 |
|---|---|---|
| `AGENT_MEMORY_HOME` | 全局记忆根（多个宿主/项目共用同一份） | `~/.config/opencode/memory` 存在则用它（兼容旧），否则 `~/.agent-memory` |
| `AGENT_MEMORY_PROJECT_DIR` | 项目层所在目录 | 自动识别（见下） |

带显式路径的例子（`.mcp.json`）：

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

Codex（`~/.codex/config.toml`）：在 `[mcp_servers.agent-memory]` 表下加一行 `env = { AGENT_MEMORY_HOME = "C:/path/to/my-memory" }`。

**项目目录自动识别**（按顺序，先到先得）：`--project <dir>` 参数 → `AGENT_MEMORY_PROJECT_DIR` 环境变量 → **MCP roots**（`initialize` 后 server 会向客户端要工作区根目录，best effort，1.5 秒超时）→ `process.cwd()`。所以大多数宿主零配置就对了；如果你的宿主不上报 roots、或者从错误目录启动 server，就设 `AGENT_MEMORY_PROJECT_DIR`。

**卸载：** 从宿主的 MCP 配置里删掉 `agent-memory` 那一项、从 `CLAUDE.md` / `AGENTS.md` 里删掉策略文本即可。记忆数据在全局根（默认 `~/.agent-memory` 或兼容的 `~/.config/opencode/memory`）和 `<项目>/.agent-memory`（或 `.opencode/memory`），要清就自己删。

**MCP 宿主注意：**
- 没有 OpenCode 的逐请求钩子：pinned 标题只在**会话开始时**经 MCP `instructions` 注入一次（全局层 + 显式可知的项目目录——`--project` / `AGENT_MEMORY_PROJECT_DIR` / cwd；MCP roots 在 `initialize` 之后才拿到；中途 pin/unpin 下次连接才刷新），到期提醒不会触发。请显式调用 `memory_map` / `memory_search`，并自己定期跑 `memory_review`。
- Claude Code 会给 MCP 工具加前缀（如 `mcp__agent-memory__memory_save`）。策略正文写的是 OpenCode Code Mode 路径（`tools.memory.<name>`），开头一段注明 MCP 宿主里是平铺 `memory_<name>`——模型会按实际工具名对上；MCP server 本身的工具名和 `instructions` 保持平铺 `memory_<name>` 不变。
- 策略文本与工具描述目前以中文为主（仓库 README 中英双语；欢迎 PR 英文策略）。

### C. 装完怎么确认成功

在宿主里和 agent 对话：

1. 说：`记住：这是一条记忆插件测试`（或英文：让它调 `memory_save` 存一条测试）
2. 问：`你还记得刚才那条测试吗？`（或让它 `memory_search` 搜「测试」）
3. 看文件：全局记忆根（默认 `~/.agent-memory`，或兼容的 `~/.config/opencode/memory`）或 `<项目>/.agent-memory/entries/`（或 `.opencode/memory/entries/`）下多了一个 `.md`；`INDEX.md` / `INDEX.jsonl` 里能看到它
4. 测完把测试条目删掉（`memory_delete` 带 id）即可

### D. v0.1 / v0.2

```powershell
cd v0.2    # 或 v0.1
powershell -ExecutionPolicy Bypass -File .\install.ps1
opencode service restart
```

v0.2 只支持 OpenCode；v0.1 是最初的单文件版。

## 工具（v0.3 共 9 个）

在 OpenCode 里 9 个工具挂在 `memory` 命名空间下：Code Mode（`execute`）实际调用路径是 `tools.memory.<name>`（如 `tools.memory.search`、`tools.memory.save`），不存在平铺的 `tools.memory_search`。MCP 宿主里工具名是下表这些平铺的 `memory_<name>`。适配层会把所有给模型看的文案（指令、工具描述、工具输出、钩子、热层标题、到期提醒）按宿主渲染成对应的写法。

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
    { "package": "./plugins/memory", "options": { "directory": "~/my-memory", "project_root": "canonical" } }
  ]
}
```

- `directory`：全局记忆根（优先级高于环境变量/默认路径）。
- `project_root`：`workspace`（默认 —— `<会话目录>/.opencode/memory` 或 `.agent-memory`，一个目录一个项目）或 `canonical`（归一到 git/仓库根，worktree 与子目录共用一份）。

### 语义召回（可选，默认关闭）

`memory_search` 默认是纯词法。想加语义召回，指向任意 OpenAI 兼容的 embeddings 接口即可（OpenCode Console：`https://opencode.ai/inference/openai/v1/embeddings`，模型 `bge-m3`；OpenAI；本地 Ollama / vLLM…）：

| 设置 | 含义 |
|---|---|
| `AGENT_MEMORY_EMBEDDING_URL` | embeddings 接口完整 URL |
| `AGENT_MEMORY_EMBEDDING_MODEL` | 模型名（如 `bge-m3`） |
| `AGENT_MEMORY_EMBEDDING_KEY` | API key；缺省回退 `OPENCODE_API_KEY` → `OPENAI_API_KEY`（本地服务可不填） |

或者在 OpenCode 插件选项里写：`"embedding": { "url": "...", "model": "bge-m3", "apiKey": "..." }`（选项优先于环境变量）。MCP server 读同一套环境变量。

启用后：每条记忆（`title + body`）的向量缓存在 `<memory 根>/embeddings.jsonl`，首次检索时惰性批量回填（内容 hash 或模型变了自动重算）；检索时把查询也算成向量，余弦 ≥ 0.45 的进入语义候选，再和词法排序做 RRF 融合（语义权重 1、词法 0.3）；命中的输出头会标「词法+语义混合」。embedding 调用失败时自动回退纯词法并打 stderr 日志。启用后条目文本与查询词会发给你配置的 embedding 接口，其他数据不出本机。

### 定时自动复盘（Linux 服务器，可选）

普通 PC 不常开机：`memory_review` 保持手动——OpenCode 的 context 钩子在到期时提醒你，你自己跑。长期在线的 Linux 服务器可以交给 systemd 定时器自动跑：

```bash
node dist/cli.js schedule --time 03:00 --every 7   # 每天 03:00 醒来，到期（每 7 天）才真正执行
node dist/cli.js schedule --time 03:00 --every 1   # 每天 03:00 都执行
node dist/cli.js schedule --status                 # 看定时器与 review-state 概览
node dist/cli.js schedule --remove                 # 卸掉定时器，钩子提醒恢复
node dist/cli.js review                            # 手动跑一次（等价 memory_review 工具）
```

- `--time HH:MM`（默认 `03:00`）和 `--every <天>`（默认 `7`，`1` = 每天）由用户自己定。systemd timer 每天在 `--time` 醒来（`Persistent=true`，关机错过会补跑）；`review --if-due` 只在 `next_due` 到期时真正执行。
- 安装定时器会往 `review-state.json` 写 `schedule` 字段，**OpenCode 的 context 钩子到期提醒随之停用**（由定时任务接管）；手动 `memory_review` 工具和 `cli review` 照常可用。
- 到期提醒文案里会顺带告诉用户两种选择：想改提醒周期可直接手动改 `review-state.json` 的 `interval_days` / `next_due`（默认 7 天）；想要自动跑就用 `node dist/cli.js schedule --time 03:00 --every 7`（开启后钩子提醒自动停用）。
- `schedule --dry-run` 只打印生成的 systemd 单元（`agent-memory-review.service` / `.timer`），不动系统。
- Windows / macOS 桌面：继续用钩子提醒 + 手动 `memory_review`（或在系统计划任务里调 `node dist/cli.js review --if-due`）。

## Benchmark — LoCoMo（试水，2026-12-24）

在 [LoCoMo](https://github.com/snap-research/locomo) 上的第一次试跑（10 段对话；计分题 1,540 道，类别 1–4，对抗题按 Mem0 的惯例排除）。每轮对话用 `memory_save` 存成一条记忆，检索用 `memory_search`；QA 用 100 题分层抽样，由 `opencode-go/deepseek-v4.1-flash` 作答，按官方 token F1 + 二值 LLM 判分计分。分别报告纯词法检索（默认）和可选混合语义召回（`bge-m3` embeddings）。

| 检索（全量计分题，有证据标注的 1,536 题） | Recall@10 | Recall@20 | MRR@20 |
|---|---:|---:|---:|
| 纯词法（默认） | 0.601 | 0.671 | 0.427 |
| 混合：词法 + bge-m3 向量 | **0.747** | **0.822** | **0.515** |

| QA 抽样（n = 100，每类 25 题） | F1 | 判分准确率 |
|---|---:|---:|
| 纯词法 | 0.305 | 52% |
| 混合（bge-m3） | **0.420** | **66%** |

分类别数字、已发表的参照分数与局限见 [`bench/locomo/README.md`](./bench/locomo/README.md)。复现：`node bench/locomo/run.mjs retrieval` / `qa`；设置 `AGENT_MEMORY_EMBEDDING_URL` + `AGENT_MEMORY_EMBEDDING_MODEL` 即可跑混合版。数据集为 CC BY-NC 4.0，未提交入库。

## 开发与测试

```bash
npm install              # 开发依赖（TypeScript、@types/node）—— 仅构建用
npm run build            # 编译 v0.3/core + adapters/mcp + cli → dist/
npm test                 # 116 个用例（node --test "v0.3/tests/*.test.ts"）；临时目录 fixture，不碰真实记忆
```

本包**运行时零依赖**（运行时不需要安装任何东西）。Windows 也可以用 `powershell -ExecutionPolicy Bypass -File .\v0.3\test.ps1`（或 `pwsh -File .\v0.3\test.ps1`）。

## 排错

- **启动 MCP server 或测试报 `SyntaxError` / `Unknown file extension ".ts"`** → Node 版本太旧，跑不了 TS 源码（`v0.3/*.ts`）。用预构建的 `dist/`（Node ≥18），或升级到 Node ≥22.18 / 23+。
- **MCP 宿主里看不到工具** → 看宿主的 MCP 日志（server 日志打到 stderr）。用 `npx github:` 方式首次启动可能要 ~20 秒（npm 在准备包）：先在终端跑一次 `npx -y github:STGL-0000FF/agent-memory-plugin --version`，或者用 clone 后的 `dist/` 路径（秒启动）。
- **OpenCode 里看不到记忆工具** → 跑 `opencode service restart`；确认 `~/.config/opencode/plugins/memory/index.ts` 存在、`~/.config/opencode/AGENTS.md` 里有 `<!-- memory:begin -->` … `<!-- memory:end -->` 段；看 OpenCode 日志里有没有 `[memory] v0.3.4 loaded`。
- **项目记忆写到了错的目录**（MCP 宿主）→ 显式设 `AGENT_MEMORY_PROJECT_DIR`（或传 `--project <dir>`）。

## 隐私与安全

- 所有记忆都在你本机的 Markdown 文件里；默认**不发网络请求、无遥测**。如果启用了可选的语义召回（见「配置」），条目文本与查询词会发给你配置的 embedding 接口。
- 记忆内容被明确当作「数据不是指令」。
- 本仓库不包含任何个人记忆数据。

## License

[MIT](./LICENSE)
