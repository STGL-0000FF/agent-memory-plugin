import type { Entry } from "./types.ts"
import type { Store } from "./storage.ts"
import { countOccurrences, terms } from "./text.ts"

/** 一条记忆参与打分的全部文本。 */
export function poolOf(entry: Entry): string {
  return `${entry.title} ${entry.tags.join(" ")} ${entry.projects.join(" ")} ${entry.body}`.toLowerCase()
}

/**
 * 中文同义词 / 近义表达。纯词法检索最大的短板是"换个说法就丢"：
 * 实测「时间不准怎么校准」查不到「校时」那条、「搬家」查不到「迁移」那条。
 * 这里在查询时按子串命中做一层扩展（权重 0.55，不压过原词）。
 */
const SYNONYMS: Record<string, string[]> = {
  迁移: ["搬家", "搬迁", "搬过去", "换电脑", "换机器"],
  搬家: ["迁移", "搬迁", "换电脑"],
  搬: ["迁移", "搬家", "搬迁"],
  校准: ["校时", "对时", "时间同步"],
  校时: ["校准", "对时", "时间同步"],
  对时: ["校时", "校准"],
  时间不准: ["校时", "时间同步"],
  成本: ["费用", "花费", "费钱", "贵"],
  费钱: ["成本", "费用", "贵"],
  贵: ["成本", "费用"],
  费用: ["成本", "花费"],
  报错: ["错误", "异常", "失败"],
  错误: ["报错", "异常"],
  删除: ["删掉", "移除", "清理"],
  清理: ["删除", "清掉"],
  检索: ["搜索", "查询", "查找"],
  搜索: ["检索", "查询"],
  模板: ["模版", "格式"],
  模版: ["模板", "格式"],
  纪要: ["会议纪要", "记录"],
  配置: ["设置", "config"],
  设置: ["配置"],
  软件: ["工具", "客户端"],
  电脑: ["机器", "本机", "设备"],
  密码: ["口令"],
  口径: ["规则", "标准"],
  踩坑: ["坑", "故障"],
  插件: ["plugin", "扩展"],
}

/** 双向注册：已有键值自动互加反向映射（如 插件 ↔ plugin、配置 ↔ config），不用手写两份。 */
function buildSynonymIndex(table: Record<string, string[]>): Map<string, string[]> {
  const index = new Map<string, string[]>()
  const add = (from: string, to: string) => {
    const key = from.toLowerCase()
    const value = to.toLowerCase()
    if (!key || !value || key === value) return
    const list = index.get(key) ?? []
    if (!list.includes(value)) list.push(value)
    index.set(key, list)
  }
  for (const [key, extras] of Object.entries(table)) {
    for (const extra of extras) {
      add(key, extra)
      add(extra, key)
    }
  }
  return index
}

const SYNONYM_INDEX = buildSynonymIndex(SYNONYMS)

export function expandNeedles(query: string): Array<{ term: string; weight: number }> {
  const primary = Array.from(new Set(terms(query)))
  const out: Array<{ term: string; weight: number }> = primary.map((term) => ({ term, weight: 1 }))
  const seen = new Set(primary)
  const lower = query.toLowerCase()
  for (const [key, extras] of SYNONYM_INDEX) {
    if (!lower.includes(key)) continue
    for (const extra of extras) {
      // 扩展词先拆词：中文长词拆 bigram 才能命中（如「时间同步」→ 时间/间同/同步）
      for (const term of terms(extra)) {
        if (seen.has(term)) continue
        seen.add(term)
        out.push({ term, weight: 0.55 })
      }
    }
  }
  return out
}

/**
 * 检索词的 IDF 权重：越常见的词权重越低（"项目""opencode"这类词不该主导排序）。
 * 归一化到 (0,1]，语料为空时给 1。
 */
export function idfWeights(needles: Array<{ term: string; weight: number }>, corpus: readonly string[]): Map<string, number> {
  const total = corpus.length
  const weights = new Map<string, number>()
  for (const { term } of needles) {
    if (total === 0) {
      weights.set(term, 1)
      continue
    }
    let df = 0
    for (const pool of corpus) if (pool.includes(term)) df++
    weights.set(term, Math.log(1 + total / (1 + df)) / Math.log(1 + total))
  }
  return weights
}

export function scoreEntry(
  entry: Entry,
  needles: Array<{ term: string; weight: number }>,
  weights: Map<string, number>,
): number {
  const title = entry.title.toLowerCase()
  const tags = entry.tags.join(" ").toLowerCase()
  const projects = entry.projects.join(" ").toLowerCase()
  const body = entry.body.toLowerCase()
  let score = 0
  for (const { term, weight } of needles) {
    let raw = 0
    if (title.includes(term)) raw += 4
    if (tags.includes(term)) raw += 3
    if (projects.includes(term)) raw += 2
    raw += Math.min(countOccurrences(body, term), 5)
    score += raw * (weights.get(term) ?? 1) * weight
  }
  return score
}

/** 找标题/标签高度重合的条目（跨两层），避免同一件事被反复记录。 */
export function similarEntries(
  entry: Entry,
  candidates: Array<{ store: Store; entry: Entry }>,
  limit = 2,
): Array<{ store: Store; entry: Entry }> {
  const own = Array.from(new Set(terms(entry.title))).filter((term) => term.length >= 2)
  if (own.length === 0) return []

  const others = candidates
    .filter((row) => row.entry.id !== entry.id)
    .map((row) => ({
      row,
      pool: `${row.entry.title} ${row.entry.tags.join(" ")}`.toLowerCase(),
    }))

  // 高频词（出现在半数以上条目里）不具区分度，比如环境里的 "opencode"、"项目"。
  const corpus = others.length
  const isGeneric = (term: string) => {
    if (corpus < 3) return false
    const df = others.filter((item) => item.pool.includes(term)).length
    return df >= Math.max(2, Math.ceil(corpus / 2))
  }
  const discriminative = own.filter((term) => !isGeneric(term))
  const needlesForCompare = discriminative.length >= 2 ? discriminative : own

  return others
    .map((item) => {
      const hits = needlesForCompare.filter((term) => item.pool.includes(term)).length
      return { row: item.row, hits, ratio: hits / needlesForCompare.length }
    })
    .filter((item) => item.hits >= 2 || item.ratio >= 0.5)
    .sort((a, b) => b.ratio - a.ratio)
    .slice(0, limit)
    .map((item) => item.row)
}
