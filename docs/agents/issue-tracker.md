# Issue Tracker：GitHub

本仓库的 Issue 与规格说明均托管在 GitHub Issues（`sadlll/dingtalk-docs-skill`）。所有操作均使用 `gh` CLI 完成。

## 操作规范

- **创建 Issue**：`gh issue create --title "..." --body "..."`。多行正文请使用 heredoc。
- **读取 Issue**：`gh issue view <number> --json number,title,body,labels,comments`。
- **列出 Issue**：`gh issue list --state open --json number,title,body,labels,comments --jq '[.[] | {number, title, body, labels: [.labels[].name], comments: [.comments[].body]}]'`，并按需搭配 `--label` 和 `--state` 过滤。
- **将 Issue 设为父 Issue 的子 Issue（sub-issue）**：`gh issue create --parent <parent> ...`，或事后执行 `gh issue edit <parent> --add-sub-issue <child>`（需 `gh` 2.94+）。旧版本 `gh` 可使用：`gh api --method POST repos/<owner>/<repo>/issues/<parent>/sub_issues -F sub_issue_id=<child-db-id>`（数据库 ID，参见下方**阻塞依赖**）。若仓库未启用 sub-issues，则在子 Issue 正文顶部注明 `Part of #<parent>`。
- **阻塞依赖（Blocking）**：使用 GitHub **原生 Issue 依赖**作为权威且界面可见的表示方式。通过 `gh issue create --blocked-by <n>,<n> ...` 或 `gh issue edit <child> --add-blocked-by <blocker>` 添加依赖关系（需 `gh` 2.94+）。旧版本 `gh` 可使用：`gh api --method POST repos/<owner>/<repo>/issues/<child>/dependencies/blocked_by -F issue_id=<blocker-db-id>`，其中 `<blocker-db-id>` 为阻塞方 Issue 的数字**数据库 ID**（通过 `gh api repos/<owner>/<repo>/issues/<n> --jq .id` 获取，*不是* `#number` 或 `node_id`）。若原生依赖不可用，则退回在子 Issue 正文顶部注明 `Blocked by: #<n>, #<n>`。当所有阻塞方 Issue 均关闭后，该任务即解除阻塞。
- **统计未关闭的阻塞项**：`gh api repos/<owner>/<repo>/issues/<n> --jq .issue_dependencies_summary.blocked_by`（仅统计 open 状态的阻塞项；为 0 表示可开始执行）。`gh issue view <n> --json blockedBy` 也会包含已关闭的阻塞项，因此需显式过滤：`--jq '[.blockedBy.nodes[] | select(.state == "OPEN")] | length'`。
- **评论 Issue**：`gh issue comment <number> --body "..."`
- **添加 / 移除标签**：`gh issue edit <number> --add-label "..."` / `--remove-label "..."`
- **关闭 Issue**：先通过 `gh issue comment <number> --body "..."` 发布关闭说明，再执行 `gh issue close <number>`。注意：对已关闭的 Issue 执行 `gh issue close --comment` 会静默丢弃评论且仍返回退出码 0。

目标仓库默认从 `git remote -v` 推断；在本地克隆目录内运行 `gh` 时会自动识别。

仅向用户自己的仓库提交 Issue，严禁向 `mattpocock/skills`（技能源仓库）创建 Issue（除非用户本人拥有该仓库）。在 fork 仓库中 `gh` 可能默认指向上游父仓库，因此在每次会话首次执行 `gh issue create` 之前，应先通过 `gh repo view --json nameWithOwner` 检查目标仓库，若不是用户的仓库须先与用户确认。

## 将 Pull Request 纳入 Triage 入口

**PR 作为需求入口（PRs as a request surface）：no。** *（若本仓库将外部 PR 视作功能需求进行分诊，请将此项改为 `yes`；`/triage` 会读取该标记。）*

当设置为 `yes` 时，PR 将使用与 Issue 相同的标签和状态流转，对应使用 `gh pr` 命令：

- **读取 PR**：先执行 `gh pr view <number>`，再执行 `gh pr view <number> --comments`（非 TTY 环境下 `--comments` 仅输出评论而不包含正文），以及使用 `gh pr diff <number>` 查看变更 diff。
- **列出待分诊的外部 PR**：`gh api --paginate 'repos/{owner}/{repo}/pulls?state=open' --jq '.[] | select(.author_association | IN("OWNER","MEMBER","COLLABORATOR") | not) | {number, title, author: .user.login, author_association, labels: [.labels[].name]}'`。
- **评论 / 打标签 / 关闭**：`gh pr comment`、`gh pr edit --add-label`/`--remove-label`、`gh pr close`。

GitHub 中 Issue 与 PR 共享同一套编号空间，因此单个 `#42` 可能指代两者之一：先用 `gh pr view 42` 解析，不存在时再回退到 `gh issue view 42`。

## 当技能要求“发布到 Issue Tracker”时

创建一个 GitHub Issue。

## 当技能要求“获取相关任务单”时

按上方**读取 Issue** 的规范读取对应 Issue。

## Wayfinder 操作规范

供 `/wayfinder` 使用。**地图（map）** 为单个父 Issue，其**子 Issue（child）** 为各具体任务单。

- **地图（Map）**：单个带有 `wayfinder:map` 标签的 Issue，正文承载 Notes / Decisions-so-far / Fog 内容，通过 `gh issue create --label wayfinder:map` 创建。
- **子任务（Child ticket）**：作为 GitHub sub-issue 关联至地图 Issue（参见**将 Issue 设为父 Issue 的子 Issue**）。若未启用 sub-issues，则将子任务加入地图正文的 task list，并在子任务正文顶部注明 `Part of #<map>`。标签格式为 `wayfinder:<type>`（`research`/`prototype`/`grilling`/`task`）。认领后将任务指派给当前推进的开发者。
- **阻塞依赖**：参见上方操作规范中的**阻塞依赖**。
- **前沿查询（Frontier query）**：按地图顺序列出所有 open 状态、无人认领且无未关闭阻塞项的子 Issue，取第一个作为下一项任务：`gh api --paginate repos/{owner}/{repo}/issues/<map>/sub_issues --jq '.[] | select(.state == "open" and (.assignees | length) == 0 and .issue_dependencies_summary.blocked_by == 0) | "#\(.number) \(.title)"'`。若未启用 sub-issues，则改为读取地图正文中的 task list，并排除已指派或 `Blocked by` 行中仍有 open Issue 的条目。
- **认领（Claim）**：`gh issue edit <n> --add-assignee @me`，作为本次会话的首次写入操作。
- **解决（Resolve）**：先执行 `gh issue comment <n> --body "<answer>"`，再执行 `gh issue close <n>`，最后将结论摘要与链接追加到地图 Issue 的 Decisions-so-far 章节。
