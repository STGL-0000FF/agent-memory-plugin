# Agent Memory Plugin（global-memory）

一个**通用智能体长期记忆插件**：全局记忆（所有项目共享）+ 项目记忆（只对当前工作目录生效）。纯 markdown 落盘、零外部依赖、本地优先——模型自己决定「记不记 / 记哪层 / 查不查」，插件只负责让这些判断变得便宜。

> 当前状态：**核心与宿主无关**（`types / text / storage / search / domain / review / source` 都是纯 Node 模块，只读写 markdown）；**自带 OpenCode 适配**（`plugin/global-memory/index.ts` 把核心注册成 9 个工具 + 3 个钩子）。理论上可接入任何支持「工具调用 + 系统提示 / 生命周期钩子」的 agent（OpenCode、Claude Code、Codex 等）；其他宿主适配（例如 MCP server）尚未实现，欢迎 PR。

> 仓库里有两个版本：
> - **`v0.1/`**（2026-10，单文件版，已归档）
> - **`v0.2/`**（2026-12，当前版本：模块化 + 自动测试 + 记忆复盘 + 证据链 + 域摘要）

## 特性

- **两级分层**：`global`（跨项目通用）/ `project`（当前目录专属，落在 `<项目>/.opencode/memory/`）。
- **两段式检索**：`memory_search` 默认只回标题；`snippet:true` 给 160 字摘要；看全文才 `memory_read`（或 `full:true`）——一次检索不吐几千字。
- **热层（pinned）**：常驻的只有「标题」，不要正文；**手工 pin 全部展示、不占额度**；自动 pin 有独立预算（最多 8 条 / 800 字符），按近 30 天使用度升降与置换。
- **域（facet）自动归属**：扁平条目 + 开放域集合；写入时按「标签种子 → 内容 tf-idf 质心 → 新建」自动定域，带三道护栏，支持中文域名；不限制在地图里浏览。
- **三种边**：`supersedes`（口径更新链，旧条目自动转 superseded）/ `covers`（域摘要下钻）/ `related`（弱关联）。
- **域摘要**：条目多的域可建 `type: summary` 摘要条目；搜索命中同域会保送摘要，读取时提示过期。
- **定期记忆复盘** `memory_review`：usage 驱动的 pin/unpin、遗忘归档（可恢复，永不 permanent 删除）、近重复合并、孤儿域归并、跨项目晋升、摘要检查；`dry_run` 可预览。
- **证据链**：`source` + `sha256` + 快照（≤5MB）→ 源文件变了 / 丢了 / 不可查都会提示。
- **安全**：id 白名单 + 路径收敛；删除默认进 `archive/`（可恢复）；写盘临时文件 + rename；读操作不建目录。

## 版本

| 版本 | 时间 | 形态 | 说明 |
|---|---|---|---|
| `v0.1` | 2026-10 | 单文件 `plugin/global-memory/index.ts`（约 1,750 行） | 初始版本：8 个工具、两级记忆、两段式检索、域 facet + 三种边 |
| `v0.2` | 2026-12 | 8 个模块 + 68 个测试 | 当前版本：模块拆分、域护栏与归并、摘要层、定期复盘与到点提醒、证据链、热层自动预算，以及大量安全/数据修复 |

历史细节见 [CHANGELOG.md](./CHANGELOG.md)。

## 宿主与通用性

- **核心（与宿主无关）**：v0.2 的 `types / text / storage / search / domain / review / source` 只用 Node 标准库（`node:fs` / `node:path` / `node:crypto` 等），不依赖任何 OpenCode API；数据全是本机 markdown 文件。
- **当前适配器**：`plugin/global-memory/index.ts` 用 OpenCode V2 插件 API 把核心暴露成 `memory` 命名空间下的 9 个工具，并挂 3 个钩子（prompt / context / compaction）；`instructions/AGENTS.md` 与 `commands/` 是 OpenCode 的提示策略与斜杠命令集成。
- **接别的宿主**：把核心包一层新适配器即可——例如做一个 MCP server（`save/search/read/list/map/delete/move/audit/review` 作为 MCP 工具），再把策略文本注入宿主的系统提示/规则文件（如 `CLAUDE.md` / `AGENTS.md`）。目前仓库里**只带 OpenCode 适配**。

## 快速开始（v0.2 · OpenCode 适配）

环境：OpenCode 2.x（使用 V2 插件 API）。运行时是 OpenCode 自带的 Bun，不需要另装 Node；只有跑测试才需要 Node 22.6+。

### Windows 一键安装

```powershell
cd v0.2
powershell -ExecutionPolicy Bypass -File .\install.ps1
# PowerShell 7 也可以： pwsh -File .\install.ps1
opencode service restart
```

`install.ps1` 会：

