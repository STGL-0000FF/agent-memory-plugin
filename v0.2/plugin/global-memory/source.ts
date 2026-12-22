/**
 * 证据链（T7-12 ~ T7-14）：来源 source + sha256 + mtime + 可选快照。
 *
 * 写入时对本地文件算 sha256 并复制一份快照（≤ SOURCE_SNAPSHOT_MAX_BYTES）到
 * `<store 根>/sources/<entry-id>/<basename>`；URL 只记录不校验。
 * 读取 / 检索 / 体检时用 checkSource 比对源状态：
 *   ok                    源文件在，hash 一致
 *   changed               ⚠️ 源已变（hash 不一致）待复核
 *   missing-with-snapshot 源文件缺失，快照可用：sources/<id>/<file>
 *   missing-no-snapshot   源不可查
 *   no-hash               源文件在，但保存时没记 hash（不可校验）
 *   url                   外部链接，未校验
 */
import { createHash } from "node:crypto"
import { createReadStream } from "node:fs"
import { copyFile, mkdir, stat } from "node:fs/promises"
import { basename, resolve, sep } from "node:path"
import type { Entry } from "./types.ts"
import { SOURCE_SNAPSHOT_MAX_BYTES, SOURCES_DIR } from "./types.ts"
import { assertEntryId, oneLine } from "./text.ts"

const SOURCE_URL_PATTERN = /^https?:\/\//i

export function isSourceUrl(source: string): boolean {
  return SOURCE_URL_PATTERN.test(source.trim())
}

/** 规范化 source 输入：单行、去空白。undefined = 未传（保留旧值）；空串 = 清空。 */
export function normalizeSourceInput(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined
  return oneLine(String(value))
}

export type SourceFields = {
  source?: string
  sourceHash?: string
  sourceMtime?: string
  sourceSnapshot?: string
}

export type CaptureResult = {
  fields: SourceFields
  /** 给 memory_save 输出用的一句话说明 */
  note: string
  snapshotStored: boolean
}

/** 流式计算文件 sha256，返回 `sha256:<hex>`。 */
export async function sha256File(path: string): Promise<string> {
  const hash = createHash("sha256")
  const stream = createReadStream(path)
  for await (const chunk of stream) {
    hash.update(chunk as Uint8Array)
  }
  return `sha256:${hash.digest("hex")}`
}

/** 快照文件名：只留 basename，清洗 Windows 非法字符与尾部点/空格，过长截断（保留扩展名）。 */
export function safeSnapshotName(source: string): string {
  let name = basename(source.replace(/\\/g, "/"))
  name = name
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, "_")
    .replace(/[. ]+$/g, "")
    .trim()
  if (!name || name === "." || name === "..") name = "source"
  if (name.length > 120) {
    const dot = name.lastIndexOf(".")
    const ext = dot > 0 && name.length - dot <= 16 ? name.slice(dot) : ""
    const stem = ext ? name.slice(0, dot) : name
    name = `${stem.slice(0, 120 - ext.length)}${ext}`
  }
  return name
}

function assertInsideDirectory(base: string, target: string, label: string): string {
  const root = resolve(base)
  const full = resolve(target)
  if (full !== root && !full.startsWith(root + sep)) {
    throw new Error(`错误：${label} 路径越界（${target}）。`)
  }
  return full
}

/** 快照根目录：<store 根>/sources */
export function sourcesRoot(storeRoot: string): string {
  return resolve(storeRoot, SOURCES_DIR)
}

/** 把 frontmatter 里相对 store 根的 source_snapshot 解析为绝对路径；越界/非法返回 undefined。 */
export function resolveSnapshotPath(storeRoot: string, relative: string | undefined): string | undefined {
  if (!relative) return undefined
  const root = resolve(storeRoot)
  const full = resolve(root, relative.replace(/\\/g, "/"))
  if (full === root || !full.startsWith(root + sep)) return undefined
  return full
}

async function isFile(path: string | undefined): Promise<boolean> {
  if (!path) return false
  try {
    return (await stat(path)).isFile()
  } catch {
    return false
  }
}

