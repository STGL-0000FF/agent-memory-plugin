/**
 * memory —— OpenCode V2 适配器。
 *
 * 9 个工具的逻辑与 schema 在 core/（宿主无关）：core/ops.ts + core/tools.ts + core/layout.ts。
 * 这里只做三件事：
 *   1. 解析 OpenCode 的目录（ctx.location + project_root 选项），交给 core/layout.ts 的 resolveLayout；
 *   2. 把 TOOL_DEFINITIONS 注册到 ctx.tool.transform（namespace: "memory"、codemode: true）；
 *   3. 三个会话钩子：prompt（记住 / 回忆提示）、compaction（压缩前提醒）、
 *      context（热层标题 + 记忆复盘到点提醒）。
 *
 * 目录与 v0.2 的差异只在「默认目录」：
 *   全局层：options.directory > AGENT_MEMORY_HOME > 旧 ~/.config/opencode/memory（存在时）> ~/.agent-memory
 *   项目层：ctx.location 的目录（project_root 逻辑照旧）> <cwd>/.opencode/memory（存在时）> <cwd>/.agent-memory
 */

import { Plugin } from "@opencode/plugin"
import { PLUGIN_VERSION } from "../../core/types.ts"
import type { PluginOptions } from "../../core/types.ts"
import { resolveLayout } from "../../core/layout.ts"
import { createOps } from "../../core/ops.ts"
import { createEmbedder, resolveEmbeddingConfig } from "../../core/embeddings.ts"
import { MEMORY_NAMESPACE, namespaceDescription, toolDefinitionsFor } from "../../core/tools.ts"
import { ensureReviewState, maybeRemindReview, registerProject, renderHotLayer } from "../../core/review.ts"

// ------------------------------------------------------------------- 会话钩子：意图识别

const WRITE_INTENT =
  /(记住|记一下|记下这个|记下来|别忘了|别忘记|帮我记|记录一下|remember\s+(this|that)|keep\s+in\s+mind|note\s+this)/i
const RECALL_INTENT = /(你还记得|还记不记得|记不记得|回忆一下|查一下记忆|看看记忆|记忆里有没有|你都记得什么)/
const MEMORY_HINT = "[记忆提示]"

