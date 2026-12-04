---
name: dingtalk-docs-skill
description: 钉钉网页版文字文档（adoc）读写与安全更新：基于本机网页会话（无需企业开放平台授权），通过 dtdoc CLI 读取单篇文档节点、块级局部替换、末尾追加与整篇覆写。不含知识库空间/目录树、权限管理或表格/多维表/脑图/白板。
metadata:
  cli_version: ">=0.1.0"
  requires:
    bins:
      - dtdoc
---

# 钉钉网页版文字文档 Skill（`dtdoc`）

## 最小执行契约

- 统一使用 `dtdoc`；stdout 始终为单行结构化 JSON（`ok: true/false`），按真实返回字段判定状态，不凭退出码宣称成功。
- 严格复用命令返回的真实 `nodeId`、`blockId` 与 `revision`，不猜测任何参数、块标识或修订版本。
- **凭据零暴露**：绝不读取、打印、记录或向用户索要 Cookie、`doc_atoken`、`XSRF-TOKEN`、`accessToken` 或 `DINGTALK_COOKIE` 原文；需认证时只提示用户在本机终端执行 `dtdoc auth login`。
- **工具边界与防魔改纪律**：遇到 `dtdoc` 尚未支持的块类型（如图片、画布型流程图 `/lct`、复杂合并/着色表格、白板、脑图等）时，必须直接向用户说明能力边界或改用受支持的标准 Markdown 语法；**严禁复制、临时魔改 `dtdoc` 本机源码，或绕过 CLI 私自拼接未验证的私有 JSONML 协议载荷**。
- 写操作必须遵循**先读定锚 → 最小更新模式 → `--dry-run` 预览与确认 → `--yes` 提交 → 回读核验**，答复时明确区分完成、待确认、阻塞或失败。

## Golden Route（唯一命令路由）

| 用户意图 | 唯一推荐入口 | 关键边界 |
|---|---|---|
| 检查本机网页会话是否有效 | `dtdoc auth status` | 纯 HTTP 探活（`transport: "http"`），核验 `data.authenticated === true` |
| 采集或刷新本机网页会话 | `dtdoc auth login [--timeout <ms>]` | 拉起本机 Chrome 扫码登录并落盘为 `0600` 会话文件；仅在需要人机扫码时提示用户执行 |
| 清除本机网页会话 | `dtdoc auth logout` | 删除本地会话文件；若环境设置了 `DINGTALK_COOKIE`，会报告 `envFallbackActive: true` |
| 读取单篇文字文档（`adoc`） | `dtdoc doc read <url\|nodeId> [--format markdown\|json] [--with-ids]` | 写前必加 `--with-ids` 获取 `revision` 与 `blockId`；需完整块元信息用 `--format json` |
| 局部精准替换单个文档块（首选） | `dtdoc doc update <url\|nodeId> --mode replace (--block-id <id> \| --match <text>) (--content <md> \| --content-file <path> \| stdin) [--revision <rev>] [--dry-run] [--yes] [--force]` | `--block-id` 与 `--match` 二选一；仅改动目标块，其余文档块与保留块 100% 原样无损 |
| 末尾追加新内容 | `dtdoc doc update <url\|nodeId> --mode append (--content <md> \| --content-file <path> \| stdin) [--revision <rev>] [--dry-run] [--yes] [--force]` | 仅在文档末尾新增文档块，不改动既有块与保留块 |
| 在指定块之前或之后新增内容 | `dtdoc doc update <url\|nodeId> --mode insert (--block-id <id> \| --match <text>) --position <before\|after> (--content <md> \| --content-file <path> \| stdin) [--revision <rev>] [--dry-run] [--yes]` | `--position` 必填；用 `--block-id` 锚定保留块时无需 `--force` |
| 删除指定文档块或清理空段落 | `dtdoc doc update <url\|nodeId> --mode delete (--block-id <id1,id2,...> \| --start-block-id <start> --end-block-id <end> \| --match <text>) [--revision <rev>] [--dry-run] [--yes] [--force]` | 支持重复传入 `--block-id`；至少保留一个顶层块；删除保留块须经确认后传 `--force --yes` |
| 整篇覆写文档（高风险，慎用） | `dtdoc doc update <url\|nodeId> --mode overwrite (--content <md> \| --content-file <path> \| stdin) [--revision <rev>] [--dry-run] [--yes] [--force]` | 仅当用户明确要求全文重写时使用；含保留块时默认拦截，须经确认后传 `--force --yes` |