/**
 * 写入时采集来源信息（不抛错）：
 * - URL → 只记 source；
 * - 本地文件存在 → 记 sha256 + mtime；≤5MB 再复制快照到 sources/<entryId>/<basename>；
 * - >5MB → 只记 hash/mtime，不存快照；
 * - 源不存在 / 不是文件 / 复制失败 → 只记 source 字符串（无 hash），note 提示。
 */
export async function captureSource(storeRoot: string, sourceInput: string, entryId: string): Promise<CaptureResult> {
  const source = oneLine(sourceInput)
  if (!source) return { fields: {}, note: "", snapshotStored: false }

  if (isSourceUrl(source)) {
    return { fields: { source }, note: "URL，只记录不校验", snapshotStored: false }
  }

  const sourcePath = resolve(source)
  let info: Awaited<ReturnType<typeof stat>>
  try {
    info = await stat(sourcePath)
  } catch {
    return { fields: { source }, note: "source 路径不存在/未能快照，将显示源不可查", snapshotStored: false }
  }
  if (!info.isFile()) {
    return { fields: { source }, note: "source 路径不存在/未能快照，将显示源不可查", snapshotStored: false }
  }

  try {
    const sourceHash = await sha256File(sourcePath)
    const sourceMtime = info.mtime.toISOString()
    const baseFields: SourceFields = { source, sourceHash, sourceMtime }
    if (info.size > SOURCE_SNAPSHOT_MAX_BYTES) {
      return {
        fields: baseFields,
        note: `已记录 hash（超过 ${SOURCE_SNAPSHOT_MAX_BYTES / 1024 / 1024} MB，未存快照）`,
        snapshotStored: false,
      }
    }
    const safeId = assertEntryId(entryId, "条目 id")
    const name = safeSnapshotName(sourcePath)
    const directory = assertInsideDirectory(sourcesRoot(storeRoot), resolve(storeRoot, SOURCES_DIR, safeId), "sources/")
    const target = assertInsideDirectory(directory, resolve(directory, name), "sources/")
    await mkdir(directory, { recursive: true })
    await copyFile(sourcePath, target)
    const sourceSnapshot = `${SOURCES_DIR}/${safeId}/${name}`
    return { fields: { ...baseFields, sourceSnapshot }, note: "快照已存", snapshotStored: true }
  } catch {
    // 快照复制失败等：不崩，降级为只记 source 路径
    return { fields: { source }, note: "source 路径不存在/未能快照，将显示源不可查", snapshotStored: false }
  }
}

/**
 * 更新语义：input 未传(undefined) → 保留旧四字段；空串 → 清空；否则写入 captured（缺 captured 时只记 source）。
 */
export function resolveSourceUpdate(
  existing: Pick<Entry, "source" | "sourceHash" | "sourceMtime" | "sourceSnapshot">,
  input: string | undefined,
  captured?: CaptureResult,
): SourceFields {
  if (input === undefined) {
    return {
      source: existing.source,
      sourceHash: existing.sourceHash,
      sourceMtime: existing.sourceMtime,
      sourceSnapshot: existing.sourceSnapshot,
    }
  }
  if (input === "") {
    return { source: undefined, sourceHash: undefined, sourceMtime: undefined, sourceSnapshot: undefined }
  }
  if (captured) return { ...captured.fields }
  return { source: input }
}

export type SourceStatusCode =
  | "none"
  | "url"
  | "ok"
  | "changed"
  | "missing-with-snapshot"
  | "missing-no-snapshot"
  | "no-hash"

export type SourceStatus = {
  code: SourceStatusCode
  text: string
  snapshotPath?: string
}

export const SOURCE_STATUS_TEXT = {
  ok: "源一致",
  changed: "⚠️ 源已变（hash 不一致）待复核",
  url: "外部链接，未校验",
  noHash: "源未记录 hash（不可校验）",
  missingWithSnapshot: (relative: string) => `源文件缺失，快照可用：${relative}`,
  missingNoSnapshot: "源不可查",
} as const

