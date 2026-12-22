/** 简易 frontmatter 读写：只用 `key: value` 单行，避免引入 YAML 依赖。 */
export function oneLine(value) {
    return value.replace(/\r?\n/g, " ").replace(/\s+/g, " ").trim();
}
export function parseList(value) {
    if (typeof value !== "string" || !value)
        return [];
    const out = [];
    for (const part of value.replace(/^\uFEFF/, "").split(",")) {
        const item = part.replace(/[\r\n]+/g, " ").trim();
        if (item.length > 0)
            out.push(item);
    }
    return out;
}
// ---------------------------------------------------------------- text utils
const STOPWORDS = new Set([
    "the", "a", "an", "and", "or", "of", "to", "in", "is", "are", "was", "were", "for",
    "with", "on", "at", "by", "it", "its", "this", "that", "these", "those", "be", "as",
    "from", "we", "i", "you", "he", "she", "they", "not", "but", "if", "then", "so",
    "的", "了", "是", "在", "和", "就", "也", "都", "要", "把", "被", "你", "我", "他",
    "她", "它", "们", "一个", "这个", "那个", "以及", "然后", "如果", "因为", "所以",
]);
/** 把文本切成检索用的词元：ASCII 词 + 中文 bigram。 */
export function terms(text) {
    const out = [];
    const lower = text.toLowerCase();
    for (const word of lower.match(/[a-z0-9_+#.@/-]{2,}/g) ?? []) {
        if (!STOPWORDS.has(word))
            out.push(word);
    }
    for (const run of lower.match(/[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]+/g) ?? []) {
        if (run.length === 1) {
            out.push(run);
            continue;
        }
        for (let i = 0; i < run.length - 1; i++)
            out.push(run.slice(i, i + 2));
    }
    return out;
}
export function countOccurrences(haystack, needle) {
    if (!needle)
        return 0;
    let count = 0;
    let from = 0;
    for (;;) {
        const at = haystack.indexOf(needle, from);
        if (at === -1)
            return count;
        count++;
        from = at + needle.length;
        if (count >= 50)
            return count;
    }
}
export function snippet(body, needles, max) {
    const flat = body.replace(/\s+/g, " ").trim();
    if (flat.length <= max)
        return flat;
    let best = -1;
    for (const needle of needles) {
        const at = flat.toLowerCase().indexOf(needle);
        if (at !== -1 && (best === -1 || at < best))
            best = at;
    }
    if (best === -1)
        return flat.slice(0, max) + "…";
    const start = Math.max(0, best - Math.floor(max / 3));
    const slice = flat.slice(start, start + max);
    return (start > 0 ? "…" : "") + slice + (start + max < flat.length ? "…" : "");
}
export function nowIso() {
    return new Date().toISOString();
}
export function stamp() {
    return nowIso().replace(/[-:T]/g, "").slice(0, 14);
}
export function slugify(title) {
    return title
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-+|-+$/g, "")
        .slice(0, 40)
        .replace(/-+$/g, "");
}
/** 纯中文等没有 ASCII 词时，用短哈希保证 id 可读且不易撞。 */
export function hash6(text) {
    let hash = 0x811c9dc5;
    for (let i = 0; i < text.length; i++) {
        hash ^= text.charCodeAt(i);
        hash = Math.imul(hash, 0x01000193) >>> 0;
    }
    return hash.toString(16).padStart(8, "0").slice(0, 6);
}
export function tierLabel(tier) {
    return tier === "global" ? "全局" : "项目";
}
const ENTRY_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,120}$/;
/** id 白名单：小写字母/数字开头，只允许小写字母/数字/点/下划线/短横线；拒绝路径分隔符与冒号。 */
export function validateEntryId(value, label = "id") {
    const id = String(value ?? "").trim();
    if (!id)
        return { error: `错误：${label} 不能为空。` };
    if (id === "." || id === ".." || /[/\\:]/.test(id) || !ENTRY_ID_PATTERN.test(id)) {
        return {
            error: `错误：${label} 非法「${id}」：只允许小写字母、数字、点、下划线、短横线，以字母或数字开头，最长 121 字符；不能包含路径分隔符或冒号。`,
        };
    }
    return { id };
}
export function assertEntryId(value, label = "id") {
    const result = validateEntryId(value, label);
    if ("error" in result)
        throw new Error(result.error);
    return result.id;
}
export function normalizeType(value) {
    if (!value)
        return undefined;
    const clean = value.trim().toLowerCase();
    return ["fact", "rule", "decision", "template", "summary", "rejected"].includes(clean)
        ? clean
        : undefined;
}
export function normalizeTags(input) {
    if (input === undefined || input === null)
        return { tags: [] };
    if (!Array.isArray(input)) {
        return { tags: [], error: "错误：tags 必须是字符串数组（不能传单个字符串）。" };
    }
    const out = [];
    for (const raw of input) {
        if (typeof raw !== "string")
            return { tags: [], error: "错误：tags 的每一项都必须是字符串。" };
        if (/[,\r\n]/.test(raw)) {
            return { tags: [], error: `错误：标签「${raw.replace(/[\r\n]+/g, " ")}」不能包含逗号或换行。` };
        }
        const clean = oneLine(raw).toLowerCase().replace(/^#/, "").trim();
        if (clean && !out.includes(clean))
            out.push(clean);
    }
    return { tags: out };
}
export function normalizeProjects(input) {
    if (input === undefined || input === null)
        return { projects: [] };
    if (!Array.isArray(input)) {
        return { projects: [], error: "错误：projects 必须是字符串数组（不能传单个字符串）。" };
    }
    const out = [];
    for (const raw of input) {
        if (typeof raw !== "string")
            return { projects: [], error: "错误：projects 的每一项都必须是字符串。" };
        const clean = oneLine(raw);
        if (clean && !out.includes(clean))
            out.push(clean);
    }
    return { projects: out };
}
export function normalizeCoverIds(input) {
    if (input === undefined || input === null)
        return { covers: [] };
    if (!Array.isArray(input))
        return { covers: [], error: "错误：covers 必须是条目 id 的字符串数组。" };
    const out = [];
    for (const raw of input) {
        if (typeof raw !== "string")
            return { covers: [], error: "错误：covers 的每一项都必须是条目 id 字符串。" };
        const check = validateEntryId(raw, "covers 条目 id");
        if ("error" in check)
            return { covers: [], error: check.error };
        if (!out.includes(check.id))
            out.push(check.id);
    }
    return { covers: out };
}
