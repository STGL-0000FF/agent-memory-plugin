/**
 * 定期记忆复盘体检（Memory Review）—— UPGRADE-PLAN §11.2（T7-4 ~ T7-10）。
 *
 * 提醒制（不用 cron 后台跑）：setup 初始化 review-state.json；context 钩子到期且当天没提醒过时注入一句提醒；
 * 会话里的模型调用 memory_review → runReview 按确定性规则做自动整理（一律可恢复、写日志、幂等）：
 *   T7-5 升降级：近 30 天 hits ≥5 → 自动 pin（pinned_by: review；只与其他自动 pin 共享预算 HOT_AUTO_LIMIT/800 字符，
 *        手工 pin 全展示不占额）；预算满时可置换掉 (hits30d, hitsTotal) 最低的既有自动 pin；review pin 90 天无使用 → unpin（人工 pin 不动）
 *   T7-6 遗忘：active、非 pinned、非 summary、updated ≥180 天且 ≥180 天未使用 → archive（单次 ≤10，永不 permanent）
 *   T7-7 近重复合并（保守阈值）/ 孤儿域归并 / 摘要过期与建摘要检查
 *   T7-8 跨项目晋升：多个登记项目层出现同主题 → 全局建「跨项目共性：…」或只加 related；签名防重复
 *   T7-9 报告 reviews/YYYYMMDD-HHmm.md + REVIEW.md + review-state.json；先算计划再执行；dry_run 不改
 *
 * 设计约束：
 *   - 其他登记的项目层（非当前项目）只读，唯一例外是 T7-8 晋升时的 related 回写；
 *   - 自动变更不修改条目的 updated（避免把陈旧条目"续命"、弄坏摘要过期判定），覆盖前的旧版本在 Store.write 的 history/ 快照里；
 *   - 全部输入注入（stores / now / dryRun），不依赖真实目录，便于临时目录 fixture 测试。
 */
