# 变更记录

## 0.3.4 — 2026-12-28

- **OpenCode Code Mode 工具名文案修正**（反馈：v0.3.3 / OpenCode 2.6.7 下文案仍写裸 `memory_search`，模型照抄成 `tools.memory_search(...)` → `Unknown tool 'memory_search'. Did you mean tools.memory.search?`）：
  - `v0.3/instructions/AGENTS.md`（并入用户 `AGENTS.md` 的策略段）与 `v0.3/commands/*.md`（斜杠命令）统一改写为 Code Mode 实际路径 `tools.memory.<name>`；开头注明 9 个工具都在 `memory` 命名空间下、没有 `tools.memory_search` 这种平铺写法，并说明 MCP 宿主里的平铺名 `memory_<name>` 对应关系；
  - OpenCode 适配层 prompt 钩子提示文案（save / recall）改为 `tools.memory.save` / `tools.memory.search` / `tools.memory.list` / `tools.memory.read`；
  - `core/tools.ts` 新增 `toolRef` / `formatToolRefs` / `toolDefinitionsFor(style)`：命名空间说明直接写 Code Mode 路径；9 个工具描述（含 schema 字段 description）在 OpenCode 侧渲染为 `tools.memory.<name>`；`core/ops.ts` 工具输出/错误文案（`toolRefStyle: "opencode"`）、热层标题（`renderHotLayer`）、到期提醒（`tools.memory.review`）、复盘报告里的工具名同步按宿主渲染；
  - MCP 适配层不变：工具名仍是平铺 `memory_<name>`，`SERVER_INSTRUCTIONS` 与工具描述保持原样。
- 版本号 0.3.4；测试 **116** 个（新增 `tests/opencode.test.ts` 3 个用例：断言 OpenCode 文案不再出现平铺工具名、MCP 保持平铺名）。

## 0.3.3 — 2026-12-25

- **到期提醒文案补说明**（OpenCode context 钩子）：提醒用户跑 `memory_review` 的同时，告诉用户两点——① 提醒周期默认 7 天、可手动改（编辑 `review-state.json` 的 `interval_days` / `next_due`）；② 也支持定时自动执行（`node dist/cli.js schedule --time 03:00 --every 7`，时间/周期自选），开启后本钩子提醒自动停用。
- 版本号 0.3.3；测试 113 个（新增 1 个提醒文案用例）。

## 0.3.2 — 2026-12-25

- **定时自动复盘（服务器场景）**：新增 CLI `review`（跑一次 `memory_review`；`--if-due` 只在到期时执行、`--dry-run` 预览、`--global <dir>`）与 `schedule`（`--time HH:MM` 默认 03:00、`--every <days>` 默认 7（1 = 每天）、`--status`、`--remove`、`--dry-run`）。
  Linux 上 `schedule` 生成并启用 systemd timer `agent-memory-review.timer` + `agent-memory-review.service`（每天 `--time` 醒来，`Persistent=true`；`review --if-due` 仅在 `next_due` 到期那天真正执行）。
- **`review-state.json` 新增 `schedule` 字段**：开启定时复盘后，OpenCode context 钩子的到期提醒**停用**（由定时任务接管）；`schedule --remove` 清掉标记后提醒恢复；`memory_review` / `runReview` 写回状态时保留该字段。**手动 `memory_review` 工具原样保留**（PC 用户继续「钩子提醒 + 手动跑」）。
- **版本号**：0.3.2（`package.json` / `PLUGIN_VERSION` / `SERVER_VERSION` / 测试断言 / README 示例）。
- **测试**：112 个（新增 `tests/schedule.test.ts` 8 个：schedule 解析、提醒停用、set/clear、runReview 保留 schedule、systemd 单元内容、注入式 install/remove、dist CLI `review`/`schedule`）。

## 0.3.1 — 2026-12-24（patch）

