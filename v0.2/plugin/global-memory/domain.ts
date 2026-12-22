import { DEFAULT_DOMAINS } from "./types.ts"
import type { DomainVia, Entry, MemoryDomain } from "./types.ts"
import { terms } from "./text.ts"

/**
 * 标签种子 → 内置域（标签是人工声明，比内容推断更可靠，autoDomain 里优先于内容）。
 * 标题匹配太糙，不参与种子判定，会把「迁移」里的地名等误判成 business。
 */
const TAG_DOMAIN: Array<{ domain: MemoryDomain; tags: string[] }> = [
  { domain: "business", tags: ["company", "product", "industry", "competitor", "enterprise", "customer"] },
  { domain: "investment", tags: ["quant", "backtest", "portfolio", "fire", "trading", "akshare", "qdii", "fund"] },
  { domain: "delivery", tags: ["template", "minutes", "deliverable", "ledger", "xlsx", "docx", "requirements", "acceptance"] },
  { domain: "persona", tags: ["profile", "personal", "persona", "tone", "nickname", "emotional", "career", "work"] },
  { domain: "environment", tags: ["windows", "powershell", "python", "encoding", "office", "excel", "environment", "wps", "display", "win"] },
  { domain: "tooling", tags: ["opencode", "config", "mcp", "plugin", "models", "model", "multi-agent", "slim", "git", "migration", "backup", "session", "tooling"] },
  { domain: "methodology", tags: ["methodology", "analysis", "documents", "audit"] },
  { domain: "meta", tags: ["preferences", "safety", "hygiene", "cleanup", "workflow", "research", "memory", "plan"] },
]

/** 域名字符集：小写字母、数字、短横线，以及中文（CJK 基本区，中文标签可作域名） */
const DOMAIN_STRIP = /[^a-z0-9\u4e00-\u9fff-]/g
const DOMAIN_START = /^[a-z0-9\u4e00-\u9fff]/

export function normalizeDomain(value: string | undefined | null): MemoryDomain | undefined {
  if (!value) return undefined
  const clean = String(value)
    .trim()
    .toLowerCase()
    .replace(/[\s_]+/g, "-")
    .replace(DOMAIN_STRIP, "")
    .replace(/^-+|-+$/g, "")
  if (!clean || clean.length > 32 || !DOMAIN_START.test(clean)) return undefined
  return clean
}

/** 这些标签太泛，不适合当域名 */
const GENERIC_TAGS = new Set(["selftest", "test", "tmp", "temp", "misc", "other", "general", "plan"])

export function inferDomain(entry: Entry): MemoryDomain {
  if (entry.domain) return entry.domain
  const seed = seedDomain(entry)
  if (seed) return seed
  // 现有域都不合适 → 用第一个「具体」的标签自动开一个新域
  for (const tag of entry.tags) {
    const clean = normalizeDomain(tag)
    if (clean && clean.length >= 2 && !GENERIC_TAGS.has(clean)) return clean
  }
  return "unclassified"
}

/** 标签是否明确指向某个内置域（标签是人工声明，比内容推断更可靠） */
function seedDomain(entry: Entry): MemoryDomain | undefined {
  for (const rule of TAG_DOMAIN) {
    if (entry.tags.some((tag) => rule.tags.includes(tag.toLowerCase()))) return rule.domain
  }
  return undefined
}

// ------------------------------------------------- 域：写入时自动归属（不问你、不靠猜）
//
// 顺序：显式 domain（save 处已处理）→ 标签种子 seedDomain → 内容质心最近邻 → 新建域。
// 内容的画像是**已有条目学出的域画像**：该域所有条目的词元质心（标题/标签权重 3，正文 1），
// 乘 IDF 压掉高频词。够像（阈值 + 领先幅度）就归进去；否则过「新建三闸」才新建域：
//   ① 正文去重词元数 >= 20（短条目信息量不够，不配开新城）；
//   ② 语料里非内置域总数 < 15（防新城泛滥）；
//   ③ 必须有个「具体」的标签当域名（不再拿标题里的 ASCII 词兜底）。
// 过不了闸门：归最近域，再不行归 unclassified。

type Vec = Map<string, number>

const DOMAIN_ASSIGN_MIN = 0.1
const DOMAIN_ASSIGN_MARGIN = 1.2

/** 条目 → 原始词频（标题/标签权重 3，正文 1）；词元只切一遍，df 与向量复用。 */
function termFrequencies(entry: Entry): Map<string, number> {
  const raw = new Map<string, number>()
  const add = (text: string, factor: number) => {
    for (const term of terms(text)) raw.set(term, (raw.get(term) ?? 0) + factor)
  }
  add(entry.title, 3)
  add(entry.tags.join(" "), 3)
  add(entry.body, 1)
  return raw
}