## 安全写入流程

按顺序执行以下 5 步，每步满足完成条件后再进入下一步：

1. **会话确认（按需）**：首次操作或刚遇认证异常时执行 `dtdoc auth status`，确认 `ok: true` 且 `data.authenticated: true`。
2. **先读定锚**：执行 `dtdoc doc read <url|nodeId> --with-ids`，记录 `nodeId`、权威 `data.revision`、目标 `blockId` 及 `data.hasOpaqueBlocks`（保留块以 `<!-- block:<blockId> type:<type> -->` 显式占位）。
3. **最小变更选路**：单段/单节修改优先 `--mode replace`，末尾新增用 `--mode append`，指定块前后新增用 `--mode insert`，仅全文重写需求才选 `--mode overwrite`。`--content` 与 `--content-file` 互斥，长文本优先 `--content-file` 或管道 `stdin`。
4. **预览与确认门禁**：执行带 `--revision <rev> --dry-run` 的命令，检查 `targetBlocks`、`addedBlocks`、`removedBlocks` 与 `riskSummary`（特别是 `affectsOpaqueBlocks` 与 `affectedOpaqueBlocks`）。向用户展示变更摘要与风险，获得明确确认后再传 `--yes` 提交；禁止跳过确认直接试探写入。
5. **写后核验**：检查提交返回 `ok: true`、`data.applied: true`、`data.verified: true`、`data.newRevision > data.baseRevision` 及 `data.verification.matchedBlockCount`；全部满足才可报告写入完成。

## 富文本块语法与修订规范

四类双向无损富文本块统一通过标准 Markdown 写入，并与钉钉原生块无损往返（其余复杂块自动作为保留块受保护）：

| 富文本块（类型） | 推荐 Markdown 语法 | 关键边界与降级规则 |
|---|---|---|
| 简单表格（`table`） | 标准 GFM 表格：表头 + `\| --- \|` 分隔行 + 数据行；支持行内格式、行内公式、`<br>` 换行与 `\\|` 转义 | 自动估算列宽并加粗表头；含合并单元格、自定义着色、单元格多块/保留元素或分栏（`sr: true`）的表格维持为保留块 |
| 文本绘图（`text_diagram`） | `` ```mermaid `` 围栏代码块（支持流程图、时序图、状态图、类图、ER 图、甘特图） | 默认写入钉钉原生文本绘图渲染卡片；需纯文本展示代码时用 `` ```text ``；已有画布型流程图（`/lct`）维持为保留块 |
| 简单高亮块（`callout`） | Markdown Alert：`> [!NOTE]`、`> [!TIP]`、`> [!IMPORTANT]`、`> [!WARNING]`、`> [!CAUTION]` | 支持块内多段落、列表、行内格式与公式，按语义映射底色；普通 `> ...` 保持标准引用；嵌套图片/复杂表格等保留元素时整块降级为保留块 |
| 数学公式（行内 / 独立段） | 行内 `$...$`（首尾无空白）与独立公式段 `$$...$$`（单行或多行） | 自动跳过普通货币与孤立 `$`（如 `$100`、`\$`）；可在段落、简单表格单元格与简单高亮块中使用 |

- **块级修订工作流**：修改已有表格、文本绘图、高亮块或含公式段落时，先执行 `dtdoc doc read <url|nodeId> --with-ids` 获取目标 `blockId` 与最新 `revision`，再以完整 Markdown 执行整块 `dtdoc doc update --mode replace --block-id <id> --revision <rev>`（不提供单元格级或图内节点级子命令）。

## 标准错误码最短恢复路径