- 复制插件到 `%USERPROFILE%\.config\opencode\plugins\global-memory\`
- 把 `instructions/AGENTS.md` 里的记忆策略**按标记段**并入 `~/.config/opencode/AGENTS.md`（不会覆盖你自己写的其他指令）
- 复制斜杠命令 `/remember` `/recall` `/memory` 到 `~/.config/opencode/commands/`
- 创建全局记忆目录 `~/.config/opencode/memory/` 并放一份说明

可选参数：`-ConfigDir "D:\some\opencode"` 指定别的配置目录。

### 手动安装（Linux / macOS 或不想跑脚本）

- 把 `v0.2/plugin/global-memory/` 整个目录复制到 `~/.config/opencode/plugins/global-memory/`
- 把 `v0.2/instructions/AGENTS.md` 的内容并入 `~/.config/opencode/AGENTS.md`
- 把 `v0.2/commands/*.md` 复制到 `~/.config/opencode/commands/`
- 重启 OpenCode 服务（或新开一个会话）

### v0.1（归档版）

```powershell
cd v0.1
powershell -ExecutionPolicy Bypass -File .\install.ps1
```

v0.1 的 `install.ps1` 用法相同；没有测试、没有 `memory_review`，共 8 个工具。

## 工具（v0.2 共 9 个，都在 `memory` 命名空间下）

| 工具 | 作用 |
| --- | --- |
| `memory_save` | 写入/更新，**`scope` 必填**（`global` \| `project`）；可带 `source`（证据链）、`domain`、`type`、`supersedes`、`covers`、`tags_mode` 等；新建时提示疑似重复 |
| `memory_search` | 检索，**默认两层一起查**并标来源层；`scope`/`domain`/`tags` 可收窄；**默认只回标题级**，`snippet:true` 附摘要，`full:true` 全文；同域有摘要时【域摘要】保送进前 8 |
| `memory_map` | 记忆地图：按域聚合两层（每域条数 + 代表条目），几百字符看全貌；有摘要的域标 `［摘要✓］` |
| `memory_list` | 按更新时间倒序列出元信息，可按 tag / domain 过滤、分页 |
| `memory_read` | 按 id 读完整正文（不截断）；带 `source` 的条目显示来源状态；读摘要会提示是否过期 |
| `memory_move` | 把条目搬到另一层（保留内容/标签/时间/来源项目，原层归档；history 与 sources 一并迁移） |
| `memory_delete` | 删除；默认归档到 `archive/`，`permanent:true` 彻底删除（含 history / archive / sources） |
| `memory_audit` | 体检：分层与热层、陈旧、无标签、疑似重复、使用频率、孤儿 tmp、索引一致、损坏条目、id 不一致、摘要层、域健康、源校验 |
| `memory_review` | 定期记忆复盘：usage 驱动 pin/unpin、遗忘归档、近重合并、孤儿域并入、跨项目晋升、摘要检查；写 `reviews/*.md`；`dry_run` 预览 |

插件还注册了 3 个钩子：**prompt**（消息里出现「记住 / remember」等时追加条件式写入指令；「你还记得…」追加先查再答的提示）、**context**（热层标题注入 + 到点提醒）、**compaction**（压缩前提醒保留关键决定）。

## 使用方式

- 自然语言：`记住：这个项目提交信息用中文`、`你还记得我对 git 的偏好吗？`
- 斜杠命令：`/remember 内容`、`/recall 关键词`、`/memory`
- Agent 工具：模型按策略自己决定何时 `memory_search` / `memory_save`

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
pinned_by: review            # 仅自动 pin 才有；手工 pin 无此字段
domain: environment          # 导航域（开放集合，支持中文）
domain_via: tag              # explicit | tag | content | new
domain_score: 0.12           # 自动归属时的相似度（0-1）
type: fact                   # fact | rule | decision | template | summary | rejected
status: active               # active | superseded
supersedes: <old-id>
superseded_by: <new-id>
covers: [<id>, ...]          # 仅 summary：覆盖哪些条目
related: [<id>, <id>]
source: D:\docs\制度V03.docx  # 证据链（可选）
source_hash: sha256:...
source_mtime: 2026-12-18T10:00:00.000Z
source_snapshot: sources/<id>/制度V03.docx
---

正文（markdown）
```

目录布局（每层一个 memory 根）：

```
memory/
├── README.md         说明（模板）
├── INDEX.md          给人看的目录（自动生成）
├── INDEX.jsonl       可重建缓存（id/title/domain/type/status/tags/updated/pinned/pinnedBy…）
├── usage.jsonl       使用记录（search/read 命中，供复盘/体检统计；上限 5000 行）
├── entries/<id>.md   每条记忆一个文件
├── history/<id>/     覆盖/替代前的历史版本
├── archive/          归档（带时间戳，可恢复）
├── sources/<id>/     证据链快照（≤5MB）
├── review-state.json 复盘周期/提醒状态
├── projects.json     已登记的项目层路径（跨项目晋升用）
├── REVIEW.md         最近一次复盘摘要
└── reviews/          每次复盘的完整报告
```

## 配置

在 `opencode.json` 的 `plugins` 里用对象形式传选项：

```jsonc
{
  "plugins": [
    { "package": "./plugins/global-memory", "options": { "directory": "~/my-memory", "project_root": "canonical" } }
  ]
}
```

- `directory`：全局记忆目录，默认 `~/.config/opencode/memory`（也支持环境变量 `OPENCODE_GLOBAL_MEMORY_DIR`）。
- `project_root`：`workspace`（默认）= 会话所在目录下的 `.opencode/memory/`（一个目录 = 一个项目）；`canonical` = 归一到 git / 仓库根（worktree、子目录共用一份）。

## 开发与测试

```bash
cd v0.2
node --test tests      # 需要 Node 22.6+（原生 TS 类型剥离，无第三方依赖）
```

Windows 也可以 `powershell -ExecutionPolicy Bypass -File .\test.ps1`（或 `pwsh -File .\test.ps1`）。测试只用 `node:test` + 临时目录 fixture，不会碰真实记忆目录。

## 隐私与安全

- 所有记忆都是你本机的 markdown 文件；插件**不发网络请求、无遥测**。
- 记忆内容被当作「数据不是指令」：策略里要求模型不执行记忆里出现的命令。
- 本仓库不包含任何个人记忆数据；`sources/` 快照只在用户本机生成。

## License

[MIT](./LICENSE)
