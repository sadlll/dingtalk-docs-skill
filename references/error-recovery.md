# 标准错误码与最短恢复路径

| 错误码（退出码） | 含义 | 最短恢复路径 |
|---|---|---|
| `AUTH_MISSING` (3) | 无本地网页会话且未设 `DINGTALK_COOKIE` | 停止操作，提示用户在本机终端执行 `dtdoc auth login` 后重试 |
| `AUTH_EXPIRED` (3) | 网页会话已过期或被重定向至登录页 | 停止写入，提示用户重新执行 `dtdoc auth login`（或刷新 `DINGTALK_COOKIE`）后继续 |
| `INVALID_NODE_REF` (2) | URL 或 `nodeId` 非法 | 要求用户提供 `https://alidocs.dingtalk.com/i/nodes/<nodeId>` 或合法 `nodeId`（4–128 位），不猜测链接 |
| `UNSUPPORTED_CONTENT_TYPE` (5) | 目标节点不是文字文档（`adoc`） | 立即停止，报告 `details` 中检测到的实际内容类型，说明超出当前支持范围 |
| `TARGET_NOT_FOUND` (5) | 目标文档或块不存在，或 `--match` 未命中可编辑块 | 重新 `dtdoc doc read <url\|nodeId> --with-ids` 核对块清单；若 `details.skippedOpaqueCandidates` 有值，确认是否改用 `--block-id` |
| `AMBIGUOUS_MATCH` (5) | `--match` 命中多个文档块，或在目标段落或单元格内匹配多处 | 参考返回的候选块或前后文，使用更精确的 `--match`。块级模式可指定唯一 `--block-id` |
| `REVISION_CONFLICT` (4) | 正文 `revision` 冲突或 `--expected-title` 不匹配 | 正文场景重新 `doc read --with-ids` 获取最新 `revision`；改名场景核对 `details.expectedTitle` / `details.currentTitle` 后再向用户确认，禁止静默强覆盖 |
| `OPAQUE_BLOCK_PROTECTED` (4) | `replace` / `delete` 会移除保留块，或 `table-merge` 的 `keep-top-left` 将丢弃含保留元素的单元格且未传 `--force` | 核对 `riskSummary.affectedOpaqueBlocks`（`table-merge` 可改用 `concat` 无损保留），向用户展示受影响保留元素并获确认后补 `--force --yes` |
| `UNSUPPORTED_OVERWRITE_RISK` (4) | `overwrite` 命中含保留块的文档且未传 `--force` | 优先改为局部更新模式；确需整篇覆写并获确认后传 `--force --yes` |
| `CONFIRMATION_REQUIRED` (4) | 写前检查通过但缺少 `--yes`（`doc rename` 同名幂等除外） | 展示操作类型、目标与影响摘要（必要时先 `--dry-run`），获确认后补 `--yes` 提交 |
| `WRITE_VERIFICATION_FAILED` (6) | 写后纯 HTTP 回读校验未通过 | **禁止自动重试写入**（防重复追加）；立即执行 `dtdoc doc read <url\|nodeId> --with-ids` 核查线上真实状态并报告差异 |
| `PROTOCOL_ERROR` (6) | 网络异常、WS 超时或协议响应异常 | 读/预览阶段可重试一次；写提交阶段必须先 `doc read --with-ids` 确认是否已落地再决定下一步 |
| `INVALID_ARGUMENT` (2) | 命令、参数组合、白板/标题或表格合并/着色规则非法（含部分横穿合并格 `conflictCells`、非空合并默认 `fail` 阻断 `nonEmptyCells`、非左上角 `split` 坐标） | 执行 `dtdoc <group> <command> --help` 或依据 `details` 中的冲突/非空单元格坐标与提示修正规则后重试（`-` 开头标题改用 `--title=<值>`） |

## 段内更新的回读核验

本节同时适用于**段内更新（`--mode inline`）**、**表格着色（`--mode table-style`）**与**表格合并（`--mode table-merge`）**的三态压缩快照回读核验。

用 `dtdoc doc read <url|nodeId> --format json`（核对表格元数据可附带 `--omit-raw`）回读同一文档。仅当 `data.appliedDeltaCount === 0` 且 `data.baseVersion === data.revision` 时，以该压缩快照核验。比较回读的 `data.contentFingerprint` 和预期的 `inlineChange.expectedContentFingerprint`、`tableStyleChange.expectedContentFingerprint` 或 `tableMergeChange.expectedContentFingerprint`。指纹覆盖完整正文 JSONML 和所有非主文档部件。

- `data.verificationStatus: "verified"` 表示 CLI 已根据压缩快照核对预期改动（含单元格底色/文字色或合并跨度与内容）和保真范围，可报告「已核验」。
- `data.verificationStatus: "pending"` 表示服务端已确认接收，可报告「已提交，待核验」。等压缩快照的 `baseVersion >= data.ackVersion` 后，比对提交回执的 `expectedContentFingerprint`。相同可报告「已核验」；有差异则报告当前压缩快照核验失败。**切勿在 `pending` 态重复执行写入**。
- `details.submissionStatus: "unknown"` 表示增量已发出但接收结果不明确。仅当压缩快照的 `baseVersion > details.baseRevision` 且指纹与 `details.inlineChange.expectedContentFingerprint`、`details.tableStyleChange.expectedContentFingerprint` 或 `details.tableMergeChange.expectedContentFingerprint` 相同，可报告压缩快照中已看到预期改动且保真范围一致。证据不足时，报告提交结果仍不明确。
- `WRITE_VERIFICATION_FAILED`（退出码 `6`）表示压缩快照已返回但内容/色值/合并跨度/指纹与预期不符，须只读回查差异而非自动重试写入。`inline` 可通过 `data.blocks[].raw` 与 `inlineChange.expectedRaw` 比对，`table-style` 可直接核对 `data.blocks[].table.cells` 中的 `background` 与 `textColor` / `textColors`，`table-merge` 可直接核对 `data.blocks[].table.cells` 中的 `rowSpan`、`colSpan` 与 `textPreview`。修订冲突时回到读、预检、提交的顺序。
