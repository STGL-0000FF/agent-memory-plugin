/** 插件版本：改动时同步更新 CHANGELOG.md；setup 在服务日志打印，INDEX.md 头部也带 */
export const PLUGIN_VERSION = "0.3.1";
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
];
/** 证据链：源快照上限（5 MB，超过只记 hash 不存快照） */
export const SOURCE_SNAPSHOT_MAX_BYTES = 5 * 1024 * 1024;
/** 证据链：快照目录名（<store 根>/sources/<entry-id>/<basename>） */
export const SOURCES_DIR = "sources";
export const HOT_HEADER = "[记忆热层] 已固化的记忆索引（正文用 memory_read 读，不要只看标题就下结论）";
/** 热层：手工 pin（pinned_by ≠ "review"）全部展示、不占额度；自动 pin（pinned_by: review）单独受下面两项预算约束 */
export const HOT_AUTO_LIMIT = 8;
export const HOT_LINE_CHARS = 80;
export const HOT_AUTO_TOTAL_CHARS = 800;
/** 命中过多时的输出上限，避免一次检索撑爆上下文。 */
export const SEARCH_OUTPUT_LIMIT = 12000;
/** 域内 active 非摘要条目达到这个数且该域没有 active 摘要时，audit 给出建摘要建议（T4-2） */
export const SUMMARY_SUGGEST_MIN = 15;
