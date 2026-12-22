import { homedir } from "node:os";
import { join, resolve, sep } from "node:path";
import { constants } from "node:fs";
import { access, appendFile, copyFile, mkdir, readdir, readFile, rename, rm, stat, unlink, writeFile, } from "node:fs/promises";
import { PLUGIN_VERSION } from "./types.js";
import { assertEntryId, nowIso, oneLine, parseList, stamp, tierLabel, } from "./text.js";
import { inferDomain, normalizeDomain } from "./domain.js";
const PROJECT_README = `# 项目记忆（project memory）

OpenCode 为这个仓库保存的项目级长期记忆，只在当前项目生效。

- 默认被 git 忽略（同目录 \`.gitignore\` 内容为 \`*\`）；想让队友共享，删掉那个 \`.gitignore\` 即可。
- \`entries/<id>.md\` 每条记忆一个文件，\`archive/\` 是被删除的条目，\`INDEX.md\` 是自动生成的索引。
- 一般不需要手动维护，由 agent 通过 \`memory_save\` / \`memory_search\` 等工具读写。
`;
function configDirectory() {
    const xdg = process.env.XDG_CONFIG_HOME;
    if (xdg && xdg.trim())
        return join(xdg, "opencode");
    return join(homedir(), ".config", "opencode");
}
function expandHome(input) {
    if (input === "~")
        return homedir();
    if (input.startsWith("~/") || input.startsWith("~\\"))
        return join(homedir(), input.slice(2));
    return input;
}
export function resolveGlobalRoot(options) {
    if (options.directory)
        return expandHome(options.directory);
    const fromEnv = process.env.OPENCODE_GLOBAL_MEMORY_DIR;
    if (fromEnv && fromEnv.trim())
        return expandHome(fromEnv);
    return join(configDirectory(), "memory");
}
// ---------------------------------------------------------------- frontmatter
function serialize(entry) {
    const fields = [
        ["id", entry.id],
        ["tier", entry.tier],
        ["title", oneLine(entry.title)],
        ["tags", entry.tags.join(", ")],
        ["projects", entry.projects.join(", ")],
        ["created", entry.created],
        ["updated", entry.updated],
    ];
    if (entry.pinned)
        fields.push(["pinned", "true"]);
    if (entry.pinned && entry.pinnedBy)
        fields.push(["pinned_by", entry.pinnedBy]);
    if (entry.domain)
        fields.push(["domain", entry.domain]);
    if (entry.domainVia)
        fields.push(["domain_via", entry.domainVia]);
    if (typeof entry.domainScore === "number" && Number.isFinite(entry.domainScore)) {
        fields.push(["domain_score", entry.domainScore.toFixed(2)]);
    }
    if (entry.type !== "fact")
        fields.push(["type", entry.type]);
    if (entry.status !== "active")
        fields.push(["status", entry.status]);
    if (entry.supersedes)
        fields.push(["supersedes", entry.supersedes]);
    if (entry.supersededBy)
        fields.push(["superseded_by", entry.supersededBy]);
    if (entry.covers.length > 0)
        fields.push(["covers", entry.covers.join(", ")]);
    if (entry.related.length > 0)
        fields.push(["related", entry.related.join(", ")]);
    // 证据链四字段（T7-12）：旧条目缺省不写
    if (entry.source)
        fields.push(["source", oneLine(entry.source)]);
    if (entry.sourceHash)
        fields.push(["source_hash", entry.sourceHash]);
    if (entry.sourceMtime)
        fields.push(["source_mtime", entry.sourceMtime]);
    if (entry.sourceSnapshot)
        fields.push(["source_snapshot", entry.sourceSnapshot]);
    const head = fields.map(([key, value]) => `${key}: ${value}`).join("\n");
    const body = entry.body.replace(/\r\n/g, "\n").trim();
    return `---\n${head}\n---\n\n${body}\n`;
}
/** 读取 frontmatter：剥 BOM、兼容空 frontmatter（---\n---）。解析失败返回 undefined。 */
function readFrontmatter(raw) {
    const text = raw.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
    const lines = text.split("\n");
    if (lines[0] !== "---")
        return undefined;
    let close = -1;
    for (let i = 1; i < lines.length; i++) {
        if (lines[i].trimEnd() === "---") {
            close = i;
            break;
        }
    }
    if (close === -1)
        return undefined;
    const meta = {};
    for (const line of lines.slice(1, close)) {
        const at = line.indexOf(":");
        if (at === -1)
            continue;
        meta[line.slice(0, at).trim()] = line.slice(at + 1).trim();
    }
    const body = lines
        .slice(close + 1)
        .join("\n")
        .replace(/^\n+/, "")
        .trim();
    return { meta, body };
}
/** fallbackTier 用于兼容没有 tier 字段的旧条目：按它所在的那一层归属。 */
function parseEntryDocument(id, raw, fallbackTier) {
    const parsed = readFrontmatter(raw);
    if (!parsed)
        return undefined;
    const { meta, body } = parsed;
    const tier = meta.tier === "project" || meta.tier === "global" ? meta.tier : fallbackTier;
    const type = ["fact", "rule", "decision", "template", "summary", "rejected"].includes(meta.type)
        ? meta.type
        : "fact";
    // domain_via / domain_score 是新字段：旧条目没有就留 undefined；非法值忽略
    const rawVia = meta.domain_via;
    const domainVia = rawVia === "explicit" || rawVia === "content" || rawVia === "tag" || rawVia === "new" ? rawVia : undefined;
    const rawScore = meta.domain_score ? Number(meta.domain_score) : NaN;
    const domainScore = Number.isFinite(rawScore) && rawScore >= 0 && rawScore <= 1 ? Math.round(rawScore * 100) / 100 : undefined;
    const entry = {
        // 以文件名为准：frontmatter 里的 meta.id 可能因手工改名/拷贝而陈旧，不一致时由 audit 报告
        id,
        tier,
        title: meta.title || id,
        tags: parseList(meta.tags),
        projects: parseList(meta.projects),
        created: meta.created || "",
        updated: meta.updated || meta.created || "",
        pinned: meta.pinned === "true",
        // pinned_by 是新字段：旧条目没有就省略（不写 undefined 键，保持 parse 结果与旧测试的 deepEqual 一致）
        ...(meta.pinned === "true" && meta.pinned_by ? { pinnedBy: meta.pinned_by } : {}),
        domain: normalizeDomain(meta.domain),
        domainVia,
        domainScore,
        type,
        status: meta.status === "superseded" ? "superseded" : "active",
        supersedes: meta.supersedes || undefined,
        supersededBy: meta.superseded_by || undefined,
        covers: parseList(meta.covers),
        related: parseList(meta.related),
        // 证据链四字段：旧条目没有就省略（不写 undefined 键，保持 parse 结果与旧测试的 deepEqual 一致）
        ...(meta.source ? { source: meta.source } : {}),
        ...(meta.source_hash ? { sourceHash: meta.source_hash } : {}),
        ...(meta.source_mtime ? { sourceMtime: meta.source_mtime } : {}),
        ...(meta.source_snapshot ? { sourceSnapshot: meta.source_snapshot } : {}),
        body,
    };
    return { entry, meta };
}
function parseEntry(id, raw, fallbackTier) {
    return parseEntryDocument(id, raw, fallbackTier)?.entry;
}
function errorText(error) {
    return error?.message ?? String(error);
}
function codeOf(error) {
    return error?.code;
}
/** 与 Store.list 保持同一排序：updated 倒序（稳定排序，同值保持原顺序）。 */
function sortByUpdated(entries) {
    return entries.sort((a, b) => (a.updated < b.updated ? 1 : a.updated > b.updated ? -1 : 0));
}
const USAGE_MAX_LINES = 5000;
export class Store {
    tier;
    root;
    constructor(tier, root) {
        this.tier = tier;
        this.root = root;
    }
    get rootDirectory() {
        return this.root;
    }
    get label() {
        return tierLabel(this.tier);
    }
    get entriesDirectory() {
        return join(this.root, "entries");
    }
    get archiveDirectory() {
        return join(this.root, "archive");
    }
    get historyDirectory() {
        return join(this.root, "history");
    }
    /** 路径收敛：拼接后 resolve()，断言仍落在指定目录内，防目录穿越。 */
    assertInside(base, target, label) {
        const root = resolve(base);
        const full = resolve(target);
        if (full !== root && !full.startsWith(root + sep)) {
            throw new Error(`错误：${label} 路径越界（${target}）。`);
        }
        return full;
    }
    entryPath(id) {
        const safe = assertEntryId(id);
        return this.assertInside(this.entriesDirectory, join(this.entriesDirectory, `${safe}.md`), "entries/");
    }
    archivePath(id, suffix) {
        const safe = assertEntryId(id);
        const name = suffix ? `${safe}@${suffix}.md` : `${safe}.md`;
        return this.assertInside(this.archiveDirectory, join(this.archiveDirectory, name), "archive/");
    }
    historyPath(id) {
        const safe = assertEntryId(id);
        return this.assertInside(this.historyDirectory, join(this.historyDirectory, safe), "history/");
    }
    /** 只读操作不会创建任何目录：没写过的项目不该被凭空建文件。 */
    async scan() {
        const files = await readdir(this.entriesDirectory).catch(() => []);
        const mdFiles = files.filter((file) => file.toLowerCase().endsWith(".md") && !file.startsWith("."));
        const entries = [];
        const broken = [];
        const mismatches = [];
        const results = await Promise.all(mdFiles.map(async (file) => {
            const id = file.slice(0, -3);
            let raw;
            try {
                raw = await readFile(join(this.entriesDirectory, file), "utf8");
            }
            catch (error) {
                return { file, broken: { file, reason: `读取失败：${errorText(error)}` } };
            }
            const parsed = parseEntryDocument(id, raw, this.tier);
            if (!parsed) {
                return { file, broken: { file, reason: "frontmatter 无法解析（缺少起始/结束 --- 或格式无效）" } };
            }
            return { file, entry: parsed.entry, metaId: parsed.meta.id?.trim() };
        }));
        for (const result of results) {
            if ("broken" in result) {
                broken.push(result.broken);
                continue;
            }
            entries.push(result.entry);
            if (result.metaId && result.metaId !== result.file.slice(0, -3)) {
                mismatches.push({ file: result.file, metaId: result.metaId });
            }
        }
        sortByUpdated(entries);
        return { entries, broken, mismatches, mdFiles: mdFiles.length };
    }
    async list() {
        return (await this.scan()).entries;
    }
    async get(id) {
        const result = await this.getDetailed(id);
        return result.status === "ok" ? result.entry : undefined;
    }
    async getDetailed(id) {
        let raw;
        try {
            raw = await readFile(this.entryPath(id), "utf8");
        }
        catch (error) {
            if (error?.code === "ENOENT")
                return { status: "missing" };
            return { status: "broken", reason: `读取失败：${error?.message ?? error}` };
        }
        const entry = parseEntry(id, raw, this.tier);
        if (!entry)
            return { status: "broken", reason: "frontmatter 无法解析" };
        return { status: "ok", entry };
    }
    async isWritable(id) {
        try {
            await access(this.entryPath(id), constants.W_OK);
            return true;
        }
        catch {
            return false;
        }
    }
    /** 写索引并吞掉失败（索引是派生产物）：失败必须留日志，不能影响主流程。 */
    async refreshIndex(knownEntries) {
        try {
            await this.writeIndex(knownEntries);
        }
        catch (error) {
            console.error(`[global-memory] 写索引失败（${this.label}）：${errorText(error)}`);
        }
    }
    /** 写入（覆盖）已有条目：临时文件 + rename 原子替换；exclusive 时目标已存在会抛 EEXIST。 */
    async write(entry, options) {
        await mkdir(this.entriesDirectory, { recursive: true });
        await mkdir(this.archiveDirectory, { recursive: true });
        await this.scaffoldFiles();
        const path = this.entryPath(entry.id);
        const data = serialize(entry);
        if (options?.exclusive) {
            await writeFile(path, data, { encoding: "utf8", flag: "wx" });
        }
        else {
            await this.snapshot(path, entry.id);
            const tmp = `${path}.${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}.tmp`;
            await writeFile(tmp, data, "utf8");
            await rename(tmp, path);
        }
        await this.refreshIndex();
        return path;
    }
    /**
     * 覆盖前把旧版本存进 history/<id>/<时间>.md。
     * 对应 mem0 的 ADD-only / Zep 的"失效不删除"：改错了还能翻回上一版。
     */
    async snapshot(path, id) {
        let previous;
        try {
            previous = await readFile(path, "utf8");
        }
        catch (error) {
            if (codeOf(error) !== "ENOENT") {
                console.error(`[global-memory] 读取旧版本失败（${this.label} ${id}）：${errorText(error)}`);
            }
            return;
        }
        const stampText = new Date().toISOString().replace(/[-:]/g, "").replace(/\..*$/, "");
        const dir = this.historyPath(id);
        await mkdir(dir, { recursive: true });
        try {
            await writeFile(join(dir, `${stampText}-${Math.random().toString(36).slice(2, 6)}.md`), previous, "utf8");
        }
        catch (error) {
            console.error(`[global-memory] 保存历史版本失败（${this.label} ${id}）：${errorText(error)}`);
        }
    }
    async historyCount(id) {
        try {
            const files = await readdir(this.historyPath(id));
            return files.length;
        }
        catch (error) {
            if (codeOf(error) !== "ENOENT") {
                console.error(`[global-memory] 读取历史版本失败（${this.label} ${id}）：${errorText(error)}`);
            }
            return 0;
        }
    }
    /** 迁移 history/<id>/ 到另一层（move 用）：逐文件复制+删除；全成功才清理旧目录。 */
    async migrateHistoryTo(to, id) {
        const sourceDir = this.historyPath(id);
        let files;
        try {
            files = await readdir(sourceDir);
        }
        catch (error) {
            if (codeOf(error) !== "ENOENT") {
                console.error(`[global-memory] 读取待迁移历史失败（${this.label} ${id}）：${errorText(error)}`);
            }
            return { moved: 0, failed: 0 };
        }
        if (files.length === 0)
            return { moved: 0, failed: 0 };
        const targetDir = to.historyPath(id);
        await mkdir(targetDir, { recursive: true });
        let moved = 0;
        let failed = 0;
        for (const file of files) {
            const from = join(sourceDir, file);
            const toPath = join(targetDir, file);
            try {
                const data = await readFile(from);
                await writeFile(toPath, data, { encoding: "utf8", flag: "wx" });
                await unlink(from);
                moved++;
            }
            catch {
                failed++;
            }
        }
        if (failed === 0) {
            try {
                await rm(sourceDir, { recursive: true, force: true });
            }
            catch (error) {
                console.error(`[global-memory] 清理已迁移历史目录失败（${this.label} ${id}）：${errorText(error)}`);
            }
        }
        return { moved, failed };
    }
    /** 迁移 sources/<id>/ 来源快照到另一层（move 用）：逐文件复制+删除；全成功才清理旧目录。 */
    async migrateSourcesTo(to, id) {
        const safeId = assertEntryId(id);
        const sourceDir = this.assertInside(resolve(this.root, "sources"), join(resolve(this.root, "sources"), safeId), "sources/");
        let files;
        try {
            files = await readdir(sourceDir);
        }
        catch (error) {
            if (codeOf(error) !== "ENOENT") {
                console.error(`[global-memory] 读取待迁移来源快照失败（${this.label} ${id}）：${errorText(error)}`);
            }
            return { moved: 0, failed: 0 };
        }
        if (files.length === 0)
            return { moved: 0, failed: 0 };
        const targetDir = to.assertInside(resolve(to.root, "sources"), join(resolve(to.root, "sources"), safeId), "sources/");
        await mkdir(targetDir, { recursive: true });
        let moved = 0;
        let failed = 0;
        for (const file of files) {
            const from = join(sourceDir, file);
            const toPath = join(targetDir, file);
            try {
                const data = await readFile(from);
                await writeFile(toPath, data, { flag: "wx" });
                await unlink(from);
                moved++;
            }
            catch {
                failed++;
            }
        }
        if (failed === 0) {
            try {
                await rm(sourceDir, { recursive: true, force: true });
            }
            catch (error) {
                console.error(`[global-memory] 清理已迁移来源快照目录失败（${this.label} ${id}）：${errorText(error)}`);
            }
        }
        return { moved, failed };
    }
    /**
     * 新建条目：用 wx 排他创建。并发写入撞了同一个 id（同一秒 + 同一标题）时，
     * 自动加 -2 / -3 后缀重试，不会互相覆盖、也不会因为共用 tmp 文件而报 ENOENT。
     * knownEntries：调用方已读过的本层条目列表，给了就复用（不再全量 scan）。
     * options.prepare：拿到最终候选 id 后、落盘前补齐字段（证据链快照目录按最终 id 命名，T7-12）。
     */
    async create(entry, knownEntries, options) {
        await mkdir(this.entriesDirectory, { recursive: true });
        await mkdir(this.archiveDirectory, { recursive: true });
        await this.scaffoldFiles();
        const base = entry.id;
        for (let suffix = 1; suffix <= 100; suffix++) {
            const id = suffix === 1 ? base : `${base}-${suffix}`;
            const path = this.entryPath(id);
            try {
                const created = { ...entry, id };
                if (options?.prepare)
                    Object.assign(created, await options.prepare(id));
                await writeFile(path, serialize(created), { encoding: "utf8", flag: "wx" });
                if (knownEntries) {
                    const next = knownEntries.filter((item) => item.id !== id);
                    next.push(created);
                    await this.refreshIndex(next);
                }
                else {
                    await this.refreshIndex();
                }
                return { entry: created, path };
            }
            catch (error) {
                if (codeOf(error) === "EEXIST")
                    continue;
                throw error;
            }
        }
        throw new Error(`cannot allocate a unique id for ${base} (100 retries)`);
    }
    async archive(id) {
        const path = this.entryPath(id);
        try {
            await readFile(path, "utf8");
        }
        catch (error) {
            if (codeOf(error) !== "ENOENT") {
                console.error(`[global-memory] 读取待归档条目失败（${this.label} ${id}）：${errorText(error)}`);
            }
            return false;
        }
        await mkdir(this.archiveDirectory, { recursive: true });
        // 归档名带时间戳+随机后缀，避免覆盖同名旧归档（@ 不会出现在合法 id 里）
        const target = this.archivePath(id, `${stamp()}-${Math.random().toString(36).slice(2, 6)}`);
        try {
            await rename(path, target);
        }
        catch (error) {
            // 并发删除：源文件已被另一个调用移走，视为已处理
            if (codeOf(error) === "ENOENT")
                return false;
            // 非 ENOENT（如 Windows 文件被占）：先复制到归档并校验大小，成功后再删源；否则保留原件并报错
            try {
                await copyFile(path, target);
                const sourceStat = await stat(path);
                const targetStat = await stat(target);
                if (sourceStat.size !== targetStat.size)
                    throw new Error("归档副本大小与原文件不一致");
                await unlink(path);
            }
            catch (copyError) {
                throw new Error(`归档失败，原件仍在：${path}（${errorText(copyError)}）`);
            }
        }
        await this.refreshIndex();
        return true;
    }
    async removeArchives(id) {
        const safe = assertEntryId(id);
        let files;
        try {
            files = await readdir(this.archiveDirectory);
        }
        catch (error) {
            if (codeOf(error) !== "ENOENT") {
                console.error(`[global-memory] 读取归档目录失败（${this.label} ${id}）：${errorText(error)}`);
            }
            return;
        }
        for (const file of files) {
            if (!file.toLowerCase().endsWith(".md"))
                continue;
            const match = file === `${safe}.md` || file.startsWith(`${safe}@`);
            if (!match)
                continue;
            await unlink(this.assertInside(this.archiveDirectory, join(this.archiveDirectory, file), "archive/")).catch((error) => {
                console.error(`[global-memory] 清理归档失败（${this.label} ${file}）：${errorText(error)}`);
            });
        }
    }
    async remove(id) {
        const path = this.entryPath(id);
        try {
            await readFile(path, "utf8");
        }
        catch (error) {
            if (codeOf(error) !== "ENOENT") {
                console.error(`[global-memory] 读取待删除条目失败（${this.label} ${id}）：${errorText(error)}`);
            }
            return false;
        }
        try {
            await unlink(path);
        }
        catch (error) {
            if (codeOf(error) === "ENOENT")
                return false;
            throw error;
        }
        // 彻底删除 = 连历史版本、归档和来源快照一起清掉，不留残影
        try {
            await rm(this.historyPath(id), { recursive: true, force: true });
        }
        catch (error) {
            console.error(`[global-memory] 清理历史版本失败（${this.label} ${id}）：${errorText(error)}`);
        }
        await this.removeArchives(id);
        try {
            const snapshotDir = this.assertInside(resolve(this.root, "sources"), join(resolve(this.root, "sources"), assertEntryId(id)), "sources/");
            await rm(snapshotDir, { recursive: true, force: true });
        }
        catch (error) {
            console.error(`[global-memory] 清理来源快照失败（${this.label} ${id}）：${errorText(error)}`);
        }
        await this.refreshIndex();
        return true;
    }
    get usagePath() {
        return join(this.root, "usage.jsonl");
    }
    /** 进程内已知的 usage.jsonl 行数（首次写入时从文件校准）；用于触发轮转，避免每次 append 都读全文件。 */
    usageLines;
    /** 追加一行使用记录（search 命中 / read 读全文）。失败不影响主流程，但会留日志。 */
    async recordUsage(id, kind) {
        const line = `${JSON.stringify({ ts: new Date().toISOString(), id, kind })}\n`;
        try {
            await appendFile(this.usagePath, line, "utf8");
        }
        catch (error) {
            console.error(`[global-memory] 记录使用失败（${this.label} ${id}）：${errorText(error)}`);
            return;
        }
        try {
            if (this.usageLines === undefined) {
                const raw = await readFile(this.usagePath, "utf8");
                this.usageLines = raw.split("\n").filter((item) => item.trim().length > 0).length;
            }
            else {
                this.usageLines += 1;
            }
            if (this.usageLines > USAGE_MAX_LINES)
                await this.rotateUsage();
        }
        catch (error) {
            console.error(`[global-memory] usage.jsonl 轮转失败（${this.label}）：${errorText(error)}`);
        }
    }
    /** 只保留最近 USAGE_MAX_LINES 行；tmp + rename 原子替换，失败留给调用方记日志。 */
    async rotateUsage() {
        const raw = await readFile(this.usagePath, "utf8");
        const lines = raw.split("\n").filter((item) => item.trim().length > 0);
        if (lines.length <= USAGE_MAX_LINES) {
            this.usageLines = lines.length;
            return;
        }
        const kept = `${lines.slice(-USAGE_MAX_LINES).join("\n")}\n`;
        const tmp = `${this.usagePath}.${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}.tmp`;
        try {
            await writeFile(tmp, kept, "utf8");
            await rename(tmp, this.usagePath);
        }
        catch (error) {
            await unlink(tmp).catch(() => undefined);
            throw error;
        }
        this.usageLines = USAGE_MAX_LINES;
    }
    /** 汇总使用记录：id -> { hits, lastUsed }。坏行直接跳过。 */
    async usage() {
        let raw = "";
        try {
            raw = await readFile(this.usagePath, "utf8");
        }
        catch (error) {
            if (codeOf(error) !== "ENOENT") {
                console.error(`[global-memory] 读取使用记录失败（${this.label}）：${errorText(error)}`);
            }
        }
        const map = new Map();
        for (const line of raw.split("\n")) {
            if (!line.trim())
                continue;
            try {
                const item = JSON.parse(line);
                if (!item?.id)
                    continue;
                const cur = map.get(item.id) ?? { hits: 0, lastUsed: "" };
                cur.hits += 1;
                if (item.ts && item.ts > cur.lastUsed)
                    cur.lastUsed = item.ts;
                map.set(item.id, cur);
            }
            catch {
                // 忽略坏行
            }
        }
        return map;
    }
    /** 读取 usage.jsonl 的原始使用行（ts/id/kind）；坏行跳过。供 memory_review 做 30 天窗口统计。 */
    async usageRecords() {
        let raw = "";
        try {
            raw = await readFile(this.usagePath, "utf8");
        }
        catch (error) {
            if (codeOf(error) !== "ENOENT") {
                console.error(`[global-memory] 读取使用记录失败（${this.label}）：${errorText(error)}`);
            }
        }
        const out = [];
        for (const line of raw.split("\n")) {
            if (!line.trim())
                continue;
            try {
                const item = JSON.parse(line);
                if (!item || typeof item.id !== "string" || !item.id)
                    continue;
                out.push({
                    ts: typeof item.ts === "string" ? item.ts : "",
                    id: item.id,
                    kind: typeof item.kind === "string" ? item.kind : "",
                });
            }
            catch {
                // 忽略坏行
            }
        }
        return out;
    }
    async scaffoldFiles() {
        if (this.tier === "global")
            return;
        const ignore = join(this.root, ".gitignore");
        let ignoreExisting;
        try {
            ignoreExisting = await readFile(ignore, "utf8");
        }
        catch (error) {
            if (codeOf(error) !== "ENOENT") {
                console.error(`[global-memory] 读取 .gitignore 失败（${this.root}）：${errorText(error)}`);
            }
        }
        if (ignoreExisting === undefined) {
            try {
                await writeFile(ignore, "*\n", "utf8");
            }
            catch (error) {
                console.error(`[global-memory] 写入 .gitignore 失败（${this.root}）：${errorText(error)}`);
            }
        }
        const readme = join(this.root, "README.md");
        let existing;
        try {
            existing = await readFile(readme, "utf8");
        }
        catch (error) {
            if (codeOf(error) !== "ENOENT") {
                console.error(`[global-memory] 读取 README 失败（${this.root}）：${errorText(error)}`);
            }
        }
        if (existing === undefined) {
            try {
                await writeFile(readme, PROJECT_README, "utf8");
            }
            catch (error) {
                console.error(`[global-memory] 写入 README 失败（${this.root}）：${errorText(error)}`);
            }
        }
    }
    /** tmp + rename 原子写索引；失败清理 tmp 并记日志（索引是派生产物，不能影响条目本身）。 */
    async atomicWriteIndexFile(target, data) {
        const tmp = `${target}.${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}.tmp`;
        try {
            await writeFile(tmp, data, "utf8");
            await rename(tmp, target);
        }
        catch (error) {
            console.error(`[global-memory] writeIndex failed: ${target} -> ${errorText(error)}`);
            await unlink(tmp).catch(() => undefined);
        }
    }
    /** 生成 INDEX.md / INDEX.jsonl；已知 entries 时直接复用，不再全量 scan。 */
    async writeIndex(knownEntries) {
        const entries = knownEntries ? sortByUpdated([...knownEntries]) : await this.list();
        const lines = [
            `# ${this.label}记忆索引`,
            "",
            `_自动生成（global-memory v${PLUGIN_VERSION}），共 ${entries.length} 条，更新时间 ${nowIso()}_`,
            "",
            `目录：\`${this.root}\``,
            "",
        ];
        for (const entry of entries) {
            const tags = entry.tags.length ? ` · ${entry.tags.join(", ")}` : "";
            const projects = entry.projects.length ? ` · 来源: ${entry.projects.join(", ")}` : "";
            lines.push(`- \`${entry.id}\` **${oneLine(entry.title)}**${tags}${projects} · ${entry.updated}`);
        }
        lines.push("");
        const jsonl = entries
            .map((entry) => JSON.stringify({
            id: entry.id,
            tier: this.tier,
            title: oneLine(entry.title),
            domain: inferDomain(entry),
            type: entry.type,
            status: entry.status,
            pinned: entry.pinned,
            // 固定写字段（没有自动 pin 时写空串）：context 钩子据此判断索引是否旧格式（缺 pinnedBy → 回退全量读）
            pinnedBy: entry.pinnedBy ?? "",
            tags: entry.tags,
            projects: entry.projects,
            updated: entry.updated,
        }))
            .join("\n");
        await this.atomicWriteIndexFile(join(this.root, "INDEX.jsonl"), jsonl.length > 0 ? `${jsonl}\n` : "");
        await this.atomicWriteIndexFile(join(this.root, "INDEX.md"), lines.join("\n"));
    }
}