import { createHash } from "node:crypto"
import { mkdir, readdir, readFile, rename, stat, unlink, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import { basename, dirname, join, resolve } from "node:path"
import {
  DEFAULT_DOMAINS,
  HOT_AUTO_LIMIT,
  HOT_AUTO_TOTAL_CHARS,
  HOT_HEADER,
  HOT_LINE_CHARS,
  SUMMARY_SUGGEST_MIN,
} from "./types.ts"
import type { Entry, Tier } from "./types.ts"
import { hash6, oneLine, slugify, terms } from "./text.ts"
import { domainOf, suggestDomainMerges } from "./domain.ts"
import { Store } from "./storage.ts"
import { formatSourceSummary, summarizeSources } from "./source.ts"
import type { SourceSummary } from "./source.ts"
import { formatToolRefs, toolRef } from "./tools.ts"
import type { ToolRefStyle } from "./tools.ts"

// ------------------------------------------------------------------ 常量（阈值都可调）

const DAY_MS = 86400000

export const REVIEW_STATE_FILE = "review-state.json"
export const PROJECTS_FILE = "projects.json"
export const REVIEW_REPORT_DIR = "reviews"
export const REVIEW_SUMMARY_FILE = "REVIEW.md"

export const REVIEW_INTERVAL_DAYS = 7
export const REVIEW_MAX_SIGNATURES = 500

/** T7-5：近 30 天使用 ≥ 该值 → 自动 pin */
export const PIN_MIN_HITS_30D = 5
/** T7-5：pinned_by=review 且该天数内无使用 → 自动 unpin */
export const UNPIN_IDLE_DAYS = 90
/** T7-6：updated 与最后使用都早于该天数 → 归档 */
export const FORGET_IDLE_DAYS = 180
/** T7-6：单次归档上限 */
export const FORGET_MAX_PER_RUN = 10
/** T7-7：近重复合并阈值（标题词元 Jaccard / 正文词元 Jaccard） */
export const MERGE_TITLE_JACCARD = 0.75
export const MERGE_BODY_JACCARD = 0.85
/** T7-7：仅报告不动的「待合并候选」标题相似度下限 */
export const MERGE_CANDIDATE_TITLE_JACCARD = 0.5
/** T7-7：孤儿域并入的质心相似度下限 */
export const ORPHAN_MERGE_MIN_SIM = 0.25
/** T7-8：跨项目同主题判定（标签交集 + 标题 Jaccard，或纯标题 Jaccard） */
export const PROMO_TAG_TITLE_JACCARD = 0.35
export const PROMO_TITLE_JACCARD = 0.6
/** T7-8：晋升新建的全局条目标题前缀 */
export const PROMOTED_TITLE_PREFIX = "跨项目共性："
/** 只有 pinned_by 等于该值的 pin 才是 review 自动 pin 的 */
export const REVIEW_PIN_SOURCE = "review"

const REPORT_MAX_LINES = 20

// ------------------------------------------------------------------ 类型

export type ReviewState = {
  interval_days: number
  last_run: string | null
  next_due: string
  last_reminded_date: string | null
  promoted_signatures: string[]
  /**
   * 定时自动复盘（服务器场景，由 CLI `schedule` 安装 systemd timer 时写入）。
   * 启用时 context 钩子的到期提醒不再触发（避免和定时任务重复）；手动 memory_review 不受影响。
   */
  schedule?: ReviewSchedule
}

export type ReviewSchedule = {
  enabled: boolean
  /** 本地时间 HH:MM（24 小时制，定时器每天在这个点醒来；是否真跑看 next_due） */
  time: string
  /** 间隔天数（= interval_days） */
  every_days: number
}

/** 本地时间 HH:MM（00:00–23:59） */
export const SCHEDULE_TIME_PATTERN = /^([01]\d|2[0-3]):[0-5]\d$/

export type EntryStat = {
  group: string
  label: string
  id: string
  title: string
  domain: string
  type: Entry["type"]
  status: Entry["status"]
  pinned: boolean
  pinnedBy?: string
  updated: string
  ageDays: number | null
  hitsTotal: number
  hits30d: number
  lastUsed: string | null
}

export type ReviewChanges = {
  pinned: Array<{ group: string; id: string; hits30d: number; hitsTotal: number; replaced?: string }>
  unpinned: Array<{
    group: string
    id: string
    lastUsed: string | null
    /** idle = ≥90 天无使用；displaced = 被更高使用候选置换出自动热层池 */
    reason?: "idle" | "displaced"
    /** reason=displaced 时：置换它的候选 id */
    replacedBy?: string
  }>
  merged: Array<{ group: string; id: string; supersededBy: string; titleJ: number; bodyJ: number }>
  domains: Array<{ group: string; id: string; from: string; to: string; similarity: number }>
  archived: Array<{ group: string; id: string; reason: string }>
  promoted: Array<{ signature: string; globalId: string; created: boolean; sources: string[] }>
  /** 实际执行了多少次 store.write（dry_run 恒为 0） */
  written: number
}

export type ReviewCandidates = {
  pin: string[]
  pinBudgetSkipped: string[]
  unpin: string[]
  forget: string[]
  autoMerge: Array<{ group: string; oldId: string; canonicalId: string; titleJ: number; bodyJ: number }>
  mergeReview: Array<{ group: string; a: string; b: string; titleJ: number; bodyJ: number }>
  orphanMerge: Array<{ domain: string; target: string; similarity: number; entries: string[] }>
  orphanSkipped: Array<{ domain: string; target: string | null; similarity: number; reason: string }>
  promotions: Array<{ signature: string; sources: string[]; action: "create" | "related" }>
  skippedPromoted: string[]
  staleSummaries: Array<{ group: string; id: string; newer: string[] }>
  summarySuggestions: Array<{ group: string; label: string; tier: Tier; domain: string; count: number; covers: string[] }>
}

export type ReviewStats = {
  total: number
  before: number
  after: number
  byGroup: Array<{ key: string; label: string; before: number; after: number }>
  entries: EntryStat[]
}

export type ReviewResult = {
  dryRun: boolean
  today: string
  /** 非 dry_run 且报告写成功时才有 */
  reportPath?: string
  state: ReviewState
  /** dry_run 时是「计划要做的变更」（未执行）；写完报告和 state 之前的状态见 stateBefore */
  changes: ReviewChanges
  candidates: ReviewCandidates
  stats: ReviewStats
  errors: string[]
  summaryText: string
}

export type ReviewOptions = {
  globalStore: Store
  /** 当前项目层（可选）：参与 pin/merge/归档；其他登记项目层只读 */
  projectStore?: Store
  now?: Date
  dryRun?: boolean
  projectsPath?: string
  statePath?: string
  /** 报告里工具名的写法（默认 mcp = memory_<name>；OpenCode 适配器传 "opencode" → tools.memory.<name>） */
  toolRefStyle?: ToolRefStyle
}

// ------------------------------------------------------------------ 基础工具

function errorText(error: unknown): string {
  return (error as { message?: string })?.message ?? String(error)
}

function codeOf(error: unknown): string | undefined {
  return (error as { code?: string })?.code
}

function round2(value: number): number {
  return Math.round(value * 100) / 100
}

function compareStr(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

function pathKey(path: string): string {
  const abs = resolve(path)
  return process.platform === "win32" ? abs.toLowerCase() : abs
}

function expandTilde(input: string): string {
  if (input === "~") return homedir()
  if (input.startsWith("~/") || input.startsWith("~\\")) return join(homedir(), input.slice(2))
  return input
}

/** 本地日期 YYYY-MM-DD（不用 UTC：提醒按用户本地"今天"算） */
export function localDate(date: Date): string {
  const y = date.getFullYear()
  const m = String(date.getMonth() + 1).padStart(2, "0")
  const d = String(date.getDate()).padStart(2, "0")
  return `${y}-${m}-${d}`
}

function localTime(date: Date): string {
  return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`
}

/** 本地日期 + n 天（按本地日历加，避免时区漂移） */
export function addDays(dateStr: string, days: number): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateStr)
  if (!m) return dateStr
  return localDate(new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + days))
}

export function isDateString(value: unknown): value is string {
  if (typeof value !== "string") return false
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value)
  if (!m) return false
  const year = Number(m[1])
  const month = Number(m[2])
  const day = Number(m[3])
  if (month < 1 || month > 12 || day < 1 || day > 31) return false
  const d = new Date(year, month - 1, day)
  return d.getFullYear() === year && d.getMonth() === month - 1 && d.getDate() === day
}

/** ISO 时间戳到 now 的天数；无效返回 null */
export function ageDays(iso: string | null | undefined, nowMs: number): number | null {
  if (!iso) return null
  const t = Date.parse(iso)
  if (!Number.isFinite(t)) return null
  return (nowMs - t) / DAY_MS
}

async function atomicWrite(path: string, data: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true })
  const tmp = `${path}.${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}.tmp`
  try {
    await writeFile(tmp, data, "utf8")
    await rename(tmp, path)
  } catch (error) {
    await unlink(tmp).catch(() => undefined)
    throw error
  }
}

async function fileExists(path: string): Promise<boolean> {
  try {
    await stat(path)
    return true
  } catch {
    return false
  }
}

function termSet(text: string): Set<string> {
  return new Set(terms(text))
}

function jaccard(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0
  const [small, big] = a.size <= b.size ? [a, b] : [b, a]
  let inter = 0
  for (const term of small) if (big.has(term)) inter++
  const union = a.size + b.size - inter
  return union === 0 ? 0 : inter / union
}

// ------------------------------------------------------------------ review-state.json（T7-9 / T7-10）

export function defaultReviewState(today: string, intervalDays = REVIEW_INTERVAL_DAYS): ReviewState {
  return {
    interval_days: intervalDays,
    last_run: null,
    next_due: addDays(today, intervalDays),
    last_reminded_date: null,
    promoted_signatures: [],
  }
}

/** 容错解析：缺字段/错类型补默认；坏对象返回 null */
export function normalizeReviewState(raw: unknown, today: string): ReviewState | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null
  const obj = raw as Record<string, unknown>
  const rawInterval = Number(obj.interval_days)
  const interval =
    Number.isFinite(rawInterval) && rawInterval >= 1 && rawInterval <= 365
      ? Math.round(rawInterval)
      : REVIEW_INTERVAL_DAYS
  const lastRun = isDateString(obj.last_run) ? obj.last_run : null
  let nextDue: string
  if (isDateString(obj.next_due)) nextDue = obj.next_due
  else if (lastRun) nextDue = addDays(lastRun, interval)
  else nextDue = addDays(today, interval)
  const lastReminded = isDateString(obj.last_reminded_date) ? obj.last_reminded_date : null
  const sigs = Array.isArray(obj.promoted_signatures)
    ? obj.promoted_signatures.filter((item): item is string => typeof item === "string" && item.length > 0)
    : []
  let schedule: ReviewSchedule | undefined
  if (obj.schedule && typeof obj.schedule === "object" && !Array.isArray(obj.schedule)) {
    const rawSchedule = obj.schedule as Record<string, unknown>
    const time = typeof rawSchedule.time === "string" ? rawSchedule.time.trim() : ""
    if (rawSchedule.enabled === true && SCHEDULE_TIME_PATTERN.test(time)) {
      const rawEvery = Number(rawSchedule.every_days)
      const every =
        Number.isFinite(rawEvery) && rawEvery >= 1 && rawEvery <= 365 ? Math.round(rawEvery) : interval
      schedule = { enabled: true, time, every_days: every }
    }
  }
  return {
    interval_days: interval,
    last_run: lastRun,
    next_due: nextDue,
    last_reminded_date: lastReminded,
    promoted_signatures: Array.from(new Set(sigs)),
    ...(schedule ? { schedule } : {}),
  }
}

export async function readReviewStateFile(path: string, today: string): Promise<ReviewState | null> {
  let raw: string
  try {
    raw = await readFile(path, "utf8")
  } catch (error) {
    if (codeOf(error) !== "ENOENT") {
      console.error(`[memory] 读取 review-state 失败（${path}）：${errorText(error)}`)
    }
    return null
  }
  try {
    return normalizeReviewState(JSON.parse(raw), today)
  } catch (error) {
    console.error(`[memory] 解析 review-state 失败（${path}）：${errorText(error)}`)
    return null
  }
}

export async function writeReviewState(globalRoot: string, state: ReviewState, statePath?: string): Promise<string> {
  const path = statePath ?? join(globalRoot, REVIEW_STATE_FILE)
  await atomicWrite(path, `${JSON.stringify(state, null, 2)}\n`)
  return path
}

export function reviewStatePath(globalRoot: string): string {
  return join(globalRoot, REVIEW_STATE_FILE)
}

/**
 * setup 时调用：review-state.json 缺失（或损坏）就初始化 next_due = today + 7；
 * 已存在则原样保留。任何失败只记日志，不抛（不能拖垮插件 setup）。
 */
export async function ensureReviewState(globalRoot: string, now: Date = new Date()): Promise<ReviewState | null> {
  const today = localDate(now)
  const path = reviewStatePath(globalRoot)
  try {
    let exists = true
    try {
      await stat(path)
    } catch (error) {
      if (codeOf(error) === "ENOENT") exists = false
      else throw error
    }
    if (exists) {
      const existing = await readReviewStateFile(path, today)
      if (existing) return existing
      // 损坏：重写默认状态（promoted_signatures 丢失的风险在日志里说明）
      console.error(`[memory] review-state 内容无效，已重置为默认状态（${path}）`)
    }
    const state = defaultReviewState(today)
    await writeReviewState(globalRoot, state, path)
    clearReviewRemindCache(path)
    return state
  } catch (error) {
    console.error(`[memory] 初始化 review-state 失败：${errorText(error)}`)
    return null
  }
}

/**
 * 启用 / 更新定时自动复盘（服务器场景）：写 review-state.json 的 schedule 字段，
 * 并把 interval_days 设为 every_days、按 last_run 重算 next_due（不早于今天）。
 * 启用后 context 钩子的到期提醒自动停用（dueReminder 看到 schedule.enabled 返回 null）。
 */
export async function setReviewSchedule(
  globalRoot: string,
  options: { time: string; everyDays: number },
  now: Date = new Date(),
): Promise<ReviewState> {
  const time = String(options.time ?? "").trim()
  if (!SCHEDULE_TIME_PATTERN.test(time)) {
    throw new Error(`时间格式应为 HH:MM（00:00–23:59），收到：${JSON.stringify(options.time)}`)
  }
  const everyDays = Number(options.everyDays)
  if (!Number.isFinite(everyDays) || everyDays < 1 || everyDays > 365) {
    throw new Error(`间隔天数应为 1–365 的整数，收到：${JSON.stringify(options.everyDays)}`)
  }
  const every = Math.round(everyDays)
  const today = localDate(now)
  await ensureReviewState(globalRoot, now)
  const path = reviewStatePath(globalRoot)
  const existing = (await readReviewStateFile(path, today)) ?? defaultReviewState(today)
  const fromLastRun = existing.last_run ? addDays(existing.last_run, every) : today
  const state: ReviewState = {
    ...existing,
    interval_days: every,
    last_reminded_date: null,
    next_due: fromLastRun < today ? today : fromLastRun,
    schedule: { enabled: true, time, every_days: every },
  }
  await writeReviewState(globalRoot, state, path)
  clearReviewRemindCache(path)
  return state
}

/** 关闭定时自动复盘：移除 schedule 字段（context 钩子到期提醒恢复）。 */
export async function clearReviewSchedule(globalRoot: string, now: Date = new Date()): Promise<ReviewState> {
  const today = localDate(now)
  await ensureReviewState(globalRoot, now)
  const path = reviewStatePath(globalRoot)
  const existing = (await readReviewStateFile(path, today)) ?? defaultReviewState(today)
  const { schedule: _schedule, ...rest } = existing
  const state: ReviewState = { ...rest }
  await writeReviewState(globalRoot, state, path)
  clearReviewRemindCache(path)
  return state
}

// ------------------------------------------------------------------ 到点提醒（T7-10）

export function reviewReminderMessage(state: ReviewState): string {
  const last = state.last_run ?? "从未"
  return (
    `⏰ 记忆复盘到期（上次 ${last}，周期 ${state.interval_days} 天）：` +
    `请在本轮回复开头提醒用户跑记忆复盘（调用 ${toolRef("review", "opencode")} 即可）；同时告诉用户两点：` +
    `① 这个提醒的周期默认 7 天（当前 ${state.interval_days} 天），可以手动改：编辑 review-state.json 里的 interval_days，` +
    "next_due 为下次到期日；" +
    "② 也支持定时自动执行：运行 `node dist/cli.js schedule --time 03:00 --every 7`（几点、几天一跑自选），" +
    "开启后本钩子提醒会自动停用。只提醒，不要替用户跑。"
  )
}

export type ReminderDecision = { message: string; nextState: ReviewState }

/**
 * 纯判定：today ≥ next_due 且 today ≠ last_reminded_date → 到期（同一天最多一次）。
 * 日期非法 / 时钟回拨（today < next_due）一律不提醒。
 */
export function dueReminder(state: ReviewState | null | undefined, today: string): ReminderDecision | null {
  if (!state) return null
  // 开了定时自动复盘（服务器场景）→ 钩子不再提醒，由定时任务在到期时自动跑
  if (state.schedule?.enabled) return null
  if (!isDateString(today) || !isDateString(state.next_due)) return null
  if (today < state.next_due) return null
  if (state.last_reminded_date === today) return null
  return {
    message: reviewReminderMessage(state),
    nextState: { ...state, last_reminded_date: today },
  }
}

// 进程内缓存：同一天内、state 文件 mtime/size 没变就不再解析（每请求最多一次 stat；手改文件 mtime 变了会自动重读；
// 跨日自动失效重新判定，保证"没跑就每天继续提醒"）
type RemindCacheEntry = { date: string; mtimeMs: number; ctimeMs: number; size: number }
const remindCache = new Map<string, RemindCacheEntry>()

export function clearReviewRemindCache(statePath?: string): void {
  if (statePath) remindCache.delete(statePath)
  else remindCache.clear()
}

function rememberFile(path: string, info: { mtimeMs: number; ctimeMs: number; size: number }, today: string): void {
  remindCache.set(path, { date: today, mtimeMs: info.mtimeMs, ctimeMs: info.ctimeMs, size: info.size })
}

export type RemindOptions = { statePath?: string; useCache?: boolean }

/**
 * context 钩子调用：到期且今天还没提醒过 → 先原子写 last_reminded_date=today，再返回提醒文案；否则 null。
 * 失败静默（console.error）不抛；写失败也只记一次缓存，不刷屏。
 */
export async function maybeRemindReview(
  globalRoot: string,
  now: Date = new Date(),
  options?: RemindOptions,
): Promise<string | null> {
  const path = options?.statePath ?? reviewStatePath(globalRoot)
  const useCache = options?.useCache !== false
  const today = localDate(now)
  let info: { mtimeMs: number; ctimeMs: number; size: number }
  try {
    info = await stat(path)
  } catch (error) {
    if (codeOf(error) !== "ENOENT") {
      console.error(`[memory] 检查 review 提醒失败：${errorText(error)}`)
    }
    return null
  }
  const cached = remindCache.get(path)
  if (
    useCache &&
    cached &&
    cached.date === today &&
    cached.mtimeMs === info.mtimeMs &&
    cached.ctimeMs === info.ctimeMs &&
    cached.size === info.size
  ) {
    return null
  }
  const state = await readReviewStateFile(path, today)
  if (!state) {
    if (useCache) rememberFile(path, info, today)
    return null
  }
  const decision = dueReminder(state, today)
  if (!decision) {
    if (useCache) rememberFile(path, info, today)
    return null
  }
  try {
    await writeReviewState(globalRoot, decision.nextState, path)
  } catch (error) {
    console.error(`[memory] 写入 review 提醒状态失败：${errorText(error)}`)
    if (useCache) rememberFile(path, info, today)
    return null
  }
  if (useCache) {
    try {
      rememberFile(path, await stat(path), today)
    } catch {
      remindCache.delete(path)
    }
  }
  return decision.message
}

// ------------------------------------------------------------------ projects.json（T7-8 项目登记表）

function dedupePaths(paths: string[]): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const item of paths) {
    const key = pathKey(item)
    if (seen.has(key)) continue
    seen.add(key)
    out.push(resolve(item))
  }
  return out
}

/**
 * 读 `<globalRoot>/projects.json`：`{ "projects": ["<项目 memory 根绝对路径>", ...] }`
 * （也兼容直接是字符串数组）。缺失 / 坏 JSON / 字段类型不对 → 返回 []，不抛。
 */
export async function readProjectsRegistry(globalRoot: string, projectsPath?: string): Promise<string[]> {
  const path = projectsPath ?? join(globalRoot, PROJECTS_FILE)
  let raw: string
  try {
    raw = await readFile(path, "utf8")
  } catch (error) {
    if (codeOf(error) !== "ENOENT") {
      console.error(`[memory] 读取 projects.json 失败（${path}）：${errorText(error)}`)
    }
    return []
  }
  try {
    const parsed = JSON.parse(raw) as unknown
    const list = Array.isArray(parsed) ? parsed : (parsed as { projects?: unknown } | null)?.projects
    if (!Array.isArray(list)) return []
    const out: string[] = []
    for (const item of list) {
      if (typeof item !== "string") continue
      const clean = item.trim()
      if (!clean) continue
      out.push(expandTilde(clean))
    }
    return dedupePaths(out)
  } catch (error) {
    console.error(`[memory] 解析 projects.json 失败（已忽略）：${errorText(error)}`)
    return []
  }
}

/**
 * setup 时登记当前项目层：只有项目层目录已存在（readdir 能读到）才登记；去重；失败只记日志、返回 false。
 * 文件可手改（去重后整份重写）。
 */
export async function registerProject(globalRoot: string, projectRoot: string): Promise<boolean> {
  try {
    await readdir(projectRoot)
  } catch {
    return false
  }
  try {
    const existing = await readProjectsRegistry(globalRoot)
    const key = pathKey(projectRoot)
    if (existing.some((item) => pathKey(item) === key)) return false
    const next = [...existing, resolve(projectRoot)]
    await atomicWrite(join(globalRoot, PROJECTS_FILE), `${JSON.stringify({ projects: next }, null, 2)}\n`)
    return true
  } catch (error) {
    console.error(`[memory] 登记项目层失败（${projectRoot}）：${errorText(error)}`)
    return false
  }
}

// ------------------------------------------------------------------ 语料 / 热层模拟 / 晋升判定

type GroupKind = "global" | "current" | "other"

type CorpusRow = {
  store: Store
  groupKey: string
  /** 全局唯一：`${groupKey}\u0000${id}` */
  key: string
  label: string
  /** 热层行里用的层标签：只有 全局 / 项目 两种（与 context 钩子一致） */
  hotLabel: string
  kind: GroupKind
  projectName: string
  entry: Entry
  hitsTotal: number
  hits30d: number
  lastUsed: string | null
  /** 本次 review 计划新建的全局条目（还没落盘） */
  synthetic: boolean
  /** 本次 review 计划归档 */
  archived: boolean
}

type Group = {
  store: Store
  key: string
  label: string
  hotLabel: string
  kind: GroupKind
  projectName: string
  rows: CorpusRow[]
  before: number
}

function projectNameOf(root: string): string {
  // root = <项目目录>/.opencode/memory
  return basename(dirname(dirname(root)))
}

function summarizeUsage(
  records: Array<{ ts: string; id: string; kind: string }>,
  nowMs: number,
): Map<string, { hitsTotal: number; hits30d: number; lastUsed: string | null }> {
  const cutoff = nowMs - 30 * DAY_MS
  const map = new Map<string, { hitsTotal: number; hits30d: number; lastUsed: string | null }>()
  for (const record of records) {
    const cur = map.get(record.id) ?? { hitsTotal: 0, hits30d: 0, lastUsed: null }
    cur.hitsTotal++
    const t = Date.parse(record.ts)
    if (Number.isFinite(t)) {
      if (t >= cutoff) cur.hits30d++
      const iso = new Date(t).toISOString()
      if (cur.lastUsed === null || iso > cur.lastUsed) cur.lastUsed = iso
    }
    map.set(record.id, cur)
  }
  return map
}

// ------------------------------------------------------------------ 热层渲染（index.ts context 钩子与 review 共用同一实现）

export type HotLayerRow = {
  /** 调用方唯一的行 key（如 `${groupKey}\u0000${id}`） */
  key: string
  /** 条目 id（展示在热层行里） */
  id: string
  /** 层标签：全局 / 项目 */
  label: string
  title: string
  /** 只有 "review" 才是自动 pin（受预算限制）；缺失或其他值 = 手工 pin（全部展示、不占额度） */
  pinnedBy?: string
}

export type HotLayerRender = {
  /** 没有任何行时为空串（调用方据此不注入） */
  text: string
  /** 已展示的手工 pin 行 key */
  shownManual: string[]
  /** 已展示的自动 pin 行 key */
  shownAuto: string[]
  /** 预算未展示的自动 pin 行 key（只统计自动 pin） */
  hiddenAuto: string[]
  /** 展示出来的全部行 key = shownManual + shownAuto */
  shown: string[]
}

function hotLineText(row: HotLayerRow): string {
  const rawTitle = row.title.length > HOT_LINE_CHARS ? `${row.title.slice(0, HOT_LINE_CHARS)}…` : row.title
  return `- [${row.label}] ${row.id} — ${rawTitle}`
}

function hotSuffix(hiddenAuto: number): string {
  return `\n…（还有 ${hiddenAuto} 条自动 pin 未展示）`
}

/**
 * 热层渲染（context 钩子与 review 预算模拟共用，保证行为完全一致）：
 *   [HOT_HEADER, ...手工 pin 全部（按原顺序，不占额度）, ...自动 pin（按原顺序，≤ HOT_AUTO_LIMIT 条且自动行字符 + suffix ≤ HOT_AUTO_TOTAL_CHARS）, suffix?]
 * - 手工 pin：`pinnedBy !== "review"`（缺失或任意其他值）→ 全部展示，不参与条数/字符预算；
 * - 自动 pin：`pinnedBy === "review"` → 每条成本 = 行文本长度 + 1（换行），预算只看自动行 + suffix，
 *   HOT_HEADER 与手工行不计入；
 * - 有自动 pin 未展示 → 追加 `\n…（还有 N 条自动 pin 未展示）`（N 只算自动 pin）。放不下下一条时停止（至少放得下已接受的）；
 * - 没有任何 pinned 行 → text = ""（不注入）。
 */
export function renderHotLayer(rows: HotLayerRow[], options: { toolRefStyle?: ToolRefStyle } = {}): HotLayerRender {
  if (rows.length === 0) return { text: "", shownManual: [], shownAuto: [], hiddenAuto: [], shown: [] }
  const manual = rows.filter((row) => row.pinnedBy !== REVIEW_PIN_SOURCE)
  const auto = rows.filter((row) => row.pinnedBy === REVIEW_PIN_SOURCE)

  // 标题里的「正文用 memory_read 读」按宿主改写：OpenCode → tools.memory.read（默认 mcp 保持平铺名）
  const lines = [formatToolRefs(HOT_HEADER, options.toolRefStyle ?? "mcp")]
  const shownManual: string[] = []
  for (const row of manual) {
    lines.push(hotLineText(row))
    shownManual.push(row.key)
  }

  const shownAuto: string[] = []
  let autoUsed = 0
  for (const row of auto) {
    if (shownAuto.length >= HOT_AUTO_LIMIT) break
    const line = hotLineText(row)
    const cost = line.length + 1
    const remainingAfter = auto.length - (shownAuto.length + 1)
    const suffixAfter = remainingAfter > 0 ? hotSuffix(remainingAfter).length : 0
    if (autoUsed + cost + suffixAfter > HOT_AUTO_TOTAL_CHARS) break
    lines.push(line)
    shownAuto.push(row.key)
    autoUsed += cost
  }
  const hidden = auto.length - shownAuto.length
  const suffix = hidden > 0 ? hotSuffix(hidden) : ""
  const hiddenAuto = auto.slice(shownAuto.length).map((row) => row.key)
  const text = `${lines.join("\n")}${suffix}`
  return { text, shownManual, shownAuto, hiddenAuto, shown: [...shownManual, ...shownAuto] }
}

type Topic = { title: string; tags: string[] }

/** 跨项目同主题判定：标签交集非空且标题 Jaccard ≥0.35，或标题 Jaccard ≥0.6 */
function promoScore(a: Topic, b: Topic): { titleJ: number; tagOverlap: boolean; match: boolean } {
  const titleJ = jaccard(termSet(a.title), termSet(b.title))
  const tagOverlap = a.tags.some((tag) => b.tags.includes(tag))
  return { titleJ, tagOverlap, match: titleJ >= PROMO_TITLE_JACCARD || (tagOverlap && titleJ >= PROMO_TAG_TITLE_JACCARD) }
}

/** 稳定签名：来源（groupKey#id + 标题词元集合）排序后 sha1 前 16 位 */
function promotionSignature(members: CorpusRow[]): string {
  const parts = members
    .map(
      (row) =>
        `${row.groupKey}#${row.entry.id}@${Array.from(termSet(row.entry.title)).sort().join(",")}`,
    )
    .sort()
  return createHash("sha1").update(parts.join("|")).digest("hex").slice(0, 16)
}

function compareCanonical(a: CorpusRow, b: CorpusRow): number {
  if (a.entry.updated !== b.entry.updated) return a.entry.updated < b.entry.updated ? 1 : -1
  if (a.entry.body.length !== b.entry.body.length) return b.entry.body.length - a.entry.body.length
  return compareStr(a.entry.id, b.entry.id)
}

function compareRows(a: CorpusRow, b: CorpusRow): number {
  return compareStr(a.groupKey, b.groupKey) || compareStr(a.entry.id, b.entry.id)
}

function rowRef(row: CorpusRow): string {
  return `[${row.label}] ${row.entry.id}`
}

function buildPromotedEntry(
  id: string,
  signature: string,
  members: CorpusRow[],
  rep: CorpusRow,
  timestamp: string,
): Entry {
  const tags: string[] = []
  const projects: string[] = []
  for (const member of members) {
    for (const tag of member.entry.tags) if (!tags.includes(tag)) tags.push(tag)
    if (member.projectName && !projects.includes(member.projectName)) projects.push(member.projectName)
    for (const project of member.entry.projects) if (!projects.includes(project)) projects.push(project)
  }
  // 共同 domain：多数票；并列取 members 顺序靠前者（deterministic）
  const counts = new Map<string, number>()
  for (const member of members) {
    const d = domainOf(member.entry)
    counts.set(d, (counts.get(d) ?? 0) + 1)
  }
  let domain = domainOf(rep.entry)
  let bestCount = -1
  for (const member of members) {
    const d = domainOf(member.entry)
    const count = counts.get(d) ?? 0
    if (count > bestCount) {
      bestCount = count
      domain = d
    }
  }
  const bodyLines: string[] = [
    "多个项目层出现同一主题，由记忆复盘自动晋升为全局共性条目。",
    `晋升签名: ${signature}`,
    "",
    "来源：",
  ]
  for (const member of members) {
    const label = member.kind === "current" ? "项目" : `项目:${member.projectName}`
    bodyLines.push(`- [${label}] ${member.projectName} · ${member.entry.id} — ${oneLine(member.entry.title)}`)
  }
  const excerpt = oneLine(rep.entry.body)
  if (excerpt) {
    bodyLines.push("", `代表内容（摘自 ${rep.entry.id}）：`, excerpt.length > 300 ? `${excerpt.slice(0, 300)}…` : excerpt)
  }
  return {
    id,
    tier: "global",
    title: `${PROMOTED_TITLE_PREFIX}${oneLine(rep.entry.title)}`,
    tags,
    projects,
    created: timestamp,
    updated: timestamp,
    pinned: false,
    domain,
    domainVia: "content",
    type: "fact",
    status: "active",
    covers: [],
    related: members.map((member) => member.entry.id),
    body: bodyLines.join("\n"),
  }
}

// ------------------------------------------------------------------ runReview（T7-4 ~ T7-9）

type PendingWrite = { row: CorpusRow; reasons: string[] }
type PinRecord = { row: CorpusRow; hits30d: number; hitsTotal: number; replaced?: string }
type UnpinRecord = {
  row: CorpusRow
  lastUsed: string | null
  reason: "idle" | "displaced"
  replacedBy?: string
}
type MergeRecord = { group: Group; row: CorpusRow; canonical: CorpusRow; titleJ: number; bodyJ: number }
type DomainRecord = { group: Group; row: CorpusRow; from: string; to: string; similarity: number }
type ForgetRecord = { group: Group; row: CorpusRow }
type PromoteRecord = {
  signature: string
  members: CorpusRow[]
  rep: CorpusRow
  existing?: CorpusRow
  newEntry?: Entry
  plannedId: string
  actualId: string
  created: boolean
  failed: boolean
}

export async function runReview(options: ReviewOptions): Promise<ReviewResult> {
  const { globalStore, projectStore } = options
  const globalRoot = globalStore.rootDirectory
  const now = options.now ?? new Date()
  const nowMs = now.getTime()
  const today = localDate(now)
  const dryRun = options.dryRun === true
  const statePath = options.statePath ?? reviewStatePath(globalRoot)

  const errors: string[] = []
  const existingState = (await readReviewStateFile(statePath, today)) ?? defaultReviewState(today)
  const stateBefore: ReviewState = { ...existingState, promoted_signatures: [...existingState.promoted_signatures] }

  // ---- 1) 语料：全局 + 当前项目 + 注册表中其他存在的项目层

  const loadGroup = async (kind: GroupKind, store: Store): Promise<Group> => {
    const key = kind === "global" ? "global" : pathKey(store.rootDirectory)
    const projectName = kind === "global" ? "" : projectNameOf(store.rootDirectory)
    const label = kind === "global" ? "全局" : kind === "current" ? "项目" : `项目:${projectName}`
    const hotLabel = kind === "global" ? "全局" : "项目"
    const entries = await store.list()
    const usage = summarizeUsage(await store.usageRecords(), nowMs)
    const rows: CorpusRow[] = entries.map((entry) => {
      const stat = usage.get(entry.id) ?? { hitsTotal: 0, hits30d: 0, lastUsed: null }
      return {
        store,
        groupKey: key,
        key: `${key}\u0000${entry.id}`,
        label,
        hotLabel,
        kind,
        projectName,
        entry,
        hitsTotal: stat.hitsTotal,
        hits30d: stat.hits30d,
        lastUsed: stat.lastUsed,
        synthetic: false,
        archived: false,
      }
    })
    return { store, key, label, hotLabel, kind, projectName, rows, before: rows.length }
  }

  const globalGroup = await loadGroup("global", globalStore)
  const groups: Group[] = [globalGroup]
  const projectGroups: Group[] = []
  let currentProjectGroup: Group | undefined
  const seenProjectKeys = new Set<string>([pathKey(globalRoot)])
  if (projectStore) {
    const key = pathKey(projectStore.rootDirectory)
    seenProjectKeys.add(key)
    currentProjectGroup = await loadGroup("current", projectStore)
    projectGroups.push(currentProjectGroup)
    groups.push(currentProjectGroup)
  }
  const registered = await readProjectsRegistry(globalRoot, options.projectsPath)
  for (const root of registered) {
    const key = pathKey(root)
    if (seenProjectKeys.has(key)) continue
    seenProjectKeys.add(key)
    try {
      await readdir(root)
    } catch {
      continue
    }
    const group = await loadGroup("other", new Store("project", root))
    projectGroups.push(group)
    groups.push(group)
  }
  const groupByKey = new Map(groups.map((group) => [group.key, group] as const))
  const writableGroups = groups.filter((group) => group.kind !== "other")

  const allRows = groups.flatMap((group) => group.rows).sort(compareRows)
  const writableRows = allRows.filter((row) => row.kind !== "other")

  // 运行前统计快照（在计划执行前采集，之后 row.entry 会被改）
  const entryStats: EntryStat[] = allRows.map((row) => ({
    group: row.groupKey,
    label: row.label,
    id: row.entry.id,
    title: row.entry.title,
    domain: domainOf(row.entry),
    type: row.entry.type,
    status: row.entry.status,
    pinned: row.entry.pinned,
    pinnedBy: row.entry.pinnedBy,
    updated: row.entry.updated,
    ageDays: ageDays(row.entry.updated, nowMs),
    hitsTotal: row.hitsTotal,
    hits30d: row.hits30d,
    lastUsed: row.lastUsed,
  }))

  // 待写队列：同一行多个原因合并成一次 write
  const pending = new Map<string, PendingWrite>()
  const markWrite = (row: CorpusRow, reason: string): void => {
    if (row.synthetic) return
    const cur = pending.get(row.key)
    if (cur) {
      if (!cur.reasons.includes(reason)) cur.reasons.push(reason)
    } else {
      pending.set(row.key, { row, reasons: [reason] })
    }
  }

  // ---- 2) 计划：先算完再执行

  // ---- T7-5 降：自动 pin（pinned_by=review）且 ≥90 天无使用 → 取消 pin（手工 pin 永不自动降）
  const unpinRecords: UnpinRecord[] = []
  for (const row of writableRows) {
    if (row.entry.status !== "active" || !row.entry.pinned || row.entry.pinnedBy !== REVIEW_PIN_SOURCE) continue
    if (row.lastUsed !== null) {
      const lastAge = ageDays(row.lastUsed, nowMs)
      if (lastAge !== null && lastAge < UNPIN_IDLE_DAYS) continue
    }
    unpinRecords.push({ row, lastUsed: row.lastUsed, reason: "idle" })
    row.entry.pinned = false
    delete row.entry.pinnedBy
    markWrite(row, "unpin")
  }

  // ---- T7-5 升：active、未 pin、非 summary、近 30 天 hits ≥5 → 自动 pin（只与自动 pin 共享预算；满时可置换最低者）
  /** 该条目所在上下文的 view：全局 → [当前项目, 全局]；项目 → [该项目, 全局]（与 context 钩子的 stores 顺序一致） */
  const viewGroupsFor = (candidate: CorpusRow): Group[] => {
    if (candidate.groupKey === "global") {
      return currentProjectGroup ? [currentProjectGroup, globalGroup] : [globalGroup]
    }
    const own = groupByKey.get(candidate.groupKey)
    return own ? [own, globalGroup] : [globalGroup]
  }

  /**
   * 自动 pin 预算检查（与 context 钩子共用 renderHotLayer，算法/常量完全一致）：
   * 该 view 里所有 `pinned && active && pinnedBy==="review"` 的条目都必须出现在 `shownAuto` 里
   * （HOT_AUTO_LIMIT 条 / 自动行 + suffix ≤ HOT_AUTO_TOTAL_CHARS；手工 pin 全展示、不参与）。
   */
  const autoPinnedFitInOwnContext = (candidate: CorpusRow): boolean => {
    const hotRows: HotLayerRow[] = []
    const autoKeys: string[] = []
    for (const group of viewGroupsFor(candidate)) {
      for (const row of group.rows) {
        if (row.archived || !row.entry.pinned || row.entry.status !== "active") continue
        hotRows.push({
          key: row.key,
          id: row.entry.id,
          label: group.hotLabel,
          title: row.entry.title,
          pinnedBy: row.entry.pinnedBy,
        })
        if (row.entry.pinnedBy === REVIEW_PIN_SOURCE) autoKeys.push(row.key)
      }
    }
    const shownAuto = new Set(renderHotLayer(hotRows).shownAuto)
    return autoKeys.every((key) => shownAuto.has(key))
  }

  const pinRecords: PinRecord[] = []
  const pinBudgetSkipped: CorpusRow[] = []
  const pinCandidates = writableRows
    .filter(
      (row) =>
        row.entry.status === "active" &&
        !row.entry.pinned &&
        row.entry.type !== "summary" &&
        row.hits30d >= PIN_MIN_HITS_30D,
    )
    .sort(
      (a, b) =>
        b.hits30d - a.hits30d ||
        b.hitsTotal - a.hitsTotal ||
        compareStr(b.lastUsed ?? "", a.lastUsed ?? "") ||
        compareStr(a.groupKey, b.groupKey) ||
        compareStr(a.entry.id, b.entry.id),
    )
  const allAcceptedStillFit = (): boolean => pinRecords.every((record) => autoPinnedFitInOwnContext(record.row))
  for (const row of pinCandidates) {
    row.entry.pinned = true
    row.entry.pinnedBy = REVIEW_PIN_SOURCE
    // 接受条件：加上它之后，该 view 里所有自动 pin（含本轮已接受的）都在自动预算内展示（手工 pin 不计）
    let fits = autoPinnedFitInOwnContext(row) && allAcceptedStillFit()
    if (fits) {
      pinRecords.push({ row, hits30d: row.hits30d, hitsTotal: row.hitsTotal })
      markWrite(row, "pin")
      continue
    }
    // 装不下 → 尝试置换：该 view 既有的自动 pin（非本轮刚接受/刚改动）里 (hits30d, hitsTotal) 最低者
    const victim = viewGroupsFor(row)
      .flatMap((group) => group.rows)
      .filter(
        (cand) =>
          cand.key !== row.key &&
          !cand.archived &&
          cand.entry.status === "active" &&
          cand.entry.pinned &&
          cand.entry.pinnedBy === REVIEW_PIN_SOURCE &&
          !pending.has(cand.key),
      )
      .sort(
        (a, b) =>
          a.hits30d - b.hits30d ||
          a.hitsTotal - b.hitsTotal ||
          compareStr(a.entry.id, b.entry.id) ||
          compareStr(a.groupKey, b.groupKey),
      )[0]
    const strictlyBetter =
      victim !== undefined &&
      (row.hits30d > victim.hits30d || (row.hits30d === victim.hits30d && row.hitsTotal > victim.hitsTotal))
    if (victim && strictlyBetter) {
      // 试置换：先把最低者降下来，再验证所有自动 pin（置换后）仍在预算内
      victim.entry.pinned = false
      delete victim.entry.pinnedBy
      const swapped = autoPinnedFitInOwnContext(row) && allAcceptedStillFit()
      if (swapped) {
        pinRecords.push({ row, hits30d: row.hits30d, hitsTotal: row.hitsTotal, replaced: victim.entry.id })
        markWrite(row, "pin")
        unpinRecords.push({
          row: victim,
          lastUsed: victim.lastUsed,
          reason: "displaced",
          replacedBy: row.entry.id,
        })
        markWrite(victim, "unpin-replaced")
        continue
      }
      // 置换失败 → 回滚 victim
      victim.entry.pinned = true
      victim.entry.pinnedBy = REVIEW_PIN_SOURCE
    }
    // 不接受 → 回滚候选
    row.entry.pinned = false
    delete row.entry.pinnedBy
    pinBudgetSkipped.push(row)
  }

  // ---- T7-7 近重复合并（同层同域，保守阈值；取 updated 较新/正文较长者为 canonical）
  const mergeRecords: MergeRecord[] = []
  for (const group of writableGroups) {
    const byDomain = new Map<string, CorpusRow[]>()
    for (const row of group.rows) {
      if (row.synthetic || row.archived) continue
      if (row.entry.status !== "active" || row.entry.type === "summary" || row.entry.pinned) continue
      const domain = domainOf(row.entry)
      const list = byDomain.get(domain) ?? []
      list.push(row)
      byDomain.set(domain, list)
    }
    for (const list of byDomain.values()) {
      const sets = new Map<string, { title: Set<string>; body: Set<string> }>()
      for (const row of list) sets.set(row.key, { title: termSet(row.entry.title), body: termSet(row.entry.body) })
      const sorted = [...list].sort(compareCanonical)
      const claimed = new Set<string>()
      for (let i = 0; i < sorted.length; i++) {
        const canonical = sorted[i]
        if (claimed.has(canonical.key)) continue
        claimed.add(canonical.key)
        const ct = sets.get(canonical.key)!.title
        const cb = sets.get(canonical.key)!.body
        for (let j = i + 1; j < sorted.length; j++) {
          const other = sorted[j]
          if (claimed.has(other.key)) continue
          const os = sets.get(other.key)!
          const titleJ = jaccard(ct, os.title)
          const bodyJ = jaccard(cb, os.body)
          if (titleJ < MERGE_TITLE_JACCARD && bodyJ < MERGE_BODY_JACCARD) continue
          claimed.add(other.key)
          mergeRecords.push({
            group,
            row: other,
            canonical,
            titleJ: round2(titleJ),
            bodyJ: round2(bodyJ),
          })
          other.entry.status = "superseded"
          other.entry.supersededBy = canonical.entry.id
          markWrite(other, "merge")
        }
      }
    }
  }

  // 待合并候选（标题 Jaccard 0.5 ~ 0.75，仅报告不动）
  const mergeReview: Array<{ group: Group; a: CorpusRow; b: CorpusRow; titleJ: number; bodyJ: number }> = []
  for (const group of writableGroups) {
    const byDomain = new Map<string, CorpusRow[]>()
    for (const row of group.rows) {
      if (row.synthetic || row.archived) continue
      if (row.entry.status !== "active" || row.entry.type === "summary" || row.entry.pinned) continue
      const domain = domainOf(row.entry)
      const list = byDomain.get(domain) ?? []
      list.push(row)
      byDomain.set(domain, list)
    }
    for (const list of byDomain.values()) {
      const sorted = [...list].sort(compareRows)
      const sets = new Map<string, { title: Set<string>; body: Set<string> }>()
      for (const row of sorted) sets.set(row.key, { title: termSet(row.entry.title), body: termSet(row.entry.body) })
      for (let i = 0; i < sorted.length; i++) {
        for (let j = i + 1; j < sorted.length; j++) {
          const a = sorted[i]
          const b = sorted[j]
          const titleJ = jaccard(sets.get(a.key)!.title, sets.get(b.key)!.title)
          if (titleJ < MERGE_CANDIDATE_TITLE_JACCARD || titleJ >= MERGE_TITLE_JACCARD) continue
          const bodyJ = jaccard(sets.get(a.key)!.body, sets.get(b.key)!.body)
          if (bodyJ >= MERGE_BODY_JACCARD) continue
          mergeReview.push({ group, a, b, titleJ: round2(titleJ), bodyJ: round2(bodyJ) })
        }
      }
    }
  }
  mergeReview.sort(
    (a, b) => b.titleJ - a.titleJ || compareStr(a.a.entry.id, b.a.entry.id) || compareStr(a.b.entry.id, b.b.entry.id),
  )
  mergeReview.splice(20)

  // ---- T7-7 孤儿域归并（跨层一起画像；只改可写的 全局+当前项目；内置域 / unclassified 只报告不动）
  const domainRecords: DomainRecord[] = []
  const domainSkipped: Array<{ domain: string; target: string | null; similarity: number; reason: string }> = []
  const activeForDomains = groups
    .flatMap((group) => group.rows)
    .filter((row) => !row.synthetic && !row.archived && row.entry.status === "active")
  const domainSuggestions = suggestDomainMerges(activeForDomains.map((row) => row.entry))
  const domainMergeMap = new Map<string, string>()
  for (const item of domainSuggestions) {
    if (!item.target || item.target === "unclassified") continue
    if (item.domain === "unclassified" || DEFAULT_DOMAINS.includes(item.domain)) continue
    if (item.similarity < ORPHAN_MERGE_MIN_SIM) continue
    domainMergeMap.set(item.domain, item.target)
  }
  const resolveDomainTarget = (domain: string): { target?: string; error?: string } => {
    let cur = domain
    const seen = new Set<string>([cur])
    for (let guard = 0; guard < 50; guard++) {
      const next = domainMergeMap.get(cur)
      if (!next) return { target: cur }
      if (seen.has(next)) return { error: "孤儿域归并成环，跳过" }
      seen.add(next)
      cur = next
    }
    return { error: "孤儿域归并链过长，跳过" }
  }
  for (const item of domainSuggestions) {
    const protectedDomain = item.domain === "unclassified" || DEFAULT_DOMAINS.includes(item.domain)
    const reasonProtected = item.domain === "unclassified"
      ? "unclassified 不自动归并"
      : DEFAULT_DOMAINS.includes(item.domain)
        ? "内置域不自动归并"
        : "不并入 unclassified"
    const ownRows = groups
      .flatMap((group) => group.rows)
      .filter(
        (row) =>
          !row.synthetic &&
          !row.archived &&
          row.entry.status === "active" &&
          domainOf(row.entry) === item.domain,
      )
    if (!item.target || item.similarity < ORPHAN_MERGE_MIN_SIM || protectedDomain || item.target === "unclassified") {
      if (item.domain === "unclassified") continue
      const reason = !item.target
        ? "暂无可并入的最近邻"
        : protectedDomain || item.target === "unclassified"
          ? reasonProtected
          : `相似度不足（<${ORPHAN_MERGE_MIN_SIM}）`
      domainSkipped.push({ domain: item.domain, target: item.target, similarity: round2(item.similarity), reason })
      continue
    }
    const resolved = resolveDomainTarget(item.domain)
    if (resolved.error || !resolved.target || resolved.target === item.domain) {
      domainSkipped.push({
        domain: item.domain,
        target: item.target,
        similarity: round2(item.similarity),
        reason: resolved.error ?? "解析归并目标失败",
      })
      continue
    }
    const target = resolved.target
    const writableOwn = ownRows.filter((row) => row.kind !== "other")
    if (writableOwn.length === 0) {
      domainSkipped.push({
        domain: item.domain,
        target,
        similarity: round2(item.similarity),
        reason: "只有其他项目层条目（只读，未改）",
      })
      continue
    }
    if (ownRows.length > writableOwn.length) {
      domainSkipped.push({
        domain: item.domain,
        target,
        similarity: round2(item.similarity),
        reason: `其他项目层另有 ${ownRows.length - writableOwn.length} 条未改（只读）`,
      })
    }
    for (const row of writableOwn) {
      row.entry.domain = target
      row.entry.domainVia = "content"
      row.entry.domainScore = round2(item.similarity)
      markWrite(row, "domain")
      domainRecords.push({
        group: groupByKey.get(row.groupKey)!,
        row,
        from: item.domain,
        to: target,
        similarity: round2(item.similarity),
      })
    }
  }

  // ---- T7-8 跨项目晋升（扫所有项目层；不同项目层之间同主题 → 候选组）
  const promoteRecords: PromoteRecord[] = []
  const skippedPromoted: string[] = []
  const knownSignatures = new Set(existingState.promoted_signatures)
  const newSignatures: string[] = []
  const plannedGlobalIds = new Set(globalGroup.rows.map((row) => row.entry.id))
  const projectRows = projectGroups
    .flatMap((group) => group.rows)
    .filter((row) => !row.synthetic && !row.archived && row.entry.status === "active" && row.entry.type !== "summary")
    .sort(compareRows)
  const promoAssigned = new Set<string>()

  const findGlobalMatch = (members: CorpusRow[]): CorpusRow | undefined => {
    const memberIds = new Set(members.map((member) => member.entry.id))
    let best: { row: CorpusRow; score: number } | undefined
    for (const grow of globalGroup.rows) {
      if (grow.archived || grow.entry.status !== "active" || grow.entry.type === "summary") continue
      // 已有 related 互链 → 直接认定是同一个主题
      if (
        grow.entry.related.some((id) => memberIds.has(id)) ||
        members.some((member) => member.entry.related.includes(grow.entry.id))
      ) {
        return grow
      }
      const bareTitle = grow.entry.title.startsWith(PROMOTED_TITLE_PREFIX)
        ? grow.entry.title.slice(PROMOTED_TITLE_PREFIX.length)
        : grow.entry.title
      const topic: Topic = { title: bareTitle, tags: grow.entry.tags }
      let score = -1
      for (const member of members) {
        const result = promoScore(member.entry, topic)
        if (result.match && result.titleJ > score) score = result.titleJ
      }
      if (score >= 0 && (!best || score > best.score)) best = { row: grow, score }
    }
    return best?.row
  }

  for (const seed of projectRows) {
    if (promoAssigned.has(seed.key)) continue
    const peers = projectRows.filter(
      (peer) =>
        peer.key !== seed.key &&
        peer.groupKey !== seed.groupKey &&
        !promoAssigned.has(peer.key) &&
        promoScore(seed.entry, peer.entry).match,
    )
    if (peers.length === 0) continue
    const members = [seed, ...peers]
    for (const member of members) promoAssigned.add(member.key)
    const signature = promotionSignature(members)
    if (knownSignatures.has(signature)) {
      skippedPromoted.push(signature)
      continue
    }
    knownSignatures.add(signature)
    newSignatures.push(signature)
    const existing = findGlobalMatch(members)
    if (existing) {
      for (const member of members) {
        if (!member.entry.related.includes(existing.entry.id)) {
          member.entry.related.push(existing.entry.id)
          markWrite(member, "related")
        }
        if (!existing.entry.related.includes(member.entry.id)) {
          existing.entry.related.push(member.entry.id)
          markWrite(existing, "related")
        }
      }
      promoteRecords.push({
        signature,
        members,
        rep: seed,
        existing,
        plannedId: existing.entry.id,
        actualId: existing.entry.id,
        created: false,
        failed: false,
      })
      continue
    }
    const baseId = `cross-${hash6(signature)}-${slugify(seed.entry.title) || "topic"}`
    let plannedId = baseId
    for (let suffix = 2; plannedGlobalIds.has(plannedId); suffix++) plannedId = `${baseId}-${suffix}`
    plannedGlobalIds.add(plannedId)
    const newEntry = buildPromotedEntry(plannedId, signature, members, seed, now.toISOString())
    for (const member of members) {
      if (!member.entry.related.includes(plannedId)) {
        member.entry.related.push(plannedId)
        markWrite(member, "related")
      }
    }
    // 放进 globalGroup.rows：本次后续簇能查到它（走 related 分支），统计也计入
    const synthetic: CorpusRow = {
      store: globalStore,
      groupKey: "global",
      key: `global\u0000${plannedId}`,
      label: "全局",
      hotLabel: "全局",
      kind: "global",
      projectName: "",
      entry: newEntry,
      hitsTotal: 0,
      hits30d: 0,
      lastUsed: null,
      synthetic: true,
      archived: false,
    }
    globalGroup.rows.push(synthetic)
    promoteRecords.push({
      signature,
      members,
      rep: seed,
      newEntry,
      plannedId,
      actualId: plannedId,
      created: true,
      failed: false,
    })
  }

  // ---- T7-6 遗忘（active、非 pinned、非 summary、被 active 摘要覆盖的不动、≥180 天未更新且 ≥180 天未使用；单次 ≤10）
  const coveredBySummary = new Set<string>()
  for (const group of writableGroups) {
    for (const row of group.rows) {
      if (row.synthetic || row.archived) continue
      if (row.entry.type !== "summary" || row.entry.status !== "active") continue
      for (const coverId of row.entry.covers) coveredBySummary.add(`${row.groupKey}\u0000${coverId}`)
    }
  }
  const forgetAll: CorpusRow[] = []
  for (const row of writableRows) {
    if (row.synthetic || row.archived) continue
    if (row.entry.status !== "active" || row.entry.pinned || row.entry.type === "summary") continue
    if (pending.has(row.key)) continue
    if (coveredBySummary.has(row.key)) continue
    const updatedAge = ageDays(row.entry.updated, nowMs)
    if (updatedAge === null || updatedAge < FORGET_IDLE_DAYS) continue
    if (row.lastUsed !== null) {
      const lastAge = ageDays(row.lastUsed, nowMs)
      if (lastAge !== null && lastAge < FORGET_IDLE_DAYS) continue
    }
    forgetAll.push(row)
  }
  forgetAll.sort(
    (a, b) =>
      compareStr(a.entry.updated, b.entry.updated) ||
      compareStr(a.groupKey, b.groupKey) ||
      compareStr(a.entry.id, b.entry.id),
  )
  const forgetRows = forgetAll.slice(0, FORGET_MAX_PER_RUN)
  const forgetRecords: ForgetRecord[] = forgetRows.map((row) => {
    row.archived = true
    pending.delete(row.key)
    return { group: groupByKey.get(row.groupKey)!, row }
  })

  // ---- 摘要检查（只报告）
  const finalRows = groups.flatMap((group) => group.rows).filter((row) => !row.archived)
  // 证据链源校验（T7-14，只报告）：带 source 的条目批量比对 hash / 快照
  const sourceSummary = await summarizeSources(
    finalRows.map((row) => ({ storeRoot: row.store.rootDirectory, label: row.label, entry: row.entry })),
  )
  const byId = new Map<string, CorpusRow[]>()
  for (const row of finalRows) {
    const list = byId.get(row.entry.id) ?? []
    list.push(row)
    byId.set(row.entry.id, list)
  }
  const staleSummaries: Array<{ group: string; id: string; newer: string[] }> = []
  for (const row of finalRows) {
    if (row.entry.type !== "summary" || row.entry.status !== "active") continue
    const newer: string[] = []
    for (const coverId of row.entry.covers) {
      if (newer.includes(coverId)) continue
      const covered = byId.get(coverId) ?? []
      if (covered.some((item) => item.entry.updated > row.entry.updated)) newer.push(coverId)
    }
    if (newer.length > 0) staleSummaries.push({ group: row.label, id: row.entry.id, newer })
  }
  const summarySuggestions: ReviewCandidates["summarySuggestions"] = []
  for (const group of writableGroups) {
    const buckets = new Map<string, { active: string[]; hasSummary: boolean }>()
    for (const row of group.rows) {
      if (row.archived || row.synthetic) continue
      const domain = domainOf(row.entry)
      const bucket = buckets.get(domain) ?? { active: [], hasSummary: false }
      if (row.entry.type === "summary") {
        if (row.entry.status === "active") bucket.hasSummary = true
      } else if (row.entry.status === "active") {
        bucket.active.push(row.entry.id)
      }
      buckets.set(domain, bucket)
    }
    for (const [domain, bucket] of buckets) {
      if (bucket.hasSummary || bucket.active.length < SUMMARY_SUGGEST_MIN) continue
      summarySuggestions.push({
        group: group.key,
        label: group.label,
        tier: group.store.tier,
        domain,
        count: bucket.active.length,
        covers: bucket.active,
      })
    }
  }
  summarySuggestions.sort(
    (a, b) => b.count - a.count || compareStr(a.domain, b.domain) || compareStr(a.label, b.label),
  )

  // ---- 3) 执行（dry_run 只预览：不改任何文件）

  let writtenCount = 0
  if (!dryRun) {
    // 3a. 跨项目晋升新建全局条目（先建，失败则撤掉来源 related 的 plannedId）
    for (const record of promoteRecords) {
      if (!record.created || !record.newEntry) continue
      try {
        const created = await globalStore.create(record.newEntry)
        if (created.entry.id !== record.plannedId) {
          // 并发撞 id 被加了后缀：同步修正来源 related 与已建对象
          // 并发撞 id 被加了后缀：同步修正来源 related（新条目 related 存的是来源 id，不受影响）
          for (const member of record.members) {
            const at = member.entry.related.indexOf(record.plannedId)
            if (at !== -1) member.entry.related[at] = created.entry.id
          }
          record.newEntry.id = created.entry.id
        }
        record.actualId = created.entry.id
      } catch (error) {
        errors.push(`跨项目晋升新建全局条目失败（${record.plannedId}）：${errorText(error)}`)
        record.existing = undefined
        record.created = false
        record.failed = true
        // 签名不落 state：下一次 review 重试
        const sigAt = newSignatures.indexOf(record.signature)
        if (sigAt !== -1) newSignatures.splice(sigAt, 1)
        const synthetic = globalGroup.rows.find((row) => row.synthetic && row.entry.id === record.plannedId)
        if (synthetic) synthetic.archived = true
        for (const member of record.members) {
          const at = member.entry.related.indexOf(record.plannedId)
          if (at !== -1) member.entry.related.splice(at, 1)
          const cur = pending.get(member.key)
          if (cur && cur.reasons.length === 1 && cur.reasons[0] === "related") pending.delete(member.key)
        }
      }
    }

    // 3b. 待写条目（pin/unpin / superseded / domain / related 回写）
    for (const item of pending.values()) {
      if (item.row.synthetic || item.row.archived) continue
      try {
        await item.row.store.write(item.row.entry)
        writtenCount++
      } catch (error) {
        errors.push(`写入失败 ${rowRef(item.row)}（${item.reasons.join("/")}）：${errorText(error)}`)
      }
    }

    // 3c. 遗忘归档（可恢复，绝不 permanent）
    for (const record of forgetRecords) {
      try {
        const ok = await record.row.store.archive(record.row.entry.id)
        if (!ok) errors.push(`归档未完成 ${rowRef(record.row)}（文件不存在或已被处理）`)
      } catch (error) {
        record.row.archived = false
        errors.push(`归档失败 ${rowRef(record.row)}：${errorText(error)}`)
      }
    }
  }

  // ---- 4) 结果汇总

  const afterByGroup = groups.map((group) => ({
    key: group.key,
    label: group.label,
    before: group.before,
    after: group.rows.filter((row) => !row.archived).length,
  }))
  const totalBefore = groups.reduce((sum, group) => sum + group.before, 0)
  const totalAfter = afterByGroup.reduce((sum, item) => sum + item.after, 0)

  const changes: ReviewChanges = {
    pinned: pinRecords.map((record) => ({
      group: record.row.label,
      id: record.row.entry.id,
      hits30d: record.hits30d,
      hitsTotal: record.hitsTotal,
      ...(record.replaced ? { replaced: record.replaced } : {}),
    })),
    unpinned: unpinRecords.map((record) => ({
      group: record.row.label,
      id: record.row.entry.id,
      lastUsed: record.lastUsed,
      reason: record.reason,
      ...(record.replacedBy ? { replacedBy: record.replacedBy } : {}),
    })),
    merged: mergeRecords.map((record) => ({
      group: record.group.label,
      id: record.row.entry.id,
      supersededBy: record.canonical.entry.id,
      titleJ: record.titleJ,
      bodyJ: record.bodyJ,
    })),
    domains: domainRecords.map((record) => ({
      group: record.group.label,
      id: record.row.entry.id,
      from: record.from,
      to: record.to,
      similarity: record.similarity,
    })),
    archived: forgetRecords
      .filter((record) => dryRun || record.row.archived !== false)
      .map((record) => ({
        group: record.group.label,
        id: record.row.entry.id,
        reason: `updated ${record.row.entry.updated.slice(0, 10)}，${
          record.row.lastUsed ? `最后使用 ${record.row.lastUsed.slice(0, 10)}` : "从未使用"
        }`,
      })),
    promoted: promoteRecords
      .filter((record) => !record.failed)
      .map((record) => ({
        signature: record.signature,
        globalId: record.actualId,
        created: record.created,
        sources: record.members.map((member) => `${member.label}:${member.entry.id}`),
      })),
    written: writtenCount,
  }

  const candidates: ReviewCandidates = {
    pin: pinRecords.map((record) => rowRef(record.row)),
    pinBudgetSkipped: pinBudgetSkipped.map((row) => rowRef(row)),
    unpin: unpinRecords.map((record) => rowRef(record.row)),
    forget: forgetRows.map((row) => rowRef(row)),
    autoMerge: mergeRecords.map((record) => ({
      group: record.group.label,
      oldId: record.row.entry.id,
      canonicalId: record.canonical.entry.id,
      titleJ: record.titleJ,
      bodyJ: record.bodyJ,
    })),
    mergeReview: mergeReview.map((item) => ({
      group: item.group.label,
      a: item.a.entry.id,
      b: item.b.entry.id,
      titleJ: item.titleJ,
      bodyJ: item.bodyJ,
    })),
    orphanMerge: domainRecords.map((record) => ({
      domain: record.from,
      target: record.to,
      similarity: record.similarity,
      entries: [rowRef(record.row)],
    })),
    orphanSkipped: domainSkipped,
    promotions: promoteRecords
      .filter((record) => !record.failed)
      .map((record) => ({
        signature: record.signature,
        sources: record.members.map((member) => rowRef(member)),
        action: record.created ? "create" : "related",
      })),
    skippedPromoted,
    staleSummaries,
    summarySuggestions,
  }
  // orphanMerge 按 (from, to) 合并条目列表
  const mergedOrphans = new Map<string, { domain: string; target: string; similarity: number; entries: string[] }>()
  for (const item of candidates.orphanMerge) {
    const key = `${item.domain}\u0000${item.target}`
    const cur = mergedOrphans.get(key)
    if (cur) cur.entries.push(...item.entries)
    else mergedOrphans.set(key, item)
  }
  candidates.orphanMerge = [...mergedOrphans.values()]

  const stats: ReviewStats = {
    total: totalBefore,
    before: totalBefore,
    after: totalAfter,
    byGroup: afterByGroup,
    entries: entryStats,
  }

  // ---- 5) 落盘：报告 / REVIEW.md / review-state.json

  let state: ReviewState = stateBefore
  let reportPath: string | undefined
  if (!dryRun) {
    const nextSignatures = Array.from(new Set([...existingState.promoted_signatures, ...newSignatures]))
    const trimmedSignatures = nextSignatures.slice(-REVIEW_MAX_SIGNATURES)
    state = {
      interval_days: existingState.interval_days,
      last_run: today,
      next_due: addDays(today, existingState.interval_days),
      last_reminded_date: null,
      promoted_signatures: trimmedSignatures,
      // 保留定时任务标记（别因为跑了一次复盘就丢）
      ...(existingState.schedule ? { schedule: existingState.schedule } : {}),
    }
    const reportMarkdown = renderReport({
      now,
      dryRun,
      stateBefore,
      stateAfter: state,
      groups,
      stats,
      changes,
      candidates,
      errors,
      sourceSummary,
      toolRefStyle: options.toolRefStyle,
    })
    try {
      await mkdir(join(globalRoot, REVIEW_REPORT_DIR), { recursive: true })
      const base = `${today.replace(/-/g, "")}-${localTime(now).replace(":", "")}`
      let name = `${base}.md`
      for (let suffix = 2; await fileExists(join(globalRoot, REVIEW_REPORT_DIR, name)); suffix++) {
        name = `${base}-${suffix}.md`
      }
      const path = join(globalRoot, REVIEW_REPORT_DIR, name)
      await atomicWrite(path, reportMarkdown)
      reportPath = path
    } catch (error) {
      errors.push(`写复盘报告失败：${errorText(error)}`)
    }
    try {
      const summary = renderReviewSummary({ now, state, reportPath, changes, candidates, errors })
      await atomicWrite(join(globalRoot, REVIEW_SUMMARY_FILE), summary)
    } catch (error) {
      errors.push(`写 REVIEW.md 失败：${errorText(error)}`)
    }
    try {
      await writeReviewState(globalRoot, state, statePath)
      clearReviewRemindCache(statePath)
    } catch (error) {
      errors.push(`写 review-state.json 失败：${errorText(error)}`)
    }
    // 报告里可能追加了错误 → 若新出错再重写一次报告（尽力而为）
    if (errors.length > 0 && reportPath) {
      try {
        await atomicWrite(
          reportPath,
          renderReport({
            now,
            dryRun,
            stateBefore,
            stateAfter: state,
            groups,
            stats,
            changes,
            candidates,
            errors,
            sourceSummary,
            toolRefStyle: options.toolRefStyle,
          }),
        )
      } catch {
        // 忽略：报告已尽力
      }
    }
  }

  const summaryText = renderSummaryText({
    dryRun,
    today,
    groups,
    stateBefore,
    stateAfter: state,
    byGroup: afterByGroup,
    changes,
    candidates,
    errors,
    reportPath,
    sourceSummary,
  })

  return {
    dryRun,
    today,
    reportPath,
    state,
    changes,
    candidates,
    stats,
    errors,
    summaryText,
  }
}

// ------------------------------------------------------------------ 报告 / 摘要文案

type ReportInput = {
  now: Date
  dryRun: boolean
  stateBefore: ReviewState
  stateAfter: ReviewState
  groups: Group[]
  stats: ReviewStats
  changes: ReviewChanges
  candidates: ReviewCandidates
  errors: string[]
  sourceSummary?: SourceSummary
  toolRefStyle?: ToolRefStyle
}

function pct(value: number): string {
  return `${Math.round(value * 100)}%`
}

function renderReport(input: ReportInput): string {
  const { changes, candidates, stats, groups, errors, dryRun, now, stateAfter, sourceSummary } = input
  const ref = (name: Parameters<typeof toolRef>[0]): string => toolRef(name, input.toolRefStyle ?? "mcp")
  const lines: string[] = []
  const heading = `# 记忆复盘报告 · ${localDate(now)} ${localTime(now)}`
  lines.push(heading, "")
  lines.push(`- 模式：${dryRun ? "预览（dry_run，未改任何文件）" : "执行"}（插件自动生成；所有变更可恢复，见文末回滚提示）`)
  lines.push(`- 语料：${groups.map((group) => `${group.label} ${group.before} 条`).join(" · ")}（合计 ${stats.before} 条）`)
  lines.push(`- 周期：${stateAfter.interval_days} 天 · 下次到期：${dryRun ? stateAfter.next_due : stateAfter.next_due}`)
  lines.push("")

  lines.push("## 做了什么", "")
  lines.push(
    `### 热层自动 pin（T7-5：近 30 天命中 ≥5；自动 pin 单独限额 ≤${HOT_AUTO_LIMIT} 条 / 自动行 ≤${HOT_AUTO_TOTAL_CHARS} 字符；手工 pin 全展示不占额）`,
  )
  if (changes.pinned.length === 0) lines.push("- （无）")
  for (const item of changes.pinned) {
    lines.push(
      `- [${item.group}] ${item.id}（30 天 ${item.hits30d} 次 / 累计 ${item.hitsTotal} 次）→ pinned_by: review${
        item.replaced ? `（置换掉 ${item.replaced}）` : ""
      }`,
    )
  }
  lines.push("")
  lines.push("### 热层 unpin（T7-5：自动 pin ① ≥90 天无使用 ② 被更高使用候选置换出自动预算；手工 pin 永不自动降）")
  if (changes.unpinned.length === 0) lines.push("- （无）")
  for (const item of changes.unpinned) {
    if (item.reason === "displaced") {
      lines.push(`- [${item.group}] ${item.id}（被更高使用候选 ${item.replacedBy ?? "?"} 置换）→ 已取消 pin`)
    } else {
      lines.push(
        `- [${item.group}] ${item.id}（${item.lastUsed ? `最后使用 ${item.lastUsed.slice(0, 10)}` : "无使用记录"}）→ 已取消 pin`,
      )
    }
  }
  lines.push("")
  lines.push("### 近重复合并（T7-7：同层同域，标题词元 Jaccard ≥0.75 或正文 ≥0.85；旧的标 superseded）")
  if (changes.merged.length === 0) lines.push("- （无）")
  for (const item of changes.merged) {
    lines.push(
      `- [${item.group}] ${item.id} → superseded by ${item.supersededBy}（标题 ${pct(item.titleJ)} / 正文 ${pct(item.bodyJ)}）`,
    )
  }
  lines.push("")
  lines.push("### 孤儿域归并（T7-7：active <2 条的自建域，最近邻质心相似度 ≥25%）")
  if (changes.domains.length === 0) lines.push("- （无）")
  for (const item of changes.domains) {
    lines.push(`- [${item.group}] ${item.id}：域 ${item.from} → ${item.to}（相似度 ${pct(item.similarity)}）`)
  }
  lines.push("")
  lines.push("### 遗忘归档（T7-6：active、非 pinned、非 summary、≥180 天未更新且未使用；单次 ≤10 条；archive/ 可恢复）")
  if (changes.archived.length === 0) lines.push("- （无）")
  for (const item of changes.archived) lines.push(`- [${item.group}] ${item.id}（${item.reason}）→ archive/`)
  lines.push("")
  lines.push("### 跨项目晋升（T7-8：不同项目层出现同主题 → 全局「跨项目共性：…」或只加 related）")
  if (changes.promoted.length === 0) lines.push("- （无）")
  for (const item of changes.promoted) {
    lines.push(
      `- ${item.created ? "新建全局条目" : "已存在近似全局条目"} ${item.globalId}（签名 ${item.signature}）← ${item.sources.join("、")}`,
    )
  }
  lines.push("")

  lines.push("## 只报告、未改动（待模型/人工处理）", "")
  lines.push(
    `- 自动热层预算不足/未优于既有自动 pin 而未 pin（${candidates.pinBudgetSkipped.length}）${candidates.pinBudgetSkipped.length ? `：${candidates.pinBudgetSkipped.join("、")}` : ""}`,
  )
  lines.push(`- 待合并候选（标题相似度 50%–75%，未自动动，${candidates.mergeReview.length} 组）：`)
  for (const item of candidates.mergeReview) {
    lines.push(`  - [${item.group}] ${item.a} ↔ ${item.b}（标题 ${pct(item.titleJ)} / 正文 ${pct(item.bodyJ)}）`)
  }
  lines.push(`- 摘要待刷新（covers 里有更新，${candidates.staleSummaries.length} 条）：`)
  for (const item of candidates.staleSummaries) {
    lines.push(`  - [${item.group}] ${item.id}：${item.newer.length} 条被覆盖条目比它新（如 ${item.newer.slice(0, 3).join("、")}）`)
  }
  lines.push(`- 该建摘要（域内 active 非摘要 ≥${SUMMARY_SUGGEST_MIN} 条且无 active 摘要，${candidates.summarySuggestions.length} 个域）：`)
  for (const item of candidates.summarySuggestions) {
    lines.push(
      `  - [${item.label}] ${item.domain}：${item.count} 条 → ${ref("save")}({ scope: "${item.tier}", type: "summary", domain: "${item.domain}", covers: ${JSON.stringify(item.covers)}, ... })`,
    )
  }
  lines.push(`- 孤儿域跳过（${candidates.orphanSkipped.length}）：`)
  for (const item of candidates.orphanSkipped.slice(0, 10)) {
    lines.push(`  - ${item.domain} → ${item.target ?? "?"}（${pct(item.similarity)}）：${item.reason}`)
  }
  lines.push(`- 已晋升签名跳过：${candidates.skippedPromoted.length} 组（review-state.json 已有记录）`)
  lines.push("")

  if (sourceSummary && sourceSummary.total > 0) {
    lines.push("## 证据链源校验（T7-14，只报告）", "")
    lines.push(`- ${formatSourceSummary(sourceSummary)}`)
    for (const issue of sourceSummary.issues.slice(0, 20)) {
      lines.push(`  - [${issue.label}] ${issue.id}：${issue.status.text}（来源 ${issue.source}）`)
    }
    lines.push("")
  }

  lines.push("## 统计", "")
  lines.push(`- 运行前后条数：${stats.byGroup.map((item) => `${item.label} ${item.before}→${item.after}`).join(" · ")}（合计 ${stats.before}→${stats.after}）`)
  lines.push(
    `- 候选数：pin ${candidates.pin.length} · unpin ${candidates.unpin.length} · 合并 ${candidates.autoMerge.length} · 域归并 ${candidates.orphanMerge.length} · 归档 ${candidates.forget.length} · 晋升 ${candidates.promotions.length}`,
  )
  lines.push(
    `- 语料逐条统计（hits_total / hits_30d / last_used / age_days / pinned / type / domain）：共 ${stats.entries.length} 条，明细如下`,
  )
  for (const item of stats.entries) {
    lines.push(
      `  - [${item.label}] ${item.id} · hits ${item.hitsTotal}/${item.hits30d} · last_used ${item.lastUsed ? item.lastUsed.slice(0, 10) : "从未"} · age ${
        item.ageDays === null ? "?" : Math.round(item.ageDays)
      }d · ${item.pinned ? `pinned${item.pinnedBy ? `(${item.pinnedBy})` : ""}` : "未 pin"} · ${item.type} · ${item.domain} · ${item.status}`,
    )
  }
  lines.push("")

  if (errors.length > 0) {
    lines.push("## 错误", "")
    for (const message of errors) lines.push(`- ${message}`)
    lines.push("")
  }

  lines.push("## 回滚提示", "")
  lines.push(`- pin / unpin / 合并 / 改 domain / related 回写：覆盖前旧版本在 \`<层根>/history/<id>/<时间>.md\`，把它拷回 \`entries/<id>.md\` 即恢复；INDEX.md 可重建（再跑 ${ref("audit")} 可确认一致）。`)
  lines.push("- 归档（遗忘）：文件在 `<层根>/archive/<id>@<时间戳>.md`，去掉 `@时间戳` 移回 `<层根>/entries/<id>.md` 即恢复。")
  if (changes.promoted.some((item) => item.created)) {
    lines.push(
      `- 跨项目晋升新建：${changes.promoted
        .filter((item) => item.created)
        .map((item) => item.globalId)
        .join("、")} —— 用 ${ref("delete")}({ id, scope: \"global\" }) 归档即可，并把来源条目 related 里的该 id 去掉。`,
    )
  }
  lines.push("- 想重新评估已晋升的主题：删掉 review-state.json 里对应 promoted_signatures 签名即可。")
  lines.push("")
  return lines.join("\n")
}

function renderReviewSummary(input: {
  now: Date
  state: ReviewState
  reportPath?: string
  changes: ReviewChanges
  candidates: ReviewCandidates
  errors: string[]
}): string {
  const { now, state, reportPath, changes, candidates } = input
  const reportRel = reportPath ? reportPath.replace(/\\/g, "/").split("/").slice(-2).join("/") : "(未写成)"
  const lines: string[] = []
  lines.push("# 记忆复盘（Memory Review）", "")
  lines.push(`_最近运行：${localDate(now)} ${localTime(now)} · 下次到期：${state.next_due} · 周期 ${state.interval_days} 天_`, "")
  lines.push(`- 报告：${reportRel}`)
  lines.push(
    `- 本次变更：pin ${changes.pinned.length} · unpin ${changes.unpinned.length} · 合并 ${changes.merged.length} · 域归并 ${changes.domains.length} · 归档 ${changes.archived.length} · 跨项目晋升 ${changes.promoted.length}`,
  )
  lines.push(
    `- 待处理：自动热层预算不足未 pin ${candidates.pinBudgetSkipped.length} · 待合并候选 ${candidates.mergeReview.length} · 摘要待刷新 ${candidates.staleSummaries.length} · 该建摘要 ${candidates.summarySuggestions.length}`,
  )
  if (changes.promoted.length > 0) {
    lines.push(`- 晋升：${changes.promoted.map((item) => item.globalId).join("、")}`)
  }
  if (changes.archived.length > 0) {
    lines.push(`- 归档：${changes.archived.map((item) => `[${item.group}] ${item.id}`).join("、")}`)
  }
  lines.push("")
  return lines.join("\n")
}

function renderSummaryText(input: {
  dryRun: boolean
  today: string
  groups: Group[]
  stateBefore: ReviewState
  stateAfter: ReviewState
  byGroup: Array<{ key: string; label: string; before: number; after: number }>
  changes: ReviewChanges
  candidates: ReviewCandidates
  errors: string[]
  reportPath?: string
  sourceSummary?: SourceSummary
}): string {
  const { dryRun, today, groups, byGroup, changes, candidates, errors, reportPath, stateBefore, stateAfter, sourceSummary } = input
  const lines: string[] = []
  const totalBefore = groups.reduce((sum, group) => sum + group.before, 0)
  lines.push(
    `${dryRun ? "记忆复盘预览（dry_run：未改任何文件）" : "记忆复盘完成"} · ${today} · 语料 ${totalBefore} 条（${groups
      .map((group) => `${group.label} ${group.before}`)
      .join(" · ")}）`,
  )
  lines.push(
    `${dryRun ? "计划变更" : "变更"}：pin ${changes.pinned.length} · unpin ${changes.unpinned.length} · 合并 ${changes.merged.length} · 域归并 ${changes.domains.length} · 归档 ${changes.archived.length} · 跨项目晋升 ${changes.promoted.length}（新建 ${changes.promoted.filter((item) => item.created).length}）`,
  )
  const detail: string[] = []
  for (const item of changes.pinned) {
    detail.push(
      `- pin [${item.group}] ${item.id}（30 天 ${item.hits30d} 次${item.replaced ? `，置换掉 ${item.replaced}` : ""}）`,
    )
  }
  for (const item of changes.unpinned) {
    detail.push(
      item.reason === "displaced"
        ? `- unpin [${item.group}] ${item.id}（被 ${item.replacedBy ?? "更高使用候选"} 置换）`
        : `- unpin [${item.group}] ${item.id}（90 天无使用）`,
    )
  }
  for (const item of changes.merged) {
    detail.push(`- 合并 [${item.group}] ${item.id} → superseded by ${item.supersededBy}（标题 ${pct(item.titleJ)} / 正文 ${pct(item.bodyJ)}）`)
  }
  for (const item of changes.domains) {
    detail.push(`- 域归并 [${item.group}] ${item.id}：${item.from} → ${item.to}（${pct(item.similarity)}）`)
  }
  for (const item of changes.archived) detail.push(`- 归档 [${item.group}] ${item.id}（${item.reason}）`)
  for (const item of changes.promoted) {
    detail.push(
      `- 晋升${item.created ? "新建" : "关联"} ${item.globalId} ← ${item.sources.join("、")}`,
    )
  }
  if (detail.length === 0) detail.push("- （无变更）")
  lines.push(...detail.slice(0, REPORT_MAX_LINES))
  if (detail.length > REPORT_MAX_LINES) lines.push(`- …还有 ${detail.length - REPORT_MAX_LINES} 条，见报告`)
  lines.push(`条数：${byGroup.map((item) => `${item.label} ${item.before}→${item.after}`).join(" · ")}`)
  lines.push(
    `待处理：摘要待刷新 ${candidates.staleSummaries.length} · 该建摘要 ${candidates.summarySuggestions.length} 个域 · 待合并候选 ${candidates.mergeReview.length} 组 · 自动热层预算不足未 pin ${candidates.pinBudgetSkipped.length} · 孤儿域跳过 ${candidates.orphanSkipped.length}`,
  )
  if (sourceSummary && sourceSummary.total > 0) lines.push(formatSourceSummary(sourceSummary))
  if (!dryRun && reportPath) lines.push(`报告：${reportPath}`)
  if (!dryRun) lines.push(`下次到期：${stateAfter.next_due}（周期 ${stateAfter.interval_days} 天）`)
  else lines.push(`状态未改（上次运行 ${stateBefore.last_run ?? "从未"} · 下次到期 ${stateBefore.next_due}）`)
  if (errors.length > 0) lines.push(`错误 ${errors.length} 条：${errors[0]}${errors.length > 1 ? " …" : ""}`)
  return lines.join("\n")
}
