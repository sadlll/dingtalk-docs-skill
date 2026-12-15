---
name: dingtalk-docs-skill
description: 钉钉网页版文字文档（adoc）读写、文档标题重命名、安全更新与声明式内嵌白板、脑图、画布流程图和路线图。通过 dtdoc 纯 HTTP 读取或改名（doc rename），并执行 append/insert/replace/delete/overwrite/inline/table-style 原子更新及离线白板 SVG 预检。适用于已知文档节点。
metadata:
  cli_version: ">=0.1.0"
  requires:
    bins:
      - dtdoc
---

# 钉钉网页版文字文档 Skill（`dtdoc`）

## 最小执行契约

- 统一使用 `dtdoc`；stdout 始终为单行结构化 JSON（`ok: true/false`），按真实返回字段判定状态，不凭退出码宣称成功。
- 严格复用命令返回的真实 `nodeId`、`blockId` 与 `revision`，不猜测参数、块标识或修订版本；随时可运行 `dtdoc <cmd> --help` 获取完整参数结构。
- **凭据零暴露**：绝不读取、打印或索要 Cookie、`doc_atoken`、`XSRF-TOKEN`、`accessToken` 或 `DINGTALK_COOKIE` 原文；需认证时只引导用户在本机终端运行 `dtdoc auth login`。
- **工具边界与防魔改纪律**：遇到尚未支持的操作（改写合并关系或单元格样式、编辑分栏布局、上传非 PNG 图片或附件等）时，必须直接向用户说明能力边界或改用受支持的 Markdown / 声明式语法。**严禁复制、临时魔改 `dtdoc` 本机源码，或绕过 CLI 私自拼接未验证的私有 JSONML 协议载荷**。
- **写入与确认门禁**：同一文档串行维护；原请求已明确目标、动作与范围且 `affectsOpaqueBlocks: false`、无歧义时，预检后直接带 `--yes` 提交；命中保留块移除（`affectsOpaqueBlocks: true`）、高风险 `overwrite` 或范围不明时，先向用户展示影响摘要，获确认后再加 `--force --yes` 执行。

## Golden Route（唯一命令路由）

