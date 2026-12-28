---
description: 把内容记入长期记忆（自动判断全局/项目层）
---

调用 `tools.memory.save` 把下面的内容写入长期记忆。要求：

1. **自己判断 scope**：换到别的项目还成立 → `global`；只对当前仓库成立 → `project`。
   拿不准优先 `project`。如果内容开头写了「全局」「项目」「global」「project」等字眼，
   按用户指定的层来（并把那个前缀从正文里去掉）。
2. 自己拟一个便于检索的 title，给出 2-4 个 tags。
3. 正文写清事实、适用范围和原因，别只写结论。
4. 写入前可先 `tools.memory.search` 看有没有同类条目：是同一件事就带 `id` 更新，不要重复记。

内容：

$ARGUMENTS
