# 全局记忆存储

这是 OpenCode 的**全局层长期记忆**：所有项目共享。项目专属的记忆不在这里，而在各自仓库的
`<项目根>/.opencode/memory/`。

```
memory/
├── README.md          本文件
├── INDEX.md           自动生成的条目索引（每次写入后刷新）
├── entries/           每条记忆一个 markdown 文件：<id>.md
└── archive/           被删除的条目移到这里，可人工恢复
```

## 文件格式

`entries/<id>.md`，id 形如 `20261015153012-git-commit-style`：

```markdown
---
id: 20261015153012-git-commit-style
tier: global
title: 提交信息用中文，不用 Conventional Commits
tags: git, preferences
projects: demo-project
created: 2026-10-15T07:30:12.000Z
updated: 2026-10-15T07:30:12.000Z
---

正文：事实 + 适用范围 + 原因。
```

`tags` 和 `projects` 用英文逗号分隔。`tier` 说明这条属于哪一层（手动复制文件时靠它自描述）。

## 怎么用

- 平常不用手动动这里的文件，由 agent 通过记忆工具维护（OpenCode Code Mode：`tools.memory.save` /
  `tools.memory.search` / `tools.memory.list` / `tools.memory.read` / `tools.memory.delete` 等；MCP 宿主：`memory_save` 等）；
- 想手写一条也可以：新建 `entries/<id>.md`，id 唯一即可，下次写入时 `INDEX.md` 会刷新；
- 想整体备份或迁移：直接对 `memory/` 做 git 或拷贝；
- 想清空全部全局记忆：删掉 `entries/` 下的文件即可。

## 什么内容该放这一层

换到别的项目依然成立的事实：用户偏好与禁忌、本机环境与工具链、通用做法与命令、通用踩坑
结论。只在某个仓库成立的约定、决策、路径等，放那个仓库的项目记忆。