/** 校验一条记忆的来源状态（只读，不抛错）。 */
export async function checkSource(
  entry: Pick<Entry, "source" | "sourceHash" | "sourceSnapshot">,
  storeRoot: string,
): Promise<SourceStatus> {
  const source = entry.source ? oneLine(entry.source) : ""
  if (!source) return { code: "none", text: "" }
  if (isSourceUrl(source)) return { code: "url", text: SOURCE_STATUS_TEXT.url }

  const sourcePath = resolve(source)
  const sourceExists = await isFile(sourcePath)
  if (sourceExists) {
    if (!entry.sourceHash) return { code: "no-hash", text: SOURCE_STATUS_TEXT.noHash }
    try {
      const current = await sha256File(sourcePath)
      if (current.toLowerCase() === entry.sourceHash.trim().toLowerCase()) {
        return { code: "ok", text: SOURCE_STATUS_TEXT.ok }
      }
      return { code: "changed", text: SOURCE_STATUS_TEXT.changed }
    } catch {
      return { code: "missing-no-snapshot", text: SOURCE_STATUS_TEXT.missingNoSnapshot }
    }
  }

  const snapshotPath = resolveSnapshotPath(storeRoot, entry.sourceSnapshot)
  if (snapshotPath && (await isFile(snapshotPath))) {
    const relative = entry.sourceSnapshot ?? ""
    return {
      code: "missing-with-snapshot",
      text: SOURCE_STATUS_TEXT.missingWithSnapshot(relative),
      snapshotPath,
    }
  }
  return { code: "missing-no-snapshot", text: SOURCE_STATUS_TEXT.missingNoSnapshot }
}

export type SourceIssue = {
  label: string
  id: string
  title: string
  source: string
  status: SourceStatus
}

export type SourceSummary = {
  /** 带 source 的条目总数（含 URL / 一致 / 有问题） */
  total: number
  ok: number
  changed: number
  missingWithSnapshot: number
  missingNoSnapshot: number
  url: number
  noHash: number
  issues: SourceIssue[]
}

/** 批量校验（audit / review 用）：跨层传入 storeRoot + label。 */
export async function summarizeSources(
  rows: Array<{ storeRoot: string; label: string; entry: Entry }>,
): Promise<SourceSummary> {
  const summary: SourceSummary = {
    total: 0,
    ok: 0,
    changed: 0,
    missingWithSnapshot: 0,
    missingNoSnapshot: 0,
    url: 0,
    noHash: 0,
    issues: [],
  }
  const targets = rows.filter((row) => row.entry.source && row.entry.source.trim().length > 0)
  const statuses = await Promise.all(targets.map((row) => checkSource(row.entry, row.storeRoot)))
  for (let index = 0; index < targets.length; index++) {
    const row = targets[index]
    const status = statuses[index]
    summary.total++
    switch (status.code) {
      case "ok":
        summary.ok++
        break
      case "url":
        summary.url++
        break
      case "changed":
        summary.changed++
        summary.issues.push({
          label: row.label,
          id: row.entry.id,
          title: row.entry.title,
          source: row.entry.source ?? "",
          status,
        })
        break
      case "missing-with-snapshot":
        summary.missingWithSnapshot++
        summary.issues.push({
          label: row.label,
          id: row.entry.id,
          title: row.entry.title,
          source: row.entry.source ?? "",
          status,
        })
        break
      case "missing-no-snapshot":
        summary.missingNoSnapshot++
        summary.issues.push({
          label: row.label,
          id: row.entry.id,
          title: row.entry.title,
          source: row.entry.source ?? "",
          status,
        })
        break
      case "no-hash":
        summary.noHash++
        summary.issues.push({
          label: row.label,
          id: row.entry.id,
          title: row.entry.title,
          source: row.entry.source ?? "",
          status,
        })
        break
      case "none":
        summary.total--
        break
    }
  }
  return summary
}

/** 一行统计文案：`源校验：带 source N 条 · 已变 x · 缺失(有快照) y · 不可查 z …` */
export function formatSourceSummary(summary: SourceSummary): string {
  const parts = [
    `带 source ${summary.total} 条`,
    `已变 ${summary.changed}`,
    `缺失(有快照) ${summary.missingWithSnapshot}`,
    `不可查 ${summary.missingNoSnapshot}`,
  ]
  if (summary.ok > 0) parts.push(`一致 ${summary.ok}`)
  if (summary.url > 0) parts.push(`外部链接 ${summary.url}`)
  if (summary.noHash > 0) parts.push(`未记录hash ${summary.noHash}`)
  return `源校验：${parts.join(" · ")}`
}
