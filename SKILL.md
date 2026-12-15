---
name: dingtalk-docs-skill
description: 钉钉网页版文字文档（adoc）读写、文档标题重命名、安全更新与声明式内嵌白板、脑图、画布流程图和路线图。通过 dtdoc 纯 HTTP 读取或改名（doc rename），并执行 append/insert/replace/delete/overwrite/inline/table-style/table-merge 原子更新及离线白板 SVG 预检。适用于已知文档节点。
metadata:
  cli_version: ">=0.1.0"
  requires:
    bins:
      - dtdoc
---

# 钉钉网页版文字文档 Skill（`dtdoc`）

## 最小执行契约

- 统一使用 `dtdoc`；stdout 始终为单行 JSON（`ok: true/false`），按真实返回字段判定状态，不凭退出码宣称成功。
- 严格复用命令返回的真实 `nodeId`、`blockId` 与 `revision`，不猜测参数或版本；可用 `dtdoc <cmd> --help` 查看完整参数。
- **凭据零暴露**：绝不读取、打印或索要 Cookie、`doc_atoken`、`XSRF-TOKEN`、`accessToken` 或 `DINGTALK_COOKIE`；需认证时只引导用户在本机终端执行 `dtdoc auth login`。
- **工具边界与防魔改纪律**：凡遇任何未支持能力边界（无论表格边框/列宽/增删行列/整表主题、编辑分栏、非 PNG/附件还是其他文档块边界），**必须立即暂停并向用户说明能力边界与可选方案，严禁未经用户明确授权私自改写文档或表格结构作降级替代**。**严禁复制、临时魔改 `dtdoc` 本机源码，或绕过 CLI 私自拼接未验证的私有 JSONML 协议载荷**。
- **写入与确认门禁**：同一文档串行维护；意图明确、无歧义且 `affectsOpaqueBlocks: false` 时，预检后直接 `--yes` 提交；命中保留块移除（`affectsOpaqueBlocks: true`）、高风险 `overwrite` 或范围不明时，先展示影响摘要待确认再加 `--force --yes`。

## Golden Route（唯一命令路由）

