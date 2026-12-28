/**
 * 9 个记忆工具的核心实现（宿主无关）。
 *
 * 从 v0.2 入口的 setup 里原样抽出：
 *   - 闭包 helper（pick / collect / find / rootsLine / resolveSupersedeTarget / similarEntries /
 *     readContextRowsFromIndex …）、校验、输出文案、错误文案、阈值全部逐字保留；
 *   - 唯一的改动是把「注册到 OpenCode 的 tool editor」换成「按名字调用的 handler」
 *     （handler 仍返回 { content: string }，与 v0.2 execute 的返回值一致）。
 * 适配器（OpenCode / MCP）拿到 createOps(layout) 的返回值后只负责宿主协议与包装。
 */
import { join } from "node:path";
import { readdir, readFile } from "node:fs/promises";
import { DEFAULT_DOMAINS, SEARCH_OUTPUT_LIMIT, SUMMARY_SUGGEST_MIN, } from "./types.js";
import { hash6, normalizeCoverIds, normalizeProjects, normalizeTags, normalizeType, nowIso, oneLine, slugify, snippet, stamp, terms, validateEntryId, } from "./text.js";
import { autoDomain, domainOf, inferDomain, normalizeDomain, suggestDomainMerges } from "./domain.js";
import { Store } from "./storage.js";
import { expandNeedles, idfWeights, poolOf, scoreEntry } from "./search.js";
import { runReview } from "./review.js";
import { captureSource, checkSource, formatSourceSummary, normalizeSourceInput, resolveSourceUpdate, summarizeSources, } from "./source.js";
import { toolRef } from "./tools.js";
import { DEFAULT_EMBEDDING_MIN_SCORE, contentHash, cosineSimilarity, embeddingText, normalizeVector, readVectorCache, writeVectorCache, } from "./embeddings.js";
// ------------------------------------------------------------------- 共享常量 / helper
/** 整词/词边界匹配（ASCII 字母数字算词内字符）；needle 短于 2 一律不匹配。 */
function hasWholeMatch(haystack, needle) {
    if (needle.length < 2 || haystack.length < needle.length)
        return false;
    let from = 0;
    for (;;) {
        const at = haystack.indexOf(needle, from);
        if (at === -1)
            return false;
        const before = at > 0 ? haystack[at - 1] : "";
        const after = at + needle.length < haystack.length ? haystack[at + needle.length] : "";
        if (!/[a-z0-9]/.test(before) && !/[a-z0-9]/.test(after))
            return true;
        from = at + 1;
    }
}
const SEARCH_OMIT_NOTE = (omitted, readTool) => `\n\n…（输出过长，已省略 ${omitted} 条；用更精确的 query、tags、limit 缩小范围，或用 ${readTool} 读单条。）`;
/** domain 参数非法时的统一提示（域名允许中文，见 domain.ts 的 normalizeDomain） */
const invalidDomainMessage = (value) => `错误：domain「${value}」不合法：只允许小写字母、数字、中文和短横线（空格/下划线会转成短横线；1-32 字符，以字母、数字或中文开头）。`;
/** 混合检索 RRF 常量：score = lexW/(K+lexRank) + semW/(K+semRank)，词法权重要小（语义为主，词法微调）。 */
export const HYBRID_RRF_K = 60;
export const HYBRID_LEX_WEIGHT = 0.3;
export const HYBRID_SEM_WEIGHT = 1;
export function createOps(layout, options = {}) {
    const currentProject = layout.currentProject;
    const embedder = options.embedder;
    const toolStyle = options.toolRefStyle ?? "mcp";
    const ref = (name) => toolRef(name, toolStyle);
    const globalStore = new Store("global", layout.globalRoot);
    const projectStore = layout.projectRoot ? new Store("project", layout.projectRoot) : undefined;
    // 顺序有意义：项目层在前，表示「同分时项目层更具体、优先」。
    const stores = projectStore ? [projectStore, globalStore] : [globalStore];
    const pick = (filter) => !filter || filter === "all" ? stores : stores.filter((store) => store.tier === filter);
    const collect = async (filter) => {
        const out = [];
        for (const store of pick(filter)) {
            for (const entry of await store.list())
                out.push({ store, entry });
        }
        return out;
    };
    const find = async (id, filter) => {
        const out = [];
        for (const store of pick(filter)) {
            const entry = await store.get(id);
            if (entry)
                out.push({ store, entry });
        }
        return out;
    };
    let contextIndexWarned = false;
    const errorText = (error) => error?.message ?? String(error);
    // ---- 可选语义召回（embedder 存在才生效；默认 undefined = 纯词法，行为不变）
    const vectorCache = new Map();
    const loadVectorCache = async (rootDirectory) => {
        let cache = vectorCache.get(rootDirectory);
        if (!cache) {
            cache = await readVectorCache(rootDirectory);
            vectorCache.set(rootDirectory, cache);
        }
        return cache;
    };
    /**
     * 语义候选：补齐缺失/过期向量（惰性批量回填，内容 hash 或模型变了就重算）→ 查询向量 →
     * 返回余弦 ≥ minScore 的条目（按余弦降序）。任何一步失败都抛错，由调用方回退纯词法。
     */
    const semanticCandidates = async (rows, query) => {
        if (!embedder)
            return [];
        const byRoot = new Map();
        for (const row of rows) {
            const group = byRoot.get(row.store.rootDirectory);
            if (group)
                group.push(row);
            else
                byRoot.set(row.store.rootDirectory, [row]);
        }
        for (const [root, group] of byRoot) {
            const cache = await loadVectorCache(root);
            const pending = [];
            for (const { entry } of group) {
                const text = embeddingText(entry);
                const hash = contentHash(text);
                const record = cache.get(entry.id);
                if (!record || record.model !== embedder.model || record.hash !== hash) {
                    pending.push({ id: entry.id, hash, text });
                }
            }
            if (pending.length === 0)
                continue;
            const vectors = await embedder.embed(pending.map((item) => item.text));
            if (vectors.length !== pending.length) {
                throw new Error(`语义向量条数不符：期望 ${pending.length}，收到 ${vectors.length}`);
            }
            for (let i = 0; i < pending.length; i++) {
                cache.set(pending[i].id, {
                    model: embedder.model,
                    hash: pending[i].hash,
                    vec: normalizeVector(vectors[i]),
                });
            }
            await writeVectorCache(root, cache);
        }
        const [queryVector] = await embedder.embed([query]);
        if (!queryVector)
            return [];
        const queryNormalized = normalizeVector(queryVector);
        const minScore = embedder.minScore ?? DEFAULT_EMBEDDING_MIN_SCORE;
        const scored = [];
        for (const { store, entry } of rows) {
            const record = vectorCache.get(store.rootDirectory)?.get(entry.id);
            if (!record || record.vec.length !== queryNormalized.length)
                continue;
            const cos = cosineSimilarity(queryNormalized, record.vec);
            if (cos >= minScore)
                scored.push({ store, entry, cos });
        }
        scored.sort((a, b) => b.cos - a.cos);
        return scored;
    };
    const readContextRowsFromIndex = async () => {
        const rows = [];
        for (const store of stores) {
            let mdFileCount;
            try {
                const files = await readdir(join(store.rootDirectory, "entries"));
                mdFileCount = files.filter((file) => file.toLowerCase().endsWith(".md") && !file.startsWith(".")).length;
            }
            catch (error) {
                if (error?.code !== "ENOENT" && !contextIndexWarned) {
                    contextIndexWarned = true;
                    console.error(`[memory] context 读取 entries 失败，回退全量读取（${store.label}）：${errorText(error)}`);
                }
                return undefined;
            }
            let raw;
            try {
                raw = await readFile(join(store.rootDirectory, "INDEX.jsonl"), "utf8");
            }
            catch (error) {
                if (error?.code !== "ENOENT" && !contextIndexWarned) {
                    contextIndexWarned = true;
                    console.error(`[memory] context 读取 INDEX.jsonl 失败，回退全量读取（${store.label}）：${errorText(error)}`);
                }
                return undefined;
            }
            const lines = raw.split(/\r?\n/).filter((line) => line.trim().length > 0);
            if (lines.length !== mdFileCount) {
                if (!contextIndexWarned) {
                    contextIndexWarned = true;
                    console.error(`[memory] context 索引与条目数不一致（${store.label}：索引 ${lines.length} / entries ${mdFileCount}），回退全量读取`);
                }
                return undefined;
            }
            try {
                let hasPinnedByField = true;
                for (const line of lines) {
                    const item = JSON.parse(line);
                    if (!item || typeof item !== "object" || typeof item.id !== "string" || typeof item.title !== "string") {
                        throw new Error("INDEX.jsonl 行格式无效");
                    }
                    // 新格式每行都带 pinnedBy（手工 pin 写空串）；缺字段 = 旧版索引，分不清手工/自动 pin → 回退全量读
                    if (typeof item.pinnedBy !== "string")
                        hasPinnedByField = false;
                    rows.push({
                        store,
                        entry: {
                            id: item.id,
                            title: item.title,
                            pinned: item.pinned === true,
                            // 只有 pinned_by === "review" 才是自动 pin（受热层预算约束）；空串/其他值 = 手工 pin
                            pinnedBy: typeof item.pinnedBy === "string" && item.pinnedBy ? item.pinnedBy : undefined,
                            status: item.status === "superseded" ? "superseded" : "active",
                        },
                    });
                }
                if (!hasPinnedByField) {
                    if (!contextIndexWarned) {
                        contextIndexWarned = true;
                        console.error(`[memory] context 索引是旧格式（INDEX.jsonl 缺 pinnedBy 字段），回退全量读取（${store.label}）`);
                    }
                    return undefined;
                }
            }
            catch (error) {
                if (!contextIndexWarned) {
                    contextIndexWarned = true;
                    console.error(`[memory] context 解析 INDEX.jsonl 失败，回退全量读取（${store.label}）：${errorText(error)}`);
                }
                return undefined;
            }
        }
        contextIndexWarned = false;
        return rows;
    };
    /**
     * 解析 supersedes 目标：跨层查找；目标已 superseded 时沿 supersededBy 走到链尾。
     * 找不到 / 链断裂 / 成环都返回错误（调用方应拒绝创建）。
     */
    const resolveSupersedeTarget = async (requestedId, preferredTier) => {
        const matches = await find(requestedId);
        if (matches.length === 0) {
            return {
                error: `错误：supersedes 指向的条目 ${requestedId} 在全局/项目两层都找不到，已拒绝创建（请先确认目标 id）。`,
            };
        }
        let row = matches.find((item) => item.store.tier === preferredTier) ?? matches[0];
        const seen = new Set();
        let hops = 0;
        while (row.entry.status === "superseded" && row.entry.supersededBy) {
            if (seen.has(row.entry.id) || hops >= 100) {
                return { error: `错误：supersedes 链存在循环（卡在 ${row.entry.id}），已拒绝创建。` };
            }
            seen.add(row.entry.id);
            hops++;
            const nextId = row.entry.supersededBy;
            const nextCheck = validateEntryId(nextId, "superseded_by");
            if ("error" in nextCheck) {
                return {
                    error: `错误：supersedes 链断裂：${row.entry.id} 的 superseded_by 值非法（${nextId}），已拒绝创建。`,
                };
            }
            const nextMatches = await find(nextCheck.id);
            if (nextMatches.length === 0) {
                return {
                    error: `错误：supersedes 链断裂：${row.entry.id} 的 superseded_by 指向 ${nextId}，但两层都找不到该条目，已拒绝创建。`,
                };
            }
            row = nextMatches.find((item) => item.store.tier === row.store.tier) ?? nextMatches[0];
        }
        const note = row.entry.id !== requestedId
            ? `注意：${requestedId} 已被 ${row.entry.id} 替代，本条改为替代链尾 ${row.entry.id}。`
            : "";
        return { row, note };
    };
    /** 找标题/标签高度重合的条目（跨两层），避免同一件事被反复记录。 */
    function similarEntries(entry, candidates, limit = 2) {
        const own = Array.from(new Set(terms(entry.title))).filter((term) => term.length >= 2);
        if (own.length === 0)
            return [];
        const others = candidates
            .filter((row) => row.entry.id !== entry.id)
            .map((row) => ({
            row,
            pool: `${row.entry.title} ${row.entry.tags.join(" ")}`.toLowerCase(),
        }));
        // 高频词（出现在半数以上条目里）不具区分度，比如环境里的 "opencode"、"项目"。
        const corpus = others.length;
        const isGeneric = (term) => {
            if (corpus < 3)
                return false;
            const df = others.filter((item) => item.pool.includes(term)).length;
            return df >= Math.max(2, Math.ceil(corpus / 2));
        };
        const discriminative = own.filter((term) => !isGeneric(term));
        const needlesForCompare = discriminative.length >= 2 ? discriminative : own;
        return others
            .map((item) => {
            const hits = needlesForCompare.filter((term) => item.pool.includes(term)).length;
            return { row: item.row, hits, ratio: hits / needlesForCompare.length };
        })
            .filter((item) => item.hits >= 2 || item.ratio >= 0.5)
            .sort((a, b) => b.ratio - a.ratio)
            .slice(0, limit)
            .map((item) => item.row);
    }
    const rootsLine = () => stores.map((store) => `${store.label}: ${store.rootDirectory}`).join("\n");
    // ----------------------------------------------------------------- 9 个工具（verbatim from v0.2）
    // ---- save ----
    const save = async (raw) => {
        const input = raw;
        const rawScope = input.scope;
        if (rawScope !== "global" && rawScope !== "project") {
            return { content: "错误：scope 必须是 global 或 project。" };
        }
        const scope = rawScope;
        const target = pick(scope)[0];
        if (!target) {
            return {
                content: `错误：当前没有可用的项目记忆目录（不知道所在项目），只能写 scope=global。\n${rootsLine()}`,
            };
        }
        const title = oneLine(input.title);
        const content = String(input.content ?? "").trim();
        if (!title)
            return { content: "错误：title 不能为空。" };
        if (!content)
            return { content: "错误：content 不能为空。" };
        const tagsResult = normalizeTags(input.tags);
        if (tagsResult.error)
            return { content: tagsResult.error };
        const tags = tagsResult.tags;
        const projectsResult = normalizeProjects(input.projects);
        if (projectsResult.error)
            return { content: projectsResult.error };
        const inputProjects = projectsResult.projects;
        const coversResult = normalizeCoverIds(input.covers);
        if (coversResult.error)
            return { content: coversResult.error };
        const sourceInput = normalizeSourceInput(input.source);
        const rawTagsMode = input.tags_mode;
        if (rawTagsMode !== undefined && rawTagsMode !== "merge" && rawTagsMode !== "replace") {
            return { content: "错误：tags_mode 只能是 merge 或 replace。" };
        }
        const tagsMode = rawTagsMode === "replace" ? "replace" : "merge";
        let explicitDomain;
        if (input.domain != null) {
            explicitDomain = normalizeDomain(String(input.domain));
            if (!explicitDomain) {
                return { content: invalidDomainMessage(String(input.domain)) };
            }
        }
        let supersedesInput;
        let supersedesProvided = false;
        if (input.supersedes != null) {
            supersedesProvided = true;
            const trimmed = String(input.supersedes).trim();
            if (trimmed) {
                const check = validateEntryId(trimmed, "supersedes");
                if ("error" in check)
                    return { content: check.error };
                supersedesInput = check.id;
            }
        }
        const rawId = input.id == null ? "" : String(input.id).trim();
        let requestedId;
        if (rawId) {
            const check = validateEntryId(rawId, "id");
            if ("error" in check)
                return { content: check.error };
            requestedId = check.id;
        }
        const autoProject = normalizeProjects([currentProject ?? ""]).projects;
        const where = `[${target.label}] ${target.rootDirectory}`;
        if (requestedId) {
            const existing = await target.get(requestedId);
            if (!existing) {
                const elsewhere = await find(requestedId);
                const hint = elsewhere.length
                    ? `该 id 在「${elsewhere[0].store.label}记忆」里，请把 scope 改成 ${elsewhere[0].store.tier} 再试。`
                    : `可以先 ${ref("list")} 查看现有 id。`;
                return { content: `错误：${target.label}记忆里找不到条目 ${requestedId}。${hint}` };
            }
            let sourceNote = "";
            let capturedSource;
            if (sourceInput)
                capturedSource = await captureSource(target.rootDirectory, sourceInput, existing.id);
            const sourceFields = resolveSourceUpdate(existing, sourceInput, capturedSource);
            if (sourceInput === "")
                sourceNote = "已清除来源信息";
            else if (sourceInput && capturedSource) {
                sourceNote = `来源: ${capturedSource.fields.source}（${capturedSource.note}）`;
            }
            const merged = {
                ...existing,
                tier: target.tier,
                title,
                body: content,
                tags: tagsMode === "replace"
                    ? input.tags == null
                        ? existing.tags
                        : tags
                    : Array.from(new Set([...existing.tags, ...tags])),
                pinned: input.pinned === undefined ? existing.pinned : input.pinned === true,
                // 显式 pinned:true/false 都算人工设定，清掉 review 标记（不再被自动降）；省略则保持原标记
                pinnedBy: input.pinned === undefined ? existing.pinnedBy : undefined,
                domain: explicitDomain ?? existing.domain,
                // 显式覆盖 domain 时把归属元信息一并改写（...existing 已保留未覆盖时的旧值）
                domainVia: explicitDomain ? "explicit" : existing.domainVia,
                domainScore: explicitDomain ? undefined : existing.domainScore,
                type: normalizeType(input.type) ?? existing.type,
                projects: Array.from(new Set([...existing.projects, ...inputProjects, ...autoProject].filter(Boolean))),
                supersedes: supersedesProvided ? supersedesInput : existing.supersedes,
                covers: input.covers == null ? existing.covers : coversResult.covers,
                ...sourceFields,
                updated: nowIso(),
            };
            const path = await target.write(merged);
            const updateLines = [
                `已更新${target.label}记忆 ${merged.id}`,
                `文件: ${path}`,
                `标题: ${merged.title}`,
                `标签: ${merged.tags.join(", ") || "(无)"}`,
            ];
            if (sourceNote)
                updateLines.push(sourceNote);
            return { content: updateLines.join("\n") };
        }
        const base = `${stamp()}-${slugify(title) || hash6(title)}`;
        const entry = {
            id: base,
            tier: target.tier,
            title,
            tags,
            projects: Array.from(new Set([...inputProjects, ...autoProject].filter(Boolean))),
            created: nowIso(),
            updated: nowIso(),
            pinned: input.pinned === true,
            domain: explicitDomain,
            domainVia: explicitDomain ? "explicit" : undefined,
            type: normalizeType(input.type) ?? "fact",
            status: "active",
            supersedes: supersedesInput,
            covers: coversResult.covers,
            related: [],
            body: content,
        };
        // supersedes 先校验后创建：跨层找目标、沿链走到链尾；找不到/不可写直接拒绝创建
        let supersedeTarget;
        let supersededNote = "";
        if (entry.supersedes) {
            const resolved = await resolveSupersedeTarget(entry.supersedes, target.tier);
            if ("error" in resolved)
                return { content: resolved.error };
            supersedeTarget = resolved.row;
            entry.supersedes = resolved.row.entry.id;
            if (resolved.note)
                supersededNote = resolved.note;
            if (!(await supersedeTarget.store.isWritable(supersedeTarget.entry.id))) {
                return {
                    content: `错误：supersedes 目标条目 ${supersedeTarget.entry.id}（${supersedeTarget.store.label}记忆）` +
                        "当前不可写（文件被占用或只读），已拒绝创建。请解除占用后重试。",
                };
            }
        }
        // 全量读取合并为一次：相似条目与自动归域共用同一份快照
        const pool = await collect("all");
        const similar = similarEntries(entry, pool);
        entry.related = similar.slice(0, 2).map((row) => row.entry.id);
        // 没显式给域就自动归属：标签种子 → 内容最像的既有域 → 过三闸才新建（不需要人参与）
        let domainNote = "";
        if (!entry.domain) {
            const choice = autoDomain(entry, pool);
            entry.domain = choice.domain;
            entry.domainVia = choice.via;
            entry.domainScore = Math.round(choice.score * 100) / 100;
            const pct = Math.round(choice.score * 100);
            domainNote =
                choice.via === "new"
                    ? `域: ${choice.domain}（自动新建——最像的是 ${choice.nearest ?? "无"}，相似度 ${pct}% 不够）`
                    : choice.via === "tag"
                        ? `域: ${choice.domain}（按标签落域${choice.score > 0 ? `；内容最像 ${choice.nearest}，相似度 ${pct}%` : ""}）`
                        : choice.domain === "unclassified"
                            ? `域: unclassified（标签和内容都没命中，且不满足新建域条件；最近邻 ${choice.nearest ?? "无"}）`
                            : `域: ${choice.domain}（自动归入，内容相似度 ${pct}%）`;
        }
        const knownEntries = pool.filter((row) => row.store.tier === target.tier).map((row) => row.entry);
        // 证据链（T7-12）：快照目录按最终 id 命名（create 冲突时可能加 -2 后缀）→ 在 prepare 里拿最终候选 id 再采集
        let sourceNote = "";
        const createSource = sourceInput ?? "";
        const created = await target.create(entry, knownEntries, createSource
            ? {
                prepare: async (id) => {
                    const captured = await captureSource(target.rootDirectory, createSource, id);
                    sourceNote = `来源: ${captured.fields.source}（${captured.note}）`;
                    return captured.fields;
                },
            }
            : undefined);
        // 口径更新：旧条目转 superseded 并回写「被谁替代」（回写到目标所在层；失败明确回报）
        if (supersedeTarget) {
            const previous = supersedeTarget.entry;
            const previousStore = supersedeTarget.store;
            try {
                await previousStore.write({
                    ...previous,
                    status: "superseded",
                    supersededBy: created.entry.id,
                    updated: nowIso(),
                });
                supersededNote = `${supersededNote ? `${supersededNote}\n` : ""}已把旧条目 ${previous.id}（${previousStore.label}记忆）标为 superseded（被本条替代）。`;
            }
            catch (error) {
                supersededNote = `${supersededNote ? `${supersededNote}\n` : ""}警告：新条目 ${created.entry.id} 已写入，但旧条目 ${previous.id}（${previousStore.label}记忆）回写失败（${error?.message ?? error}）。请手动把该条 status 改为 superseded、superseded_by 改为 ${created.entry.id}。`;
            }
        }
        const path = created.path;
        const lines = [
            `已保存${target.label}记忆 ${created.entry.id}`,
            `文件: ${path}`,
            `标题: ${created.entry.title}`,
            `标签: ${created.entry.tags.join(", ") || "(无)"}`,
            `域/类型: ${domainOf(created.entry)} · ${created.entry.type}`,
        ];
        if (sourceNote)
            lines.push(sourceNote);
        if (domainNote)
            lines.push(domainNote);
        if (created.entry.pinned) {
            lines.push(`已设为热层：这条的标题会注入上下文（OpenCode 每次请求；MCP 宿主在会话开始时经 instructions 注入；正文仍用 ${ref("read")} 读）。`);
        }
        if (supersededNote)
            lines.push(supersededNote.trim());
        if (similar.length > 0) {
            lines.push("", "注意：发现可能重复的条目。是同一件事就带 id 覆盖更新；如果只是层级判断需要修正，" +
                `用 ${ref("move")} 把已有的那条搬到正确的层，别重复记两遍。`);
            for (const item of similar)
                lines.push(`- [${item.store.label}] ${item.entry.id} — ${item.entry.title}`);
        }
        return { content: lines.join("\n") };
    };
    // ---- search ----
    const search = async (raw) => {
        const input = raw;
        const query = String(input.query ?? "").trim();
        if (!query)
            return { content: "错误：query 不能为空。" };
        const limit = Math.max(1, Math.min(Number(input.limit ?? 8) || 8, 30));
        const needles = expandNeedles(query);
        const needleTerms = needles.map((needle) => needle.term);
        const tagsResult = normalizeTags(input.tags);
        if (tagsResult.error)
            return { content: tagsResult.error };
        const required = tagsResult.tags;
        let wantedDomain;
        if (input.domain != null) {
            wantedDomain = normalizeDomain(String(input.domain));
            if (!wantedDomain) {
                return { content: invalidDomainMessage(String(input.domain)) };
            }
        }
        // 一次读盘：语料取两层全集（IDF 才准），再按 scope 过滤。
        const everything = await collect("all");
        const total = everything.length;
        const inScope = !input.scope || input.scope === "all"
            ? everything
            : everything.filter((row) => row.store.tier === input.scope);
        const filtered = (required.length
            ? inScope.filter((row) => required.every((tag) => row.entry.tags.includes(tag)))
            : inScope).filter((row) => !wantedDomain || inferDomain(row.entry) === wantedDomain);
        const weights = idfWeights(needles, everything.map((row) => poolOf(row.entry)));
        const lexRanked = filtered
            .map((row) => {
            const raw = scoreEntry(row.entry, needles, weights);
            // 已被替代的口径降权，但不隐藏（历史仍有价值）
            const score = row.entry.status === "superseded" ? raw * 0.35 : raw;
            return { ...row, score };
        })
            .filter((row) => row.score > 0)
            .sort((a, b) => {
            if (Math.abs(b.score - a.score) > 0.01)
                return b.score - a.score;
            return a.store.tier === b.store.tier ? 0 : a.store.tier === "project" ? -1 : 1;
        });
        const scored = lexRanked.slice(0, limit);
        // 零命中兜底：按"查询串与标签/标题的整词包含关系"再捞一次，明确标成弱相关，不假装命中
        let weak = [];
        if (scored.length === 0) {
            const probe = query.toLowerCase().trim();
            weak = filtered
                .map((row) => {
                const title = row.entry.title.toLowerCase();
                const tags = row.entry.tags.map((tag) => tag.toLowerCase());
                let score = 0;
                // 标签要求整词/词边界且长度 ≥2（别用 probe.includes(tag) 命中文中短子串）
                if (tags.some((tag) => hasWholeMatch(probe, tag) || hasWholeMatch(tag, probe)))
                    score += 3;
                if (title.includes(probe))
                    score += 2;
                for (const term of needleTerms)
                    if (title.includes(term))
                        score += 1;
                // 已失效条目同样降权
                if (row.entry.status === "superseded")
                    score *= 0.35;
                return { ...row, score };
            })
                .filter((row) => row.score > 0)
                .sort((a, b) => b.score - a.score)
                .slice(0, limit);
        }
        // 可选语义召回：embedder 存在时算语义候选；失败只记 stderr，回退纯词法
        let semanticHits = [];
        if (embedder) {
            try {
                semanticHits = await semanticCandidates(filtered, query);
            }
            catch (error) {
                console.error(`[memory] 语义检索失败，回退纯词法检索：${errorText(error)}`);
                semanticHits = [];
            }
        }
        // 词法 + 语义 RRF 融合（只有语义候选非空才走混合，否则与原逻辑完全一致）
        let hybridHits;
        if (semanticHits.length > 0) {
            const merged = new Map();
            const keyOf = (row) => `${row.store.tier}\u0000${row.entry.id}`;
            lexRanked.forEach((row, index) => {
                merged.set(keyOf(row), {
                    store: row.store,
                    entry: row.entry,
                    score: HYBRID_LEX_WEIGHT / (HYBRID_RRF_K + index + 1),
                });
            });
            semanticHits.forEach((row, index) => {
                const key = keyOf(row);
                const add = HYBRID_SEM_WEIGHT / (HYBRID_RRF_K + index + 1);
                const prev = merged.get(key);
                if (prev)
                    prev.score += add;
                else
                    merged.set(key, { store: row.store, entry: row.entry, score: add });
            });
            hybridHits = [...merged.values()]
                .sort((a, b) => {
                if (Math.abs(b.score - a.score) > 1e-12)
                    return b.score - a.score;
                return a.store.tier === b.store.tier ? 0 : a.store.tier === "project" ? -1 : 1;
            })
                .slice(0, limit);
        }
        const hits = hybridHits ?? (scored.length > 0 ? scored : weak);
        if (hits.length === 0) {
            return {
                content: `没有找到与「${query}」相关的记忆（当前共 ${total} 条）。\n` +
                    `如果确信记过：换几个关键词再搜一次，或用 ${ref("list")} 扫标题/标签（★ = 热层）。\n${rootsLine()}`,
            };
        }
        const activeSummariesByKey = new Map();
        for (const row of filtered) {
            if (row.entry.type !== "summary" || row.entry.status !== "active")
                continue;
            const key = `${row.store.tier}\u0000${domainOf(row.entry)}`;
            if (!activeSummariesByKey.has(key))
                activeSummariesByKey.set(key, row);
        }
        const promotedSummaries = [];
        const promotedKeys = new Set();
        for (const hit of hits) {
            if (hit.entry.type === "summary")
                continue;
            const key = `${hit.store.tier}\u0000${domainOf(hit.entry)}`;
            const summaryRow = activeSummariesByKey.get(key);
            if (!summaryRow)
                continue;
            const idKey = `${summaryRow.store.tier}\u0000${summaryRow.entry.id}`;
            if (promotedKeys.has(idKey))
                continue;
            // 原本已在命中列表里的不重复（留在原位）
            if (hits.some((item) => item.store.tier === summaryRow.store.tier && item.entry.id === summaryRow.entry.id)) {
                continue;
            }
            promotedKeys.add(idKey);
            promotedSummaries.push({ store: summaryRow.store, entry: summaryRow.entry, score: hit.score });
        }
        const resultHits = promotedSummaries.length > 0 ? [...promotedSummaries, ...hits].slice(0, limit) : hits;
        // 弱相关兜底只是猜测，不记 usage（避免污染使用统计）
        if (scored.length > 0 || hybridHits !== undefined) {
            for (const row of hits)
                void row.store.recordUsage(row.entry.id, "search");
        }
        const detailed = input.full === true || input.snippet === true;
        const blocks = await Promise.all(resultHits.map(async (row) => {
            const { entry, store } = row;
            const flag = entry.status === "superseded" ? "（已失效）" : "";
            const titleText = entry.type === "summary" ? `【域摘要】${entry.title}` : entry.title;
            if (!detailed) {
                // 第一段：只给标题级信息，让我先选，不吐摘要（默认不校验 source，省 I/O）
                return `- [${store.label}] ${entry.id} — ${titleText}${flag} · ${inferDomain(entry)}/${entry.type}`;
            }
            // 证据链（T7-13）：只有 snippet/full 才校验来源，默认标题级不读盘
            const sourceLine = entry.source
                ? `来源状态: ${(await checkSource(entry, store.rootDirectory)).text}`
                : "";
            const meta = [
                `[${store.label}] id: ${entry.id}`,
                `标题: ${titleText}`,
                `标签: ${entry.tags.join(", ") || "(无)"}`,
                `域: ${inferDomain(entry)} · 类型: ${entry.type}` +
                    (entry.status === "superseded" ? ` · ⚠️ 已失效（被 ${entry.supersededBy ?? "?"} 替代）` : ""),
                `来源项目: ${entry.projects.join(", ") || "(无)"}`,
                ...(sourceLine ? [sourceLine] : []),
                `更新时间: ${entry.updated}`,
            ].join("\n");
            const text = input.full ? entry.body : snippet(entry.body, needleTerms, 160);
            return `${meta}\n---\n${text}`;
        }));
        const header = hybridHits !== undefined
            ? detailed
                ? `命中 ${resultHits.length} 条（当前共 ${total} 条，检索范围 ${input.scope ?? "all"}，词法+语义混合）：`
                : `命中 ${resultHits.length} 条（标题级，当前共 ${total} 条，词法+语义混合）。要摘要加 snippet:true，要全文用 ${ref("read")}：`
            : scored.length > 0
                ? detailed
                    ? `命中 ${resultHits.length} 条（当前共 ${total} 条，检索范围 ${input.scope ?? "all"}）：`
                    : `命中 ${resultHits.length} 条（标题级，当前共 ${total} 条）。要摘要加 snippet:true，要全文用 ${ref("read")}：`
                : `没有精确命中，以下是按标签/标题匹配的弱相关结果（共 ${total} 条，建议换关键词再试）：`;
        const fullContent = `${header}\n\n${blocks.join("\n")}`;
        let content = fullContent;
        if (fullContent.length > SEARCH_OUTPUT_LIMIT) {
            // 按 block 边界整条取舍，不切单条正文；full:true 时第一条再长也完整保留
            const kept = [];
            let used = header.length;
            const totalBlocks = blocks.length;
            for (let index = 0; index < totalBlocks; index++) {
                const block = blocks[index];
                const separatorLength = kept.length === 0 ? 2 : 1;
                const omittedAfter = totalBlocks - (index + 1);
                const noteLength = omittedAfter > 0 ? SEARCH_OMIT_NOTE(omittedAfter, ref("read")).length : 0;
                const candidateLength = used + separatorLength + block.length + noteLength;
                if (kept.length > 0 && candidateLength > SEARCH_OUTPUT_LIMIT)
                    break;
                kept.push(block);
                used += separatorLength + block.length;
            }
            const omitted = totalBlocks - kept.length;
            content = `${header}\n\n${kept.join("\n")}${omitted > 0 ? SEARCH_OMIT_NOTE(omitted, ref("read")) : ""}`;
        }
        return { content };
    };
    // ---- list ----
    const list = async (raw) => {
        const input = raw;
        const limit = Math.max(1, Math.min(Number(input.limit ?? 50) || 50, 200));
        const offset = Math.max(0, Number(input.offset ?? 0) || 0);
        const tagsResult = normalizeTags(input.tags);
        if (tagsResult.error)
            return { content: tagsResult.error };
        const required = tagsResult.tags;
        let wantedDomain;
        if (input.domain != null) {
            wantedDomain = normalizeDomain(String(input.domain));
            if (!wantedDomain) {
                return { content: invalidDomainMessage(String(input.domain)) };
            }
        }
        const all = await collect(input.scope);
        const filtered = (required.length
            ? all.filter((row) => required.every((tag) => row.entry.tags.includes(tag)))
            : all).filter((row) => !wantedDomain || inferDomain(row.entry) === wantedDomain);
        const page = filtered.slice(offset, offset + limit);
        if (filtered.length === 0) {
            return { content: `记忆为空。\n${rootsLine()}` };
        }
        const lines = page.map((row, index) => `${offset + index + 1}. [${row.store.label}] ${row.entry.pinned ? "★" : ""}${row.entry.id}\n   ${row.entry.title}\n   标签: ${row.entry.tags.join(", ") || "(无)"} · 域: ${inferDomain(row.entry)} · 来源: ${row.entry.projects.join(", ") || "(无)"} · ${row.entry.updated}`);
        return {
            content: `共 ${filtered.length} 条，显示第 ${offset + 1}-${offset + page.length} 条：\n${lines.join("\n")}`,
        };
    };
    // ---- map ----
    const map = async (raw) => {
        const input = raw;
        const lines = [];
        for (const store of pick(input.scope)) {
            const own = (await store.list()).filter((entry) => true);
            if (own.length === 0) {
                lines.push(`[${store.label}] 空`);
                continue;
            }
            const buckets = new Map();
            for (const entry of own) {
                const key = domainOf(entry);
                const bucket = buckets.get(key) ?? [];
                bucket.push(entry);
                buckets.set(key, bucket);
            }
            lines.push(`[${store.label}] ${own.length} 条 → ${buckets.size} 个域`);
            const ordered = [...buckets.entries()].sort((a, b) => b[1].length - a[1].length);
            for (const [domain, entries] of ordered) {
                const summary = entries.find((entry) => entry.type === "summary");
                const plain = entries.filter((entry) => entry.type !== "summary");
                const heads = (plain.length > 0 ? plain : entries)
                    .slice(0, 2)
                    .map((entry) => (entry.title.length > 26 ? `${entry.title.slice(0, 26)}…` : entry.title))
                    .join("；");
                const mark = DEFAULT_DOMAINS.includes(domain) ? "" : " *";
                const tag = summary ? "［摘要✓］" : "";
                lines.push(`  ${domain}${mark} (${plain.length || entries.length})${tag}：${heads}`);
            }
        }
        return { content: lines.join("\n") };
    };
    // ---- read ----
    const read = async (raw) => {
        const input = raw;
        const idCheck = validateEntryId(input.id, "id");
        if ("error" in idCheck)
            return { content: idCheck.error };
        const id = idCheck.id;
        const found = [];
        const broken = [];
        for (const store of pick(input.scope)) {
            const result = await store.getDetailed(id);
            if (result.status === "ok")
                found.push({ store, entry: result.entry });
            else if (result.status === "broken")
                broken.push(`[${store.label}] ${result.reason}`);
        }
        if (found.length === 0) {
            if (broken.length > 0) {
                return {
                    content: `错误：条目 ${id} 存在但无法读取或解析（${broken.join("；")}）。请检查对应 entries/${id}.md 的 frontmatter 后重试。`,
                };
            }
            return { content: `错误：找不到条目 ${id}。` };
        }
        for (const row of found)
            void row.store.recordUsage(row.entry.id, "read");
        const history = await Promise.all(found.map((row) => row.store.historyCount(row.entry.id)));
        // 证据链（T7-13）：带 source 的条目校验源状态（源文件存在性 / hash / 快照）
        const sourceStatuses = await Promise.all(found.map((row) => row.entry.source ? checkSource(row.entry, row.store.rootDirectory) : Promise.resolve(undefined)));
        // 摘要过期检查（T4-4）：summary 的 covers 里有条目 updated 比它新 → 末尾提醒
        const staleNotes = [];
        const summaryRows = found.filter((row) => row.entry.type === "summary" && row.entry.covers.length > 0);
        if (summaryRows.length > 0) {
            const pool = await collect("all");
            const coveredById = new Map();
            for (const row of pool) {
                const list = coveredById.get(row.entry.id) ?? [];
                list.push(row.entry);
                coveredById.set(row.entry.id, list);
            }
            for (const row of summaryRows) {
                const newer = [];
                for (const coverId of row.entry.covers) {
                    if (newer.includes(coverId))
                        continue;
                    const covered = coveredById.get(coverId);
                    if (!covered)
                        continue;
                    if (covered.some((entry) => entry.updated > row.entry.updated))
                        newer.push(coverId);
                }
                if (newer.length > 0) {
                    staleNotes.push(`⚠️ 摘要可能过期：有 ${newer.length} 条被覆盖条目比它新（如 ${newer.slice(0, 3).join("、")}），建议更新摘要（可 ${ref("save")} 带 id 覆盖）。`);
                }
            }
        }
        const bodyText = found
            .map((row, index) => [
            `[${row.store.label}] id: ${row.entry.id}`,
            `标题: ${row.entry.title}`,
            `标签: ${row.entry.tags.join(", ") || "(无)"}`,
            `域: ${inferDomain(row.entry)} · 类型: ${row.entry.type}` +
                (row.entry.status === "superseded" ? ` · ⚠️ 已失效（被 ${row.entry.supersededBy ?? "?"} 替代）` : ""),
            `来源项目: ${row.entry.projects.join(", ") || "(无)"}`,
            ...(row.entry.source && sourceStatuses[index]
                ? [`来源: ${row.entry.source} · ${sourceStatuses[index]?.text ?? ""}`]
                : []),
            `创建: ${row.entry.created} · 更新: ${row.entry.updated}` +
                (history[index] > 0 ? ` · 历史版本 ${history[index]} 个（history/${row.entry.id}/）` : ""),
            "",
            row.entry.body,
        ].join("\n"))
            .join("\n\n=====\n\n");
        return { content: staleNotes.length > 0 ? `${bodyText}\n\n${staleNotes.join("\n")}` : bodyText };
    };
    // ---- delete ----
    const remove = async (raw) => {
        const input = raw;
        const idCheck = validateEntryId(input.id, "id");
        if ("error" in idCheck)
            return { content: idCheck.error };
        const id = idCheck.id;
        const found = await find(id, input.scope);
        if (found.length === 0)
            return { content: `错误：找不到条目 ${id}。` };
        const done = [];
        const failed = [];
        for (const row of found) {
            if (input.permanent) {
                const ok = await row.store.remove(row.entry.id);
                if (ok)
                    done.push(`[${row.store.label}] ${row.entry.id}`);
                else
                    failed.push(`[${row.store.label}] ${row.entry.id}（未找到或已被处理）`);
                continue;
            }
            try {
                const ok = await row.store.archive(row.entry.id);
                if (ok)
                    done.push(`[${row.store.label}] ${row.entry.id}`);
                else
                    failed.push(`[${row.store.label}] ${row.entry.id}（未找到或已被处理）`);
            }
            catch (error) {
                failed.push(`[${row.store.label}] ${row.entry.id}（${error?.message ?? error}）`);
            }
        }
        if (done.length === 0 && failed.length > 0) {
            return { content: `错误：${input.permanent ? "删除" : "归档"}失败：${failed.join("；")}` };
        }
        const lines = [`${input.permanent ? "已彻底删除" : "已归档"}记忆：${done.join("、")}`];
        if (failed.length > 0)
            lines.push(`未完成：${failed.join("；")}`);
        return { content: lines.join("\n") };
    };
    // ---- move ----
    const move = async (raw) => {
        const input = raw;
        const idCheck = validateEntryId(input.id, "id");
        if ("error" in idCheck)
            return { content: idCheck.error };
        const id = idCheck.id;
        if (input.to !== "global" && input.to !== "project") {
            return { content: "错误：to 必须是 global 或 project。" };
        }
        const to = input.to;
        const found = await find(id, input.from);
        if (found.length === 0)
            return { content: `错误：找不到条目 ${id}。` };
        if (found.length > 1) {
            return { content: `错误：两层都有 ${id}，请用 from 指定要搬哪一层。` };
        }
        const source = found[0];
        if (source.store.tier === to) {
            return { content: `条目 ${id} 已经在${source.store.label}记忆里，不需要搬动。` };
        }
        const target = pick(to)[0];
        if (!target) {
            return { content: `错误：当前没有可用的项目记忆目录，只能搬到 global。\n${rootsLine()}` };
        }
        const moved = { ...source.entry, tier: target.tier, updated: nowIso() };
        let path;
        try {
            path = await target.write(moved, { exclusive: true });
        }
        catch (error) {
            if (error?.code === "EEXIST") {
                return { content: `错误：${target.label}记忆里已存在同名 id ${id}，先处理那一条再搬。` };
            }
            throw error;
        }
        // 原层归档：失败时保留原件并明确提示（新层已写入，两层会同时存在同名 id）
        let archiveNote = "";
        let archived = false;
        try {
            archived = await source.store.archive(id);
            archiveNote = archived
                ? "\n原层已归档（可恢复）。"
                : "\n注意：原层条目未找到，可能已被其他操作处理。";
        }
        catch (error) {
            archiveNote = `\n警告：新层已写入，但原层归档失败，原件仍在${source.store.label}记忆（${error?.message ?? error}）。`;
        }
        // history/<id>/ 跟着迁到目标层；迁移失败/未归档则明确说明仍留在原层
        let historyNote = "";
        if (archived) {
            try {
                const history = await source.store.migrateHistoryTo(target, id);
                if (history.moved > 0)
                    historyNote += `\n已迁移历史版本 ${history.moved} 个到${target.label}记忆。`;
                if (history.failed > 0) {
                    historyNote += `\n注意：${history.failed} 个历史版本迁移失败，仍留在${source.store.label}记忆 history/${id}/。`;
                }
            }
            catch (error) {
                historyNote += `\n注意：历史版本迁移失败（${error?.message ?? error}），仍留在${source.store.label}记忆 history/${id}/。`;
            }
        }
        else {
            const leftover = await source.store.historyCount(id).catch((error) => {
                console.error(`[memory] 查询残留历史版本失败（${source.store.label} ${id}）：${error?.message ?? error}`);
                return 0;
            });
            if (leftover > 0) {
                historyNote += `\n注意：${leftover} 个历史版本仍留在${source.store.label}记忆 history/${id}/（原层未归档，未迁移）。`;
            }
        }
        // sources/<id>/ 来源快照跟着迁（move 随迁）：与 history 同理
        let sourceNote = "";
        if (archived) {
            try {
                const snapshots = await source.store.migrateSourcesTo(target, id);
                if (snapshots.moved > 0)
                    sourceNote += `\n已迁移来源快照 ${snapshots.moved} 个到${target.label}记忆。`;
                if (snapshots.failed > 0) {
                    sourceNote += `\n注意：${snapshots.failed} 个来源快照迁移失败，仍留在${source.store.label}记忆 sources/${id}/。`;
                }
            }
            catch (error) {
                sourceNote += `\n注意：来源快照迁移失败（${error?.message ?? error}），仍留在${source.store.label}记忆 sources/${id}/。`;
            }
        }
        // 检查被搬条目自身的 supersedes/supersededBy/covers 引用：按 id 跨层查找是否仍可解析
        const refs = [];
        if (moved.supersedes)
            refs.push({ label: "supersedes", id: moved.supersedes });
        if (moved.supersededBy)
            refs.push({ label: "supersededBy", id: moved.supersededBy });
        for (const cover of moved.covers)
            refs.push({ label: "covers", id: cover });
        const dangling = [];
        const crossLayer = [];
        for (const ref of refs) {
            const check = validateEntryId(ref.id, ref.label);
            if ("error" in check) {
                dangling.push(`${ref.label}=${ref.id}`);
                continue;
            }
            const matches = await find(check.id);
            if (matches.length === 0)
                dangling.push(`${ref.label}=${ref.id}`);
            else if (matches.every((row) => row.store.tier !== target.tier)) {
                crossLayer.push(`${ref.label}=${ref.id}（${matches[0].store.label}记忆）`);
            }
        }
        let refNote = "";
        if (dangling.length > 0) {
            refNote += `\n注意：以下引用在两层都找不到（悬空，请修复）：${dangling.join("、")}`;
        }
        if (crossLayer.length > 0) {
            refNote += `\n跨层引用保留（按 id 跨层查找）：${crossLayer.join("、")}`;
        }
        return {
            content: `已把 ${id} 从${source.store.label}记忆搬到${target.label}记忆\n新文件: ${path}${archiveNote}${historyNote}${sourceNote}${refNote}`,
        };
    };
    // ---- audit ----
    const audit = async (raw) => {
        const input = raw;
        const days = Math.max(1, Number(input.stale_days ?? 90) || 90);
        const cutoff = new Date(Date.now() - days * 86400000).toISOString();
        const rows = await collect("all");
        const lines = [];
        // 1. 分层与热层
        for (const store of stores) {
            const own = rows.filter((row) => row.store.tier === store.tier);
            const pinned = own.filter((row) => row.entry.pinned);
            lines.push(`[${store.label}] ${own.length} 条 · 热层 ${pinned.length} 条 · ${store.rootDirectory}`);
            for (const row of pinned)
                lines.push(`   ★ ${row.entry.id} — ${row.entry.title}`);
        }
        lines.push(`合计 ${rows.length} 条（本工具只覆盖当前项目层 + 全局层；其他项目的记忆需在该项目里运行）`);
        // 2. 陈旧
        const stale = rows.filter((row) => row.entry.updated && row.entry.updated < cutoff);
        lines.push("", `陈旧（>${days} 天未更新）：${stale.length} 条`);
        for (const row of stale.slice(0, 8)) {
            lines.push(`   - [${row.store.label}] ${row.entry.id}（${row.entry.updated.slice(0, 10)}）`);
        }
        // 3. 无标签
        const untagged = rows.filter((row) => row.entry.tags.length === 0);
        lines.push(`无标签：${untagged.length} 条`);
        for (const row of untagged.slice(0, 5))
            lines.push(`   - ${row.entry.id}`);
        // 4. 疑似重复（同层标题相似度）：词元集合预计算一次 + 倒排索引只找有共同词的候选对
        const pairs = [];
        for (const store of stores) {
            const own = rows.filter((row) => row.store.tier === store.tier);
            const termSets = own.map((row) => new Set(terms(row.entry.title).filter((term) => term.length >= 2)));
            const inverted = new Map();
            for (let index = 0; index < termSets.length; index++) {
                for (const term of termSets[index]) {
                    const list = inverted.get(term);
                    if (list)
                        list.push(index);
                    else
                        inverted.set(term, [index]);
                }
            }
            const sharedCounts = new Map();
            for (const list of inverted.values()) {
                if (list.length < 2)
                    continue;
                for (let x = 0; x < list.length; x++) {
                    for (let y = x + 1; y < list.length; y++) {
                        const i = list[x];
                        const j = list[y];
                        const key = i * own.length + j;
                        sharedCounts.set(key, (sharedCounts.get(key) ?? 0) + 1);
                    }
                }
            }
            const candidateKeys = [...sharedCounts.keys()].sort((a, b) => a - b);
            for (const key of candidateKeys) {
                const shared = sharedCounts.get(key) ?? 0;
                if (shared < 3)
                    continue;
                const i = Math.floor(key / own.length);
                const j = key % own.length;
                const a = termSets[i];
                const b = termSets[j];
                if (a.size === 0 || b.size === 0)
                    continue;
                const ratio = shared / Math.min(a.size, b.size);
                if (ratio >= 0.6) {
                    pairs.push(`   - [${store.label}] ${own[i].entry.id} ↔ ${own[j].entry.id}（${Math.round(ratio * 100)}%）`);
                }
            }
        }
        lines.push("", `疑似重复：${pairs.length} 组`);
        lines.push(...pairs.slice(0, 6));
        // 5. 使用频率
        for (const store of stores) {
            const usage = await store.usage();
            const own = rows.filter((row) => row.store.tier === store.tier);
            const used = own.filter((row) => (usage.get(row.entry.id)?.hits ?? 0) > 0);
            lines.push("", `[${store.label}] 有使用记录 ${used.length}/${own.length} 条`);
            const top = used
                .map((row) => ({ row, hits: usage.get(row.entry.id)?.hits ?? 0 }))
                .sort((a, b) => b.hits - a.hits)
                .slice(0, 5);
            for (const item of top)
                lines.push(`   ${item.hits}× ${item.row.entry.id}`);
            const suggest = own
                .filter((row) => !row.entry.pinned)
                .map((row) => ({ row, hits: usage.get(row.entry.id)?.hits ?? 0 }))
                .filter((item) => item.hits >= 3)
                .sort((a, b) => b.hits - a.hits)
                .slice(0, 3);
            if (suggest.length > 0) {
                lines.push(`   建议设热层（常用但未 pin）：${suggest.map((item) => item.row.entry.id).join(", ")}`);
            }
        }
        // 6. 损坏条目 / id 不一致 / 孤儿 tmp / 索引一致性
        for (const store of stores) {
            const root = store.rootDirectory;
            const scan = await store.scan();
            const broken = scan.broken;
            const mismatches = scan.mismatches;
            lines.push("", `[${store.label}] 损坏条目 ${broken.length} 个（.md 文件 ${scan.mdFiles} 个 / 成功解析 ${scan.entries.length} 个）`);
            for (const item of broken.slice(0, 8))
                lines.push(`   - entries/${item.file}：${item.reason}`);
            if (scan.mdFiles !== scan.entries.length + broken.length) {
                lines.push(`   - 对账差异：.md 文件 ${scan.mdFiles} 个 ≠ 成功解析 ${scan.entries.length} + 损坏 ${broken.length}`);
            }
            if (mismatches.length > 0) {
                lines.push(`[${store.label}] id 不一致 ${mismatches.length} 条（以文件名为准）：`);
                for (const item of mismatches.slice(0, 8)) {
                    lines.push(`   - entries/${item.file}：frontmatter id=${item.metaId}，实际 id=${item.file.slice(0, -3)}`);
                }
            }
            const tmpDirs = [
                { prefix: "", dir: root },
                { prefix: "entries/", dir: join(root, "entries") },
                { prefix: "archive/", dir: join(root, "archive") },
            ];
            const tmps = [];
            for (const item of tmpDirs) {
                let files = [];
                try {
                    files = await readdir(item.dir);
                }
                catch (error) {
                    if (error?.code !== "ENOENT") {
                        console.error(`[memory] audit 读取目录失败（${item.dir}）：${error?.message ?? error}`);
                    }
                }
                for (const file of files) {
                    if (file.toLowerCase().endsWith(".tmp"))
                        tmps.push(`${item.prefix}${file}`);
                }
            }
            let indexRaw = "";
            try {
                indexRaw = await readFile(join(root, "INDEX.md"), "utf8");
            }
            catch (error) {
                if (error?.code !== "ENOENT") {
                    console.error(`[memory] audit 读取 INDEX.md 失败（${store.label}）：${error?.message ?? error}`);
                }
            }
            const count = rows.filter((row) => row.store.tier === store.tier).length;
            const declared = /共 (\d+) 条/.exec(indexRaw)?.[1];
            const ok = declared === String(count);
            lines.push(`[${store.label}] 索引${ok ? "一致" : `不一致（INDEX=${declared ?? "?"} / 实际=${count}）`}；孤儿 tmp ${tmps.length} 个`);
            for (const tmp of tmps.slice(0, 5))
                lines.push(`   - ${tmp}`);
        }
        // 7. 摘要层：覆盖的条目比摘要新 = 摘要过期（过期的摘要会骗人）
        const summaries = rows.filter((row) => row.entry.type === "summary");
        const byId = new Map(rows.map((row) => [row.entry.id, row]));
        const staleSummaries = [];
        for (const row of summaries) {
            const newer = [];
            for (const id of row.entry.covers) {
                const covered = byId.get(id);
                if (covered && covered.entry.updated > row.entry.updated)
                    newer.push(id);
            }
            if (newer.length > 0) {
                staleSummaries.push(`   - [${row.store.label}] ${row.entry.id} 有 ${newer.length} 条被覆盖条目比它新（如 ${newer[0]}），该刷新`);
            }
        }
        lines.push("", `摘要层：${summaries.length} 条 · 待刷新 ${staleSummaries.length} 条`);
        lines.push(...staleSummaries.slice(0, 6));
        // 7b. 摘要触发建议（T4-2）：每层每域 active 非摘要条目 ≥ SUMMARY_SUGGEST_MIN 且无 active 摘要 → 给可照抄的 memory_save 参数
        const summarySuggestions = [];
        for (const store of stores) {
            const own = rows.filter((row) => row.store.tier === store.tier);
            const buckets = new Map();
            for (const row of own) {
                const domain = domainOf(row.entry);
                const bucket = buckets.get(domain) ?? { active: [], hasSummary: false };
                if (row.entry.type === "summary") {
                    if (row.entry.status === "active")
                        bucket.hasSummary = true;
                }
                else if (row.entry.status === "active") {
                    bucket.active.push(row.entry);
                }
                buckets.set(domain, bucket);
            }
            const ordered = [...buckets.entries()]
                .filter(([, bucket]) => bucket.active.length >= SUMMARY_SUGGEST_MIN && !bucket.hasSummary)
                .sort((a, b) => b[1].active.length - a[1].active.length || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
            for (const [domain, bucket] of ordered) {
                const covers = JSON.stringify(bucket.active.map((entry) => entry.id));
                summarySuggestions.push(`   - [${store.label}] ${domain} 域 active ${bucket.active.length} 条且无摘要，建议建摘要（可直接照抄）：`);
                summarySuggestions.push(`     ${ref("save")}({ scope: "${store.tier}", type: "summary", domain: "${domain}", ` +
                    `title: "域摘要·${domain}：…", covers: ${covers}, ` +
                    `content: "写 ~200 字：本域覆盖什么 + 关键结论 + 易踩坑" })`);
            }
        }
        if (summarySuggestions.length > 0) {
            lines.push("", `摘要建议（域内 active 非摘要 ≥${SUMMARY_SUGGEST_MIN} 条且无 active 摘要）：`);
            lines.push(...summarySuggestions);
        }
        // 7c. 证据链源校验（T7-14）：跨两层批量比对带 source 条目的 hash / 快照
        const sourceSummary = await summarizeSources(rows.map((row) => ({ storeRoot: row.store.rootDirectory, label: row.store.label, entry: row.entry })));
        lines.push("", formatSourceSummary(sourceSummary));
        for (const issue of sourceSummary.issues.slice(0, 8)) {
            lines.push(`   - [${issue.label}] ${issue.id}：${issue.status.text}（来源 ${issue.source}）`);
        }
        // 8. 域分布与域健康：非内置域清单 + 孤儿域（active <2 条）最近邻归并建议
        const domainCounts = new Map();
        const domainActiveCounts = new Map();
        for (const row of rows) {
            const key = domainOf(row.entry);
            domainCounts.set(key, (domainCounts.get(key) ?? 0) + 1);
            if (row.entry.status === "active")
                domainActiveCounts.set(key, (domainActiveCounts.get(key) ?? 0) + 1);
        }
        const orphans = [...domainCounts.keys()].filter((name) => (domainActiveCounts.get(name) ?? 0) < 2);
        lines.push(`域：${domainCounts.size} 个` +
            (orphans.length > 0
                ? ` · 孤儿域（active <2 条，可考虑归并）：${orphans.slice(0, 12).join(", ")}`
                : ""));
        const customDomains = [...domainCounts.entries()]
            .filter(([name]) => !DEFAULT_DOMAINS.includes(name))
            .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
        if (customDomains.length > 0) {
            lines.push(`   非内置域 ${customDomains.length} 个：${customDomains
                .map(([name, count]) => `${name} (${count})`)
                .join("、")}`);
        }
        if (orphans.length > 0) {
            // 与 autoDomain 同一套域画像（tf-idf 质心 + cosine），只对孤儿域算
            const suggestions = suggestDomainMerges(rows.map((row) => row.entry), orphans);
            for (const item of suggestions.slice(0, 12)) {
                lines.push(item.target
                    ? `   - 孤儿域 ${item.domain}：建议并入 ${item.target}（相似度 ${Math.round(item.similarity * 100)}%）`
                    : `   - 孤儿域 ${item.domain}：暂无可并入的最近邻`);
            }
        }
        return { content: lines.join("\n") };
    };
    // ---- review ----
    const review = async (raw) => {
        const input = (raw ?? {});
        try {
            const result = await runReview({
                globalStore,
                projectStore,
                now: new Date(),
                dryRun: input.dry_run === true,
            });
            return { content: result.summaryText };
        }
        catch (error) {
            return {
                content: `错误：记忆复盘执行失败：${error?.message ?? error}`,
            };
        }
    };
    const handlers = {
        save,
        search,
        list,
        map,
        read,
        delete: remove,
        move,
        audit,
        review,
    };
    return {
        handlers,
        layout,
        globalStore,
        projectStore,
        stores,
        rootsLine,
        readContextRowsFromIndex,
        collectAll: () => collect("all"),
    };
}
