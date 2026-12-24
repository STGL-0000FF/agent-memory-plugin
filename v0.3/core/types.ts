export type Tier = "global" | "project"
export type TierFilter = "all" | Tier

/** 域是开放集合：下面只是推断种子，实际可用任意小写短横线域名（也允许中文），不匹配就自动新增（受护栏约束） */
export type MemoryDomain = string

/** 域归属来源：explicit=调用方显式指定；tag=标签种子命中；content=内容质心最近邻；new=自动新建 */
export type DomainVia = "explicit" | "content" | "tag" | "new"

/** 插件版本：改动时同步更新 CHANGELOG.md；setup 在服务日志打印，INDEX.md 头部也带 */
export const PLUGIN_VERSION = "0.3.0"

/** 内置种子域（推断用；新域不需要登记，写出第一条就自动存在） */
export const DEFAULT_DOMAINS = [
  "environment",
  "methodology",
  "delivery",
  "business",
  "persona",
  "investment",
  "tooling",
  "meta",
]

export type EntryType = "fact" | "rule" | "decision" | "template" | "summary" | "rejected"
export type EntryStatus = "active" | "superseded"

/** 旧条目没有 domain 字段时，按标签/标题推断（不改原文件，读取时生效） */

export type PluginOptions = {
  /** 全局记忆目录，默认 ~/.config/opencode/memory，支持 ~ 前缀 */
  directory?: string
  /**
   * 项目记忆挂在哪个目录：
   *   workspace（默认）= 会话所在目录，即「一个目录 = 一个项目」，容器目录不会把各项目记忆合并；
   *   canonical       = 归一化到 git/仓库根，worktree 与子目录共用一份。
   */
  project_root?: "workspace" | "canonical"
  /**
   * 可选语义召回（OpenAI 兼容 embeddings 接口；默认关闭，不配置就完全不走网络）。
   * 也可以直接用环境变量 AGENT_MEMORY_EMBEDDING_URL / AGENT_MEMORY_EMBEDDING_MODEL / AGENT_MEMORY_EMBEDDING_KEY。
   */
  embedding?: {
    url?: string
    model?: string
    apiKey?: string
  }
}

export type Entry = {
  id: string
  tier: Tier
  title: string
  tags: string[]
  projects: string[]
  created: string
  updated: string
  /** true = 进入「热层」：标题注入上下文（OpenCode 每次请求；MCP 宿主会话开始时经 instructions）。只给少数几条用。 */
  pinned: boolean
  /**
   * 谁 pin 的（写 frontmatter `pinned_by`，旧条目没有此字段）。
   * 只有 "review" 才是 memory_review 自动 pin 的（可被 90 天无使用自动降）；人工 pin 不写此字段，永不自动降。
   */
  pinnedBy?: string
  /** 导航维度；缺省时按标签推断 */
  domain?: MemoryDomain
  /** 写入时域是怎么定下来的（旧条目没有此字段，读取时不报错） */
  domainVia?: DomainVia
  /** 自动归属时的内容相似度（0-1，两位小数；显式指定时不写） */
  domainScore?: number
  type: EntryType
  status: EntryStatus
  /** 口径更新时指向被替代的条目 */
  supersedes?: string
  /** 被哪条替代（由 supersedes 自动回写） */
  supersededBy?: string
  /** 仅 summary：覆盖哪些条目 */
  covers: string[]
  /** 弱关联（保存时按相似度自动写，仅作参考） */
  related: string[]
  /** 证据链（T7-12）：来源文件路径或 http(s) URL；旧条目没有此字段 */
  source?: string
  /** 来源文件写入时的 sha256（`sha256:<hex>`） */
  sourceHash?: string
  /** 来源文件写入时的 mtime（ISO） */
  sourceMtime?: string
  /** 来源快照相对 store 根的路径（如 `sources/<id>/<file>`）；>5MB 或 URL 时无 */
  sourceSnapshot?: string
  body: string
}

/** 证据链：源快照上限（5 MB，超过只记 hash 不存快照） */
export const SOURCE_SNAPSHOT_MAX_BYTES = 5 * 1024 * 1024
/** 证据链：快照目录名（<store 根>/sources/<entry-id>/<basename>） */
export const SOURCES_DIR = "sources"

export const HOT_HEADER = "[记忆热层] 已固化的记忆索引（正文用 memory_read 读，不要只看标题就下结论）"
/** 热层：手工 pin（pinned_by ≠ "review"）全部展示、不占额度；自动 pin（pinned_by: review）单独受下面两项预算约束 */
export const HOT_AUTO_LIMIT = 8
export const HOT_LINE_CHARS = 80
export const HOT_AUTO_TOTAL_CHARS = 800

export type SaveInput = {
  scope: Tier
  title: string
  content: string
  tags?: string[] | null
  tags_mode?: "merge" | "replace"
  id?: string | null
  projects?: string[] | null
  pinned?: boolean
  domain?: string | null
  type?: string
  supersedes?: string | null
  covers?: string[] | null
  /** 证据链：来源文件路径或 http(s) URL；空串清空；省略保留旧值 */
  source?: string | null
}

export type SearchInput = {
  query: string
  scope?: TierFilter
  tags?: string[] | null
  domain?: string | null
  limit?: number
  snippet?: boolean
  full?: boolean
}

export type ListInput = {
  scope?: TierFilter
  tags?: string[] | null
  domain?: string | null
  limit?: number
  offset?: number
}

export type IdInput = { id: string; scope?: TierFilter; permanent?: boolean }
export type MoveInput = { id: string; to: Tier; from?: Tier }

/** 命中过多时的输出上限，避免一次检索撑爆上下文。 */
export const SEARCH_OUTPUT_LIMIT = 12000

/** 域内 active 非摘要条目达到这个数且该域没有 active 摘要时，audit 给出建摘要建议（T4-2） */
export const SUMMARY_SUGGEST_MIN = 15