export default Plugin.define({
  id: "memory",
  async setup(ctx) {
    console.log(`[memory] v${PLUGIN_VERSION} loaded`)
    const options = (ctx.options ?? {}) as PluginOptions

    // OpenCode V2 的插件上下文：ctx.location = { directory, workspaceID?, project? }
    const location = (
      ctx as unknown as {
        location?: {
          directory?: string
          project?: { directory?: string; canonical?: string }
        }
      }
    ).location

    // 默认把项目记忆挂在「会话所在目录」：一个目录一个项目，容器目录不会把子项目记忆合并。
    // 想归一化到 git/仓库根（worktree、子目录共用一份）就把 project_root 设为 canonical。
    const workspaceDirectory = location?.directory ?? location?.project?.directory
    const canonicalDirectory = location?.project?.canonical
    const projectDirectory =
      options.project_root === "canonical"
        ? canonicalDirectory ?? workspaceDirectory
        : workspaceDirectory ?? canonicalDirectory

    // 目录解析统一在 core/layout.ts：显式 > 环境变量 > 旧目录（存在时，兼容不丢老数据）> 新默认目录
    const layout = resolveLayout({ directory: options.directory, projectDirectory })
    // 可选语义召回：配置了 embedding（options.embedding 或 AGENT_MEMORY_EMBEDDING_* 环境变量）才启用；
    // 没配置就不创建 embedder，search 完全走纯词法，行为与之前一致。
    const embeddingConfig = resolveEmbeddingConfig(process.env as Record<string, string | undefined>, options.embedding)
    const embedder = embeddingConfig ? createEmbedder(embeddingConfig) : undefined
    if (embeddingConfig) {
      console.log(`[memory] semantic recall enabled · ${embeddingConfig.model}`)
    }
    // toolRefStyle: "opencode" → 工具描述 / 工具输出 / 热层标题里的 memory_<name> 全部渲染成
    // Code Mode 实际路径 tools.memory.<name>（tools.memory_search 不存在，写成平铺名会报 Unknown tool）
    const ops = createOps(layout, { embedder, toolRefStyle: "opencode" })
    const { globalStore, projectStore } = ops

    // 记忆复盘（T7-10）：初始化 review-state.json（缺失时 next_due = today + 7d）；
    // 并把已存在的当前项目层登记进 <global>/projects.json（供跨项目晋升扫描）。失败不拖垮 setup。
    try {
      await ensureReviewState(globalStore.rootDirectory, new Date())
    } catch (error) {
      console.error(`[memory] 初始化 review-state 失败：${(error as { message?: string })?.message ?? error}`)
    }
    if (projectStore) {
      try {
        await registerProject(globalStore.rootDirectory, projectStore.rootDirectory)
      } catch (error) {
        console.error(`[memory] 登记项目记忆目录失败：${(error as { message?: string })?.message ?? error}`)
      }
    }

    // 9 个工具：schema / 描述 / 逻辑全部来自 core，这里只按 TOOL_DEFINITIONS 注册
    // 描述按 OpenCode 渲染：memory_<name> → tools.memory.<name>（与 Code Mode 实际调用路径一致）
    await ctx.tool.transform((editor) => {
      editor.namespace({
        name: MEMORY_NAMESPACE,
        description: namespaceDescription(ops.rootsLine()),
      })
      for (const def of toolDefinitionsFor("opencode")) {
        editor.add({
          name: def.name,
          description: def.description,
          input: def.schema,
          options: { namespace: MEMORY_NAMESPACE, codemode: true },
          execute: (raw) => ops.handlers[def.name](raw),
        })
      }
    })

    /**
     * 保证「用户要我记」这条硬需求：
     * 消息里出现要求记忆或回忆的字眼时，追加一条明确的动作提示。
     * 措辞是条件式的（用户可能只是在讨论记忆功能本身），并且幂等（重复触发不会叠加）。
     */
    await ctx.session.hook("prompt", (event) => {
      const text = event.prompt.text ?? ""
      if (!text || text.includes(MEMORY_HINT) || text.includes("memory_save") || text.includes("tools.memory.save")) return

      if (WRITE_INTENT.test(text)) {
        event.prompt.text =
          `${text}\n\n${MEMORY_HINT} 这条消息里出现了要求记忆的字眼。如果用户确实是在要求你记住某件事` +
          "（而不是在讨论记忆功能本身），立即调用 tools.memory.save 落盘：自己判断 scope=global 还是 project，" +
          "不要只回复「好的 / 收到」。若内容不该记（密钥、临时状态等），说明原因。"
        return
      }

      if (RECALL_INTENT.test(text)) {
        event.prompt.text =
          `${text}\n\n${MEMORY_HINT} 用户在询问记忆内容。先调用 tools.memory.search（默认两层都查），` +
          "必要时用 tools.memory.list 扫标题或用 tools.memory.read 读全文，再回答；确实没有再直说没有，不要编造。"
      }
    })

    // 压缩前提醒（Letta "dreaming on compaction" 的轻量版）：关键决定别随上下文一起丢
    await ctx.session.hook("compaction", (event) => {
      event.system.push({
        type: "text",
        text:
          "[记忆] 本次会话即将被压缩。摘要请保留：①关键决定与理由；②用户偏好与口径；③相关记忆条目 id。" +
          "若有关键决定还没写入长期记忆，在摘要开头单列一行「待落盘：…」。",
      })
    })

    /**
     * 热层：把 pinned 条目的标题索引常驻进每次请求，补上「检索不到就漏」的短板。
     * 手工 pin（pinned_by ≠ "review"）全部展示、不占额度；自动 pin（pinned_by: review）单独受
     * HOT_AUTO_LIMIT / HOT_AUTO_TOTAL_CHARS 预算约束（渲染逻辑统一在 review.ts 的 renderHotLayer）。
     * 没有任何 pinned 就不注入（零成本）。
     */
    await ctx.session.hook("context", async (event) => {
      // 记忆复盘到点提醒（T7-10）：与热层无关，pinned 为空也要检查；到期且当天未提醒过才注入一次。
      // 平时零成本（一次 stat + 进程内 mtime 缓存），出错静默不抛。
      try {
        const reminder = await maybeRemindReview(ops.globalStore.rootDirectory, new Date())
        if (reminder) event.system.push({ type: "text", text: reminder })
      } catch (error) {
        console.error(`[memory] 记忆复盘提醒检查失败：${(error as { message?: string })?.message ?? error}`)
      }

      const fromIndex = await ops.readContextRowsFromIndex()
      const allRows = fromIndex ?? (await ops.collectAll())
      const pinned = allRows.filter((row) => row.entry.pinned && row.entry.status === "active")
      if (pinned.length === 0) return

      const rendered = renderHotLayer(
        pinned.map((row) => ({
          key: `${row.store.tier}\u0000${row.entry.id}`,
          id: row.entry.id,
          label: row.store.label,
          title: row.entry.title,
          pinnedBy: row.entry.pinnedBy,
        })),
        { toolRefStyle: "opencode" },
      )
      if (!rendered.text) return
      event.system.push({ type: "text", text: rendered.text })
    })
  },
})