| 用户意图 | 唯一推荐入口 | 关键边界 |
|---|---|---|
| 查看 CLI 与参数帮助 | `dtdoc --help` / `dtdoc <group> <cmd> --help` | 返回结构化 JSON 帮助与完整 flag 列表 |
| 检查 / 采集 / 清除网页会话 | `dtdoc auth status` / `dtdoc auth login` / `dtdoc auth logout` | `status` 纯 HTTP 探活；`login [--timeout <ms>]` 拉起 Chrome 扫码保存 `0600` 会话 |
| 读取单篇 `adoc` 文档 | `dtdoc doc read <url\|nodeId> [--format markdown\|json] [--with-ids] [--omit-raw] [--summary]` | 写前必带 `--with-ids` 获取 `revision` 与 `blockId`；仅查结构统计用 `--summary`，省 Raw 用 `--format json --omit-raw` |
| 修改文档标题 | `dtdoc doc rename <url\|nodeId> --title <newTitle> [--expected-title <oldTitle>] [--dry-run] [--yes]` | 100% 纯 HTTP（`ADR-0006`），详见 `references/doc-rename.md` |
| 离线校验与预览白板 | `dtdoc whiteboard preview [--content <text> \| --content-file <path>] [--svg-out <path>]` | 零网络校验白板 JSON，返回 `stageWidth`、`stageHeight` 与 `recommendedHeight` 并可输出 SVG |
| 末尾追加内容 | `dtdoc doc update <url\|nodeId> --mode append <内容来源>` | 仅末尾新增；省略定位参数与 `--position` |
| 段尾追加或替换段内原文 | `dtdoc doc update <url\|nodeId> --mode inline --block-id <id> [--match <原文>] --content <纯文本>` | 省略 `--match` 时追加默认样式文字。替换须唯一命中且继承统一样式。 |
| 替换表格单元格内原文 | `dtdoc doc update <url\|nodeId> --mode inline --block-id <表格块ID> --row <行> --column <列> --match <原文> --content <纯文本>` | 可见行列从 1 开始，合并单元格用左上角。[定位示例与保真边界](references/visual-blocks.md#三表格单元格内替换) |
| 表格单元格底色着色或清色 | `dtdoc doc update <url\|nodeId> --mode table-style --block-id <表格块ID> <内容来源>` | 先用 `doc read --format json --omit-raw` 获取 `table` 坐标与当前色值；传入 `{"rules":[...]}` JSON，复杂表格无需 `--force` |
| 定点插入内容 | `dtdoc doc update <url\|nodeId> --mode insert (--block-id <id> \| --match <text>) --position <before\|after> <内容来源>` | `--position` 必填；用 `--block-id` 锚定保留块无需 `--force` |
| 替换单块或连续区间 | `dtdoc doc update <url\|nodeId> --mode replace (--block-id <id> \| --match <text> \| --start-block-id <start> --end-block-id <end>) <内容来源>` | 三种定位选一；整块修改富文本或原生视觉块时使用 |
| 删除块或清理空段落 | `dtdoc doc update <url\|nodeId> --mode delete (--block-id <id1,id2,...> \| --start-block-id <start> --end-block-id <end> \| --match <text>)` | 至少保留一个顶层块；拒绝内容参数并跳过 stdin |
| 整篇覆写（高风险） | `dtdoc doc update <url\|nodeId> --mode overwrite <内容来源>` | 仅用于明确全文重写；含保留块须先确认并 `--force --yes` |

`<内容来源>` 为 `--content <text>`、`--content-file <path>` 或标准输入（stdin）三选一。块级写入使用 Markdown，段内更新使用非空单行纯文本，表格着色（`table-style`）使用声明式 JSON 规则（`{"rules":[...]}`）。全部更新模式支持 `--revision <rev>`、`--dry-run` 和 `--yes`。

## 安全写入流程（正文 `doc update`）

1. **会话确认（按需）**：首次操作或遇认证失败时运行 `dtdoc auth status` 核验 `data.authenticated === true`。
2. **先读定锚**：运行 `dtdoc doc read <url|nodeId> --with-ids` 记录权威 `data.revision` 与目标 `blockId`（仅查全局结构可用 `--summary`）。
3. **最小变更选路**。在指定段落内补文字，或更正段落或表格单元格内的唯一原文时用 `inline`。合表或连续重构用区间 `replace`，清理空段用一次批量 `delete`，禁止整篇 `overwrite` 清空重来。
4. **`--dry-run` 预检与提交**：先带 `--revision <rev> --dry-run` 核对 `targetBlocks`、`addedBlocks`、`removedBlocks` 与 `riskSummary`：
   - `inline` 核对 `data.inlineChange` 的块 ID、单元格行列（如适用）及前后文字，以 `data.baseRevision` 作为 `--revision` 提交。若返回定位、样式或锚点阻断，报告原因。修订冲突时重新读取并预检。
   - 无歧义且 `affectsOpaqueBlocks: false` → 直接带 `--yes` 提交；
   - 命中保留块移除（`affectsOpaqueBlocks: true`）或范围存疑 → 展示影响摘要，获用户确认后再拉取最新 `revision` 并带 `--force --yes` 提交。
5. **核对写后回执**。段内更新与表格着色（`table-style`）按 `data.verificationStatus` 报告「已核验」或「已提交，待核验」（无变化时短路返回 `noOp: true`）。待核验或提交结果不明确时，只读回查压缩版本，并将 `data.contentFingerprint` 与预期指纹比对，不要盲目重复提交。核验失败时回读检查差异。详见 [回读核验](references/error-recovery.md#段内更新的回读核验)。块级更新核对 `ok: true`、`data.applied: true`、`data.verified: true`、`data.newRevision > data.baseRevision` 与 `data.verification.snapshotCompacted`，按需补跑 `dtdoc doc read`。

## 按需参考（分支上下文指针）

- **写入或修改表格、Mermaid、高亮块、公式、本地 PNG（`/tp`）、内嵌白板（`/bb`）、内嵌脑图（`/nt`）、原生画布流程图（`/lct`）或内嵌路线图（`/lxt`）**。先读 [references/visual-blocks.md](references/visual-blocks.md)。
- **修改文档标题（`dtdoc doc rename`，`ADR-0006`）**：先读 [references/doc-rename.md](references/doc-rename.md)。
- **遇到非零退出码或协议错误（13 个标准错误码恢复路径）**：先读 [references/error-recovery.md](references/error-recovery.md)。

## 产品边界

- **支持**：单篇已有文字文档（`adoc`）的正文读取、纯 HTTP 标题重命名（`doc rename`）、段落和表格单元格的段内更新、块级正文更新（标准 Markdown、四类无损富文本块、本地 PNG `/tp`、声明式白板 `/bb`、脑图 `/nt`、原生画布流程图 `/lct` 和路线图 `/lxt`）。兼容知识库与个人文档空间。
- **不支持**：单条命令同时改标题与正文、自动同步正文 `# H1` 标题、空间/目录树枚举与新建/移动/删除文档节点、权限分享、评论、非 PNG 图片或附件上传、远程图片 URL 抓取、非 `adoc` 内容类型（`axls`/`able`/`amind`/`adraw`/`appt`）。