/** 词频表 → 归一化的 tf-idf 向量 */
function vectorOf(raw: Map<string, number>, idf: (term: string) => number): Vec {
  const vec: Vec = new Map()
  let norm = 0
  for (const [term, tf] of raw) {
    const weight = tf * idf(term)
    vec.set(term, weight)
    norm += weight * weight
  }
  norm = Math.sqrt(norm) || 1
  for (const [term, weight] of vec) vec.set(term, weight / norm)
  return vec
}

function cosine(a: Vec, b: Vec): number {
  const [small, big] = a.size <= b.size ? [a, b] : [b, a]
  let sum = 0
  for (const [term, weight] of small) {
    const other = big.get(term)
    if (other) sum += weight * other
  }
  return sum
}

/** 展示与画像都用这个：显式 domain 优先，旧条目退回标签推断（不改旧文件） */
export function domainOf(entry: Entry): MemoryDomain {
  return entry.domain ?? inferDomain(entry)
}

type DomainChoice = {
  domain: MemoryDomain
  score: number
  nearest: MemoryDomain | null
  created: boolean
  via: Exclude<DomainVia, "explicit">
}

/** 新建域闸门：短条目正文去重词元数下限（用 new Set(terms(body)).size 判定） */
const NEW_DOMAIN_MIN_BODY_TOKENS = 20
/** 新建域闸门：语料里非内置域（不含 unclassified）达到这个数就不再自动新建 */
const NON_BUILTIN_DOMAIN_LIMIT = 15

/** 新域的名字：只用「具体」的标签（含中文标签）；没有可用标签就返回 unclassified（不再拿标题里的 ASCII 词兜底） */
function newDomainName(entry: Entry, existing: string[]): MemoryDomain {
  const candidates: string[] = []
  for (const tag of entry.tags) {
    const clean = normalizeDomain(tag)
    if (clean && clean.length >= 2 && !GENERIC_DOMAINS.has(clean)) candidates.push(clean)
  }
  const first = candidates[0]
  if (!first) return "unclassified"
  // 近义复用：别让 srm / srms / srm-ops 长成一堆
  const near = existing.find(
    (name) =>
      name === first ||
      name.startsWith(`${first}-`) ||
      first.startsWith(`${name}-`) ||
      `${first}s` === name ||
      `${name}s` === first,
  )
  return near ?? first
}

const GENERIC_DOMAINS = new Set([...GENERIC_TAGS, "unclassified", "domain", "general"])

/** 新建域前的三闸：返回 false 表示「不许新建」，应改走最近域 / unclassified。 */
function canCreateDomain(entry: Entry, peerDomains: Set<string>): boolean {
  // 闸 1：短条目不配开新城（正文去重词元数 < 20）
  if (new Set(terms(entry.body)).size < NEW_DOMAIN_MIN_BODY_TOKENS) return false
  // 闸 2：非内置域总数封顶（unclassified 不是真正的域，不计入）
  let custom = 0
  for (const domain of peerDomains) {
    if (domain !== "unclassified" && !DEFAULT_DOMAINS.includes(domain)) custom++
  }
  if (custom >= NON_BUILTIN_DOMAIN_LIMIT) return false
  // 闸 3（无具体标签 → unclassified）在 newDomainName 里处理
  return true
}

