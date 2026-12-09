# 文档标题重命名参考指南（`dtdoc doc rename`，`ADR-0006`）

修改单篇文字文档（`adoc`）的**文档标题（Document Title）**时，唯一入口为 `dtdoc doc rename`（100% 纯 HTTP，零浏览器兜底，与正文 WebSocket 和修订版本 `revision` 解耦）。

## 命令行用法

```bash
dtdoc doc rename <url|nodeId> --title <newTitle> [--expected-title <oldTitle>] [--dry-run] [--yes]
```

- `--title <newTitle>`：必填；CLI 自动 `trim()` 首尾空白，发网前 Fail-Fast 拒绝空串、`\r`/`\n`/`\t` 等控制字符及超过 255 字符的值（`INVALID_ARGUMENT`）。若新标题以 `-` 开头，必须写作 `--title=<newTitle>`。
- `--expected-title <oldTitle>`：可选；启用标题级 CAS 乐观锁，与当前标题不一致时返回 `REVISION_CONFLICT`。
- `--dry-run`：纯 HTTP 预检标题差异，零写入。
- `--yes`：确认执行重命名（若目标标题与线上当前标题完全一致，命令直接幂等返回 `applied: false`、`unchanged: true`，不触发 `CONFIRMATION_REQUIRED`）。

## 执行与验收要点

1. 当用户已明确指定目标文档节点与新标题且无歧义时，直接带 `--yes`（或 `--expected-title <oldTitle> --yes`）落盘；若标题/目标存在歧义或触发 `REVISION_CONFLICT`（查看 `details.expectedTitle` 与 `details.currentTitle`），先向用户确认再提交。
2. 正式提交后核验回执：`ok: true`、`data.applied: true`、`data.verified: true` 及 `data.verification.readBackTitle === newTitle`。
3. `doc rename` **不会**自动同步正文内的 `# H1` 一级标题块；若需同步修改正文标题块，请另外使用 `dtdoc doc update` 按安全写入流程更新正文。