| 用户意图 | 唯一推荐入口 | 关键边界 |
|---|---|---|
| 查看帮助 | `dtdoc --help` / `dtdoc <group> <cmd> --help` | 输出结构化 JSON 帮助与 flag 列表 |
| 会话管理 | `dtdoc auth status` / `dtdoc auth login` / `dtdoc auth logout` | `status` 纯 HTTP；`login [--timeout <ms>]` Chrome 扫码落盘 `0600` |
| 读取文档 | `dtdoc doc read <url\|nodeId> [--format markdown\|json] [--with-ids] [--omit-raw] [--summary]` | 写前带 `--with-ids`；定位表格坐标与色值用 `--format json --omit-raw` |
| 改文档标题 | `dtdoc doc rename <url\|nodeId> --title <newTitle> [--expected-title <oldTitle>] [--dry-run] [--yes]` | 纯 HTTP（`ADR-0006`），详见 `references/doc-rename.md` |
| 预检白板 | `dtdoc whiteboard preview [--content <text> \| --content-file <path>] [--svg-out <path>]` | 零网络校验白板 JSON，返回 `recommendedHeight` 与可选 SVG |
| 末尾追加 | `dtdoc doc update <url\|nodeId> --mode append <内容来源>` | 仅末尾新增；省略定位与 `--position` |
| 段内增改 | `dtdoc doc update <url\|nodeId> --mode inline --block-id <id> [--match <原文>] --content <纯文本>` | 省略 `--match` 段尾追加；替换须唯一命中且同样式 |
| 改表格单元格 | `dtdoc doc update <url\|nodeId> --mode inline --block-id <表格块ID> --row <行> --column <列> --match <原文> --content <纯文本>` | 1-based 可见坐标，合并格用左上角。[详见](references/visual-blocks.md#三表格单元格内替换) |
| 表格着色 / 置灰 / 清色 | `dtdoc doc update <url\|nodeId> --mode table-style --block-id <表格块ID> <内容来源>` | 先 `doc read --format json --omit-raw` 定位；传 `{"rules":[...]}` 改 `background`/`textColor`，复杂表无需 `--force`。[详见](references/visual-blocks.md#四表格着色--mode-table-style) |
| 表格合并 / 拆分 | `dtdoc doc update <url\|nodeId> --mode table-merge --block-id <表格块ID> <内容来源>` | 先 `doc read --format json --omit-raw` 定位；传 `{"rules":[...]}` 按 1-based 坐标 `merge`/`split`，非空默认 `fail`（可选 `concat`/`keep-top-left`）。[详见](references/visual-blocks.md#五表格合并--mode-table-merge) |
| 定点插入 | `dtdoc doc update <url\|nodeId> --mode insert (--block-id <id> \| --match <text>) --position <before\|after> <内容来源>` | `--position` 必填；`--block-id` 锚定保留块无需 `--force` |
| 替换单块/区间 | `dtdoc doc update <url\|nodeId> --mode replace (--block-id <id> \| --match <text> \| --start-block-id <start> --end-block-id <end>) <内容来源>` | 定位三选一；整块修改富文本或视觉块 |
| 删除块/清空段 | `dtdoc doc update <url\|nodeId> --mode delete (--block-id <id1,id2,...> \| --start-block-id <start> --end-block-id <end> \| --match <text>)` | 至少留一块；拒绝内容参数并跳过 stdin |
| 整篇覆写 | `dtdoc doc update <url\|nodeId> --mode overwrite <内容来源>` | 高风险，仅明确全文重写；含保留块须先确认并 `--force --yes` |

`<内容来源>` 为 `--content <text>`、`--content-file <path>` 或 `stdin` 三选一（块级用 Markdown、`inline` 用单行纯文本、`table-style`/`table-merge` 用 `{"rules":[...]}` JSON）。所有更新模式均支持 `--revision <rev>`、`--dry-run`、`--yes`。

## 安全写入流程（正文 `doc update`）

1. **会话确认（按需）**：首次操作或认证失败时运行 `dtdoc auth status` 核验 `data.authenticated === true`。
2. **先读定锚**：运行 `dtdoc doc read <url|nodeId> --with-ids` 获取 `revision` 与 `blockId`（表格着色/合并用 `--format json --omit-raw` 读取 `table` 坐标、跨度与色值；全局概览用 `--summary`）。
3. **最小变更选路**：段内/单格改字用 `inline`；着色/置灰/清色用 `table-style`；合并/拆分单元格用 `table-merge`；连续重构用区间 `replace`，清多余空段用批量 `delete`，禁用 `overwrite` 重写。
4. **`--dry-run` 预检与提交**：先带 `--revision <rev> --dry-run` 核对变更与 `riskSummary`：
   - `inline` 核对 `data.inlineChange`，`table-style` 核对 `data.tableStyleChange`，`table-merge` 核对 `data.tableMergeChange`（跨度、`contentPolicy`、被丢弃预览、告警与 `noOp`），以 `data.baseRevision` 作 `--revision` 提交（复杂表着色、无损合并/拆分或纯文本 `keep-top-left` 无需 `--force`；仅 `keep-top-left` 丢弃含保留元素单元格时置 `affectsOpaqueBlocks: true` 需 `--force --yes`）。
   - 无歧义且 `affectsOpaqueBlocks: false` 直接 `--yes`；命中保留块移除（`affectsOpaqueBlocks: true`）或范围存疑，展示摘要获确认后再重读并 `--force --yes`。
5. **核对写后回执**：`inline`、`table-style` 与 `table-merge` 按 `data.verificationStatus` 报告「已核验（`verified`）」或「已提交，待核验（`pending`）」（无变更短路 `noOp: true`）。`pending` 或提交状态不明时，**只读回查压缩快照并比对 `contentFingerprint`，切勿重复写入**；`WRITE_VERIFICATION_FAILED` 时回读查差异，见 [回读核验](references/error-recovery.md#段内更新的回读核验)。块级更新核对 `applied`/`verified`/`newRevision`/`snapshotCompacted`。

## 按需参考（分支上下文指针）

- **表格（含 `table-style`/`table-merge`）、Mermaid、高亮块、公式、本地 PNG `/tp`、白板 `/bb`、脑图 `/nt`、画布流程图 `/lct`、路线图 `/lxt`**：先读 [references/visual-blocks.md](references/visual-blocks.md)。
- **修改文档标题（`doc rename`，`ADR-0006`）**：先读 [references/doc-rename.md](references/doc-rename.md)。
- **非零退出码与 13 个标准错误码恢复**：先读 [references/error-recovery.md](references/error-recovery.md)。

## 产品边界

- **支持**：单篇已有文字文档（`adoc`）读取（含表格元数据）、纯 HTTP 改名（`doc rename`）、段内更新（`inline`）、原地表格着色/清色（`table-style`）、原地表格合并/拆分（`table-merge`）、块级正文更新（Markdown、四类无损富文本块、`/tp`、`/bb`、`/nt`、`/lct`、`/lxt`），兼容知识库与个人空间。
- **不支持**：同命令改标题与正文、自动同步 `# H1`、表格边框/列宽/增删行列/整表主题、编辑分栏、目录枚举或新建/移动/删节点、权限分享、评论、非 PNG/附件、远程图抓取及非 `adoc` 文档（`axls`/`able`/`amind`/`adraw`/`appt`）。