export function autoDomain(entry: Entry, corpus: Array<{ entry: Entry }>): DomainChoice {
  const peers = corpus.filter((row) => row.entry.id !== entry.id)
  const total = peers.length

  // peers 的词元只切一遍：同一份词频表既用来统计 df，也用来算质心
  const prepared = peers.map((row) => ({
    domain: domainOf(row.entry),
    tf: termFrequencies(row.entry),
  }))

  // df 要先算全，IDF 才准
  const df = new Map<string, number>()
  for (const item of prepared) {
    for (const term of item.tf.keys()) df.set(term, (df.get(term) ?? 0) + 1)
  }
  const idf = (term: string): number =>
    total === 0 ? 1 : Math.log(1 + total / (1 + (df.get(term) ?? 0)))

  const sums = new Map<string, Vec>()
  for (const item of prepared) {
    const vec = vectorOf(item.tf, idf)
    const sum = sums.get(item.domain) ?? new Map<string, number>()
    for (const [term, weight] of vec) sum.set(term, (sum.get(term) ?? 0) + weight)
    sums.set(item.domain, sum)
  }

  // 新条目的向量只算一次（原实现每个域重复算）
  const entryVec = vectorOf(termFrequencies(entry), idf)

  const ranked: Array<{ domain: string; score: number }> = []
  for (const [domain, sum] of sums) {
    let norm = 0
    for (const weight of sum.values()) norm += weight * weight
    norm = Math.sqrt(norm) || 1
    const unit: Vec = new Map()
    for (const [term, weight] of sum) unit.set(term, weight / norm)
    ranked.push({ domain, score: cosine(entryVec, unit) })
  }
  ranked.sort((a, b) => b.score - a.score)

  const best = ranked[0]
  const runnerUp = ranked[1]?.score ?? 0

  // 1) 标签种子优先：标签是人工声明，比内容推断可靠（原顺序是内容优先、标签兜底，会把 opencode/plugin 被内容拉走）
  const seed = seedDomain(entry)
  if (seed) {
    return { domain: seed, score: best?.score ?? 0, nearest: best?.domain ?? seed, created: false, via: "tag" }
  }

  // 2) 质心最近邻（阈值 + 领先幅度不变）
  if (best && best.score >= DOMAIN_ASSIGN_MIN && best.score >= runnerUp * DOMAIN_ASSIGN_MARGIN) {
    return { domain: best.domain, score: best.score, nearest: best.domain, created: false, via: "content" }
  }

  // 3) 过三闸才允许新建域
  if (canCreateDomain(entry, new Set(sums.keys()))) {
    const name = newDomainName(
      entry,
      ranked.map((row) => row.domain),
    )
    if (name !== "unclassified") {
      const reused = ranked.find((row) => row.domain === name)
      if (reused) {
        return { domain: reused.domain, score: reused.score, nearest: reused.domain, created: false, via: "content" }
      }
      return {
        domain: name,
        score: best?.score ?? 0,
        nearest: (best?.domain as string) ?? null,
        created: true,
        via: "new",
      }
    }
  }

  // 4) 不许新建：归最近域（要有正相似度），否则 unclassified
  if (best && best.score > 0) {
    return { domain: best.domain, score: best.score, nearest: best.domain, created: false, via: "content" }
  }
  return {
    domain: "unclassified",
    score: 0,
    nearest: (best?.domain as string) ?? null,
    created: false,
    via: "content",
  }
}

export type DomainMergeSuggestion = {
  domain: MemoryDomain
  /** 该域 active 条数 */
  count: number
  /** 建议并入的最近邻；没有可比较的其它域时为 null */
  target: MemoryDomain | null
  /** 与 target 的质心 cosine（0-1） */
  similarity: number
}

/**
 * 域健康：给孤儿域（active 条数 < 2）找最相似的「别的域」，供 audit 输出归并建议（只建议，不自动改）。
 * 画像算法与 autoDomain 同一套：按域聚合 tf-idf 质心，再算质心间 cosine。
 * orphanDomains 不传时按 entries 现算；传了就用传入的名单。
 */
export function suggestDomainMerges(entries: Entry[], orphanDomains?: string[]): DomainMergeSuggestion[] {
  const total = entries.length
  const domains = entries.map((entry) => domainOf(entry))
  const tfs = entries.map((entry) => termFrequencies(entry))

  const df = new Map<string, number>()
  for (const tf of tfs) {
    for (const term of tf.keys()) df.set(term, (df.get(term) ?? 0) + 1)
  }
  const idf = (term: string): number =>
    total === 0 ? 1 : Math.log(1 + total / (1 + (df.get(term) ?? 0)))

  const sums = new Map<string, Vec>()
  const activeCounts = new Map<string, number>()
  for (let index = 0; index < entries.length; index++) {
    const domain = domains[index]
    const vec = vectorOf(tfs[index], idf)
    const sum = sums.get(domain) ?? new Map<string, number>()
    for (const [term, weight] of vec) sum.set(term, (sum.get(term) ?? 0) + weight)
    sums.set(domain, sum)
    if (entries[index].status === "active") activeCounts.set(domain, (activeCounts.get(domain) ?? 0) + 1)
  }

  const units = new Map<string, Vec>()
  for (const [domain, sum] of sums) {
    let norm = 0
    for (const weight of sum.values()) norm += weight * weight
    norm = Math.sqrt(norm) || 1
    const unit: Vec = new Map()
    for (const [term, weight] of sum) unit.set(term, weight / norm)
    units.set(domain, unit)
  }

  const orphanSet = new Set(
    orphanDomains ?? [...sums.keys()].filter((domain) => (activeCounts.get(domain) ?? 0) < 2),
  )
  const out: DomainMergeSuggestion[] = []
  for (const domain of [...orphanSet].sort()) {
    const own = units.get(domain)
    const count = activeCounts.get(domain) ?? 0
    if (!own) {
      out.push({ domain, count, target: null, similarity: 0 })
      continue
    }
    // 目标候选：其它域（unclassified 是兜底垃圾桶，不作为归并目标）；按名字排序保证确定性
    const candidates = [...units.keys()].filter((other) => other !== domain && other !== "unclassified").sort()
    let target: MemoryDomain | null = null
    let bestScore = 0
    for (const other of candidates) {
      const score = cosine(own, units.get(other) as Vec)
      if (target === null ? score > 0 : score > bestScore) {
        target = other
        bestScore = score
      }
    }
    out.push({ domain, count, target, similarity: target === null ? 0 : bestScore })
  }
  return out
}