| 错误码（退出码） | 含义 | 最短恢复路径 |
|---|---|---|
| `AUTH_MISSING` (3) | 无本地网页会话且未设 `DINGTALK_COOKIE` | 停止操作，引导用户在本机终端执行 `dtdoc auth login` 后重试 |
| `AUTH_EXPIRED` (3) | 网页会话已过期或被重定向至登录页 | 停止写入，引导用户重新执行 `dtdoc auth login`（或刷新 `DINGTALK_COOKIE`）后继续 |
| `INVALID_NODE_REF` (2) | URL 或 `nodeId` 非法 | 要求用户提供 `https://alidocs.dingtalk.com/i/nodes/<nodeId>` 或合法 `nodeId`（4–128 位），不猜测链接 |
| `UNSUPPORTED_CONTENT_TYPE` (5) | 目标文档节点不是文字文档（`adoc`） | 立即停止，向用户报告 `details` 中检测到的实际内容类型，说明超出当前支持范围 |
| `TARGET_NOT_FOUND` (5) | `--block-id` 不存在或 `--match` 未命中可编辑块 | 重新 `dtdoc doc read --with-ids` 核对最新块清单；若 `details.skippedOpaqueCandidates` 有值，说明命中了保留块，需确认是否改用 `--block-id` |
| `AMBIGUOUS_MATCH` (5) | `--match` 命中多个文档块 | 禁止默认第一项；向用户展示 `details.candidates`（`blockId` 与 `textPreview`），改用更精确的 `--match` 或指定唯一 `--block-id` |
| `REVISION_CONFLICT` (4) | 修订版本冲突（写前校验或 WS 并发提交冲突） | 重新 `dtdoc doc read --with-ids` 获取最新 `revision` 并比对差异；未经用户确认禁止加 `--force` 强覆盖 |
| `OPAQUE_BLOCK_PROTECTED` (4) | 局部替换会移除保留块且未传 `--force` | 重新执行 `--dry-run`，向用户展示 `riskSummary.affectedOpaqueBlocks` 中的块标识、类型和摘要，获得明确授权后带 `--force --yes` 提交 |
| `UNSUPPORTED_OVERWRITE_RISK` (4) | `overwrite` 命中含保留块的文档且未传 `--force` | 展示 `details.affectedOpaqueBlocks`，优先改为 `--mode replace` / `--mode append`；仅在用户明确授权删除保留块后传 `--force --yes` |
| `CONFIRMATION_REQUIRED` (4) | 实际写入缺少 `--yes` | 先执行 `--dry-run` 向用户展示变更计划，获确认后再带 `--yes` 提交 |
| `WRITE_VERIFICATION_FAILED` (6) | WS 提交后纯 HTTP 回读校验未通过 | **禁止自动重试写入**（防止重复追加）；立即执行 `dtdoc doc read --with-ids` 核查线上真实状态并向用户报告差异 |
| `PROTOCOL_ERROR` (6) | 网络异常、WS 超时或协议响应异常 | 发生在读/预览阶段可重试一次；发生在写提交阶段必须先 `dtdoc doc read --with-ids` 确认是否已落地，禁止盲目重发写入 |
| `INVALID_ARGUMENT` (2) | 命令名或参数组合错误（空内容、互斥参数等） | 对照 Golden Route 修正参数后重试，不盲猜未声明 flag |

## 产品边界

- **仅支持**：通过已知 URL 或 `nodeId` 操作单篇**已有**文字文档（`adoc`）文档节点（含标准文本块及简单表格、文本绘图、简单高亮块、公式四类无损富文本块；兼容知识库与个人文档空间）。
- **不支持**：知识库空间枚举、目录树浏览/新建/复制/移动/删除文档节点、协作者权限与分享、评论/图片与附件上传、非 `adoc` 内容类型（电子表格 `axls`、多维表 `able`、脑图 `amind`、白板 `adraw`、演示文稿 `appt`），以及画布型流程图（`/lct`）、复杂合并/着色表格、分栏布局等保留块的写入编辑（读与局部替换时原样无损保留）。遇到越界请求直接说明能力边界并停止。
