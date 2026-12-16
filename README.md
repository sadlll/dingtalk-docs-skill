# dingtalk-docs-skill

用命令行工具 `dtdoc` 或 AI Agent 读取、改名和编辑已有的钉钉文字文档（`adoc`）。只需文档链接和有访问权限的钉钉账号，无需企业开放平台应用授权。

支持知识库和个人空间中的单篇文档。可以改一段文字、追加 Markdown、调整表格或插入图片和图示。暂不支持新建文档、浏览目录、管理权限或编辑独立的电子表格和多维表。

## 安装并读取第一篇文档

需要 Node.js 22 或更高版本。扫码登录时会打开本机 Google Chrome，日常读写无需浏览器。

```bash
git clone https://github.com/sadlll/dingtalk-docs-skill.git
cd dingtalk-docs-skill
npm ci
npm run build
npm link

dtdoc auth login
dtdoc auth status
```

把下面的链接换成你的文档地址，也可以直接使用 `nodeId`。

```bash
DOC='https://alidocs.dingtalk.com/i/nodes/<nodeId>'
dtdoc doc read "$DOC" --with-ids
```

命令输出 JSON，包含 Markdown 正文、块 ID 和修订版本 `revision`。登录会话保存在本机，可用 `dtdoc auth logout` 清除。无图形界面时可[使用环境变量登录](docs/cli.md#认证与网页会话管理)。

## 预览一次正文修改

在同一终端中，把 `13` 换成刚读到的修订版本。下面的命令只预览在文末追加一段文字的效果。

```bash
dtdoc doc update "$DOC" --mode append --revision 13 --content '本周已完成接口联调。' --dry-run
```

确认目标和新增内容无误后，将 `--dry-run` 换成 `--yes` 提交。工具会自动回读核验。遇到版本冲突时，重新读取并预览。删除或覆盖复杂表格、白板等保留块前，请先检查[受影响的块和写入风险](docs/cli.md#内置安全护栏)。

修改文档标题请用 `dtdoc doc rename`，它不会改动正文中的一级标题。

## 接入 AI Agent

完成安装和登录后，在仓库根目录执行以下命令，将整个仓库链接到 Agent 的技能目录。默认使用 `~/.agents/skills`，也可将第一行换成对应的 `~/.codex/skills`、`~/.claude/skills` 或 `~/.cursor/skills`。

```bash
SKILLS="$HOME/.agents/skills"
mkdir -p "$SKILLS"
ln -s "$(pwd)" "$SKILLS/dingtalk-docs-skill"
```

确认 Agent 能在 `PATH` 中找到 `dtdoc` 并加载 [SKILL.md](SKILL.md)，然后试试这条指令。

> 读取这篇钉钉文档（粘贴链接），把「本周进展」整理成表格。先给我看预览，等我确认再写入。

## 按需查阅

- [CLI 使用手册](docs/cli.md)涵盖读取、改名、八种正文更新模式和错误码。
- [富文本与保留块](docs/cli.md#富文本与保留块)介绍 Markdown 支持范围。[图片与图示](docs/cli.md#图片与图示)提供 PNG、白板、脑图、流程图和路线图示例。
- 开发前可查阅[术语表](GLOSSARY.md)和[架构决策](docs/adr/)。本地检查运行 `npm run check`，线上验证见[测试与回归指南](docs/cli.md#测试与线上回归)。