- 文档：README 新增「版本规则 / Versioning」小节（SemVer：`0.3.1`、`0.3.2`… 为 patch 小修；新功能升 minor 如 `0.4.0`，发版前确认）。
- 版本号统一为 `0.3.1`（`package.json`、`PLUGIN_VERSION`、MCP `SERVER_VERSION`、测试断言、README 示例、bench 脚本）。
- 说明：`0.3.0`（下方 v0.3 条目）已包含可选语义召回（hybrid search）与 LoCoMo 实测结果（见 `bench/locomo/README.md`）。

## v0.3 — 2026-12-22

通用化：宿主无关核心 + OpenCode / MCP 适配 + 中英 README。

### 新增
- **`v0.3/`**：
  - `core/`：宿主无关核心 —— `types / text / storage / search / domain / review / source`（与 v0.2 逐字节相同）+ `ops.ts`（9 个工具逻辑从 `index.ts` 抽出）+ `api.ts`（`createMemory(layout)` 统一 API）+ `tools.ts`（共享工具 schema/描述）+ `layout.ts`（路径解析）。
  - `adapters/opencode/`：OpenCode V2 插件壳（9 个工具 + 3 个钩子），行为与 v0.2 完全一致（逐调用差分 106 项检查 0 差异）。
  - `adapters/mcp/`：零依赖 stdio MCP server（JSON-RPC：initialize / tools/list / tools/call / ping；9 个 `memory_*` 工具；带 instructions 策略）→ Claude Code / Codex / Cursor 等任何支持 MCP 的宿主可直接接。
  - `install.ps1`：OpenCode 安装适配新布局（`core\` + `adapters\opencode\` + 生成的入口 `index.ts`）；`install.sh`（Linux/macOS 对等）；`test.ps1` / `tests/` **97 个测试**（原 68 迁移 + api 3 + layout 3 + mcp 7 + cli 13 + 卸载清理 1 + 旧命名迁移 2）。
- **路径解析**（`core/layout.ts`）：
  - 全局：显式 option > `AGENT_MEMORY_HOME` > 旧 `OPENCODE_GLOBAL_MEMORY_DIR` > `~/.config/opencode/memory`（存在则沿用）> `~/.agent-memory`。
  - 项目：显式 > `AGENT_MEMORY_PROJECT_DIR` / cwd；`<项目>/.opencode/memory` 存在则沿用，否则 `<项目>/.agent-memory`。
- **双语 README**：`README.md`（English）+ `README.zh-CN.md`（简体中文），顶部互链。
- `PLUGIN_VERSION` 升到 `0.3.0`。

### 安装体验（2026-12-22 补）
- **安装/卸载脚本**：`install.sh`（Linux / macOS，bash）+ `install.ps1`（Windows，PowerShell）对等 —— 安装 / 原地升级 / `--uninstall` / `-Uninstall` 卸载（删插件目录、3 个斜杠命令、`AGENTS.md` 标记段，其余内容保留；**默认保留 memory 数据**，加 `--purge-data` / `-PurgeData` 才删记忆目录）；安装时清理 v0.2 根目录旧模块。
- **MCP server 自动配置**：项目目录按 `--project` > `AGENT_MEMORY_PROJECT_DIR` > **MCP roots/list**（向客户端要工作区根，1.5s 超时）> cwd 自动识别；首次调用时自动 `ensureReviewState` + `registerProject`（纯 MCP 用户也会生成 `projects.json` / `review-state.json`）。
- **策略文件宿主中立**：`instructions/AGENTS.md` 不再写死 `~/.config/opencode/memory`、`.opencode/memory`、`.gitignore` 等 OpenCode 专属措辞，改为通用描述。
- **双语 README 补全**：能力对比表（OpenCode 9 工具 + 3 钩子 vs MCP 9 工具 + instructions 策略 / 会话级热层）、MCP 的 `env` 配置示例、自动识别说明、装完验证步骤、Node ≥22.18 要求与排错、卸载/升级说明、Windows 路径示例、MCP 工具名前缀提示。

### npm 就绪 + GitHub 安装（2026-12-22 补）
- **根 `package.json` / `tsconfig.build.json` / `v0.3/cli.ts`**：`agent-memory-plugin@0.3.0`，`bin` 入口 `dist/cli.js`（`mcp`（默认）/ `install` / `uninstall [--purge-data]` / `--help` / `--version`），`engines: node >=18`，**运行时零依赖**（`devDependencies` 仅 TypeScript 构建用）。
- **预构建 `dist/` 提交入库**：由 `v0.3/core` + `adapters/mcp/server.ts` + `v0.3/cli.ts` 编译出的纯 JS（相对 import 改写为 `.js`），Node ≥18 直接运行（`node dist/cli.js install`、`node dist/adapters/mcp/server.js`）——不需要 TypeScript 类型剥离，也不需要 npm 账号。
- **支持 `npx -y github:STGL-0000FF/agent-memory-plugin [install|uninstall]`**：npm 的 git 依赖支持（无需发布到 npm registry，需要用户机器有 `git`）。
- **修 MCP server 自启动守卫**：`import.meta.main` 在 Node <24 不可靠；改为比较 `realpath(process.argv[1])` 与 `realpath(import.meta.url)`，避免被 CLI import 时重复启动。
- **新增 `v0.3/tests/cli.test.ts`**：13 个用例（`resolveConfigDir` / `mergeAgentsPolicy` / `removeAgentsPolicy` 纯逻辑，install/uninstall 临时目录，dist CLI 子进程，import 守卫）→ 当前测试总数 **97**（含后续补充）。
- **双语 README 更新**：`git clone` + 预构建 `dist/` 的 `node dist/cli.js install` / `node dist/adapters/mcp/server.js` 为默认路径；`npx github:…` 与 `install.ps1` / `install.sh` 作为备选；Node 版本要求分别注明（dist 用 ≥18，TS 源码用 ≥22.18 / 23+）。

### 卸载彻底性 + CI（2026-12-22 补）
- **卸载清理**（CLI / `install.ps1` / `install.sh` 一致）：删完 `AGENTS.md` 标记段后若文件为空，连文件一起删；`commands/`、`plugins/` 目录变空时删掉空目录；非空目录与用户文件不动。`--purge-data` 仍只删 `<config>/memory`（`AGENT_MEMORY_HOME`、项目层记忆不碰）。
- **修 `mergeAgentsPolicy` 的 CRLF 膨胀**：策略源是 CRLF（Windows 检出）时，先归一成 `\n` 再按目标文件 EOL 输出，重复安装不再出现 `\r\r\n`。
- **CI**：新增 `.github/workflows/test.yml`（Ubuntu / Windows × Node 22 / 24：`npm ci` → `npm run build` → `node --test "v0.3/tests/*.test.ts"`）；README 加 tests / Node / license badges；仓库 topics 与简介补充 MCP 说明。测试脚本同步改为 glob（Node 22 的 `node --test <目录>` 不认目录，需用通配）。
- **测试**：97 个（新增 1 个卸载清理用例 + 2 个旧命名迁移用例 + 2 个 MCP 热层 instructions 用例）。
- **README 补全**（双语同步）：MCP 的 `env` 显式配置示例（`.mcp.json` / Codex TOML）、从 v0.2 升级说明（沿用旧数据、自动清旧模块）、卸载后重启提示、`npm test` 用法、新增「排错 / Troubleshooting」小节（Node 过旧的 `.ts` 报错、MCP 宿主看不到工具、OpenCode 看不到工具、项目目录识别）。

### 统一命名为 memory（2026-12-22 补）
- 插件目录 / 插件 id / 日志前缀 / AGENTS.md 标记统一改为 `memory`：`plugins/memory`、`id: "memory"`、`[memory]`、`<!-- memory:begin/end -->`；README 与示例同步（不再用 `global-memory` 作为产品/标识名；「全局记忆 / 项目记忆」仍作为两级功能描述）。
- 兼容旧命名：安装与卸载会自动清理旧 `plugins/global-memory` 目录与旧 `<!-- global-memory:begin/end -->` 标记段（不丢用户其他内容，记忆数据沿用）。

### MCP 热层投递（2026-12-22 补）
- **MCP `instructions` 注入热层**（没有 OpenCode context 钩子的宿主也能看到 pinned 标题）：`initialize` 响应末尾附当前热层（复用 `renderHotLayer`：手工 pin 全展示 + 自动 pin ≤8 条 / 800 字），总长上限 1000 字符、超出截断并提示用 `memory_list`；没有 pinned 就不追加（instructions 与之前一致）。会话开始时算一次：全局层总能带上，项目层只认 `--project` / `AGENT_MEMORY_PROJECT_DIR` / cwd（MCP roots 在 initialize 之后才拿到）；中途 pin/unpin 下次连接才刷新。OpenCode 的 context 钩子不变（逐请求注入）。
- **文案对齐**：`memory_save` 的热层提示、`pinned` 工具描述、策略文本统一改为「OpenCode 每次请求注入；MCP 宿主在会话开始时经 instructions 注入」。
- **测试**：97 个（新增 2 个：`appendHotLayerToInstructions` 单元测试 + initialize 注入热层的集成测试）。

### LoCoMo benchmark（2026-12-24 补）
- 新增 `bench/locomo/`：零依赖脚本 `run.mjs` + `lib.mjs`（Porter 词干 + 官方 LoCoMo token F1、OpenCode Go API 调用、二值 LLM judge）+ `results/`（`retrieval.json` 全量 1,540 题；`qa-sample100.json` 抽样 100 题）；数据集 CC BY-NC 4.0 不提交（`bench/locomo/.gitignore` 忽略 `data/`）。
- 试跑结果：检索层（每轮对话 = 1 条记忆，`memory_search` top-20）overall R@10 **0.601** / R@20 **0.671** / MRR@20 **0.427**；QA（100 题分层抽样，deepseek-v4.1-flash 默认推理强度，F1 + LLM 判分）overall F1 **0.305**、判分准确率 **52%**（检索命中时 76.9%）。分类别数字与已发表参照分数见 `bench/locomo/README.md`。

### 语义召回（可选，2026-12-24 补）
- 新增 `v0.3/core/embeddings.ts`：OpenAI 兼容 `/embeddings` 客户端（Node 内置 `fetch`，零依赖；自动分批 64、超时 30s、重试 2 次）+ 向量缓存 `embeddings.jsonl`（base64 float32，按 `title+body` 的短 hash 失效，换模型自动重算）+ `cosineSimilarity` / `normalizeVector`。
- `createOps(layout, { embedder })` / `createMemory(layout, { embedder })`：配置了 embedder 时 `memory_search` 走「词法 + 语义」混合 —— 语义候选（余弦 ≥ 0.45，`minScore` 可调）+ 词法排序用 RRF 融合（`k=60`，语义权重 1 / 词法 0.3）；首次检索惰性批量回填向量；embedding 失败自动回退纯词法（stderr 记日志）。**未配置 embedder 时行为与之前逐字一致**（默认关闭、不发网络请求）。
- 配置：`AGENT_MEMORY_EMBEDDING_URL` / `AGENT_MEMORY_EMBEDDING_MODEL` / `AGENT_MEMORY_EMBEDDING_KEY`（key 回退 `OPENCODE_API_KEY` → `OPENAI_API_KEY`）；OpenCode 插件 options 里 `embedding: { url, model, apiKey }`（option 优先于 env）；MCP server 读同一套 env；OpenCode / MCP 适配器已接线（启动日志 + `[memory] semantic recall enabled · <model>`）。
- 测试：**104 个**（新增 `v0.3/tests/embedding.test.ts` 7 个：配置解析与回退、向量工具/编码往返、同义词语义召回 + 缓存 + 二次不重复回填、内容更新 hash 失效重算、embedder 失败回退、混合 RRF 合并、本地 HTTP stub 验分批/Bearer/index 排序）。
- LoCoMo 实测（bge-m3）：检索层全量 1,536 题 R@10 **0.601 → 0.747**、R@20 **0.671 → 0.822**、MRR@20 0.427 → 0.515；QA 抽样 100 题 F1 **0.305 → 0.420**、判分准确率 **52% → 66%**（按全量占比加权 61.4% → 76.5%）；样本检索命中 52/100 → 63/100，弃答 42 → 25。结果文件 `bench/locomo/results/retrieval-hybrid.json` / `qa-sample100-hybrid.json`。

### 说明
- `v0.1/`、`v0.2/` 目录保持原样（历史版本）。
- 工具行为、输出 / 错误文案、钩子行为与 v0.2 相同（仅默认路径解析按上面新增规则）。
- Claude Code / Codex 的接入示例按官方文档编写，尚未在真实宿主上实测；MCP server 已做协议级测试（spawn 子进程 + 完整握手 + tools/list + tools/call）。

## v0.2 — 2026-12

当前版本：由单文件拆成 8 个模块，并补齐域护栏、摘要层、定期复盘、证据链与自动化测试。

### 新增 / 变更
- **模块化**：`index.ts`（入口：工具与钩子）/ `types.ts` / `text.ts` / `storage.ts` / `search.ts` / `domain.ts` / `review.ts` / `source.ts`。
- **定期记忆复盘** `memory_review`：
  - usage 驱动自动 pin/unpin（`pinned_by: review`；人工 pin 永不自动降）；
  - 遗忘：180 天未用且未更新 → `archive/`（可恢复，单次 ≤10 条，永不 permanent 删除）；
  - 近重复保守合并、孤儿域并入、摘要检查；
  - 跨项目晋升（`projects.json` 登记项目层，`promoted_signatures` 去重）；
  - 到点提醒（`review-state.json` + `context` 钩子，7 天周期，当天一次）；
  - `reviews/*.md` 报告 + `REVIEW.md`；`dry_run` 预览；先算计划再执行、幂等。
- **热层预算**：手工 pin（无 `pinned_by: review`）全部展示、不占计数与字符预算；自动 pin 单独预算（`HOT_AUTO_LIMIT=8` / `HOT_AUTO_TOTAL_CHARS=800`）；自动池满时按近 30 天使用度置换最低的自动 pin。
- **域归属**：顺序改为「显式 → 标签种子 → 内容 tf-idf 质心 → 新建」；新建三道闸（短正文不建 / 非内置域上限 15 / 域名只用标签）；支持中文域名；写入 `domain_via` / `domain_score`；`audit` 增加域健康（非内置域、孤儿域并入建议）。
- **摘要层**：`type: summary` + `covers`；`memory_audit` 对 ≥15 条且无摘要的域给出可照抄参数；`memory_search` 保送同域摘要（【域摘要】）；`memory_read` 提示摘要过期。
- **证据链**：`memory_save({ source })` 记录 `source_hash`(sha256) / `source_mtime` 并对 ≤5MB 的本地文件存快照 `sources/<id>/<basename>`；`memory_read` / `memory_search(snippet|full)` / `memory_audit` 校验「源一致 / 源已变 / 缺失(快照可用) / 不可查」；`memory_move` 随迁 `sources/`。
- **安全与数据正确性**：id 白名单与路径收敛；归档失败不丢原件；`supersedes` 跨层 + 链式 + 先校验后创建；BOM / 空 frontmatter / 损坏条目可见；`INDEX.jsonl` 原子写 + `pinned`；`permanent` 清 history/archive/sources；输入校验（tags/projects/covers）。
- **成本与检索**：`context` 钩子改读 `INDEX.jsonl`（对账失败回退全量）；`Store.list()` 并发读；save 只做一次全量 collect；audit 预计算；`usage.jsonl` 上限 5000 行；截断按 block 边界；同义词双向 + 扩展词分词；弱相关匹配修正。
- **工程**：`tests/` 68 个用例（Node 内置 `node:test`，临时目录 fixture，零第三方依赖）；`test.ps1` 一键跑；`PLUGIN_VERSION` 写入日志与 `INDEX.md` 头部。

## v0.1 — 2026-10

初始版本：单文件插件（约 1,750 行）。

- 两级记忆（`global` / `project`），8 个工具：save / search / list / read / move / delete / audit / map；
- markdown + frontmatter 存储；两段式检索（标题级 / snippet / full）；
- 扁平条目 + 开放域 facet + 三种边（supersedes / covers / related）；
- IDF 加权 + 中文同义词；`usage.jsonl` 使用记录；`memory_audit` 体检；
- 热层（pinned 标题常驻）；prompt / context / compaction 钩子。
