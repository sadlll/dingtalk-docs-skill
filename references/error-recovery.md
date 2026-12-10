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
| `OPAQUE_BLOCK_PROTECTED` (4) | `replace` / `delete` 会移除保留块且未传 `--force` | 核对 `riskSummary.affectedOpaqueBlocks`，向用户展示受影响保留块并获确认后补 `--force --yes` |
| `UNSUPPORTED_OVERWRITE_RISK` (4) | `overwrite` 命中含保留块的文档且未传 `--force` | 优先改为局部更新模式；确需整篇覆写并获确认后传 `--force --yes` |
| `CONFIRMATION_REQUIRED` (4) | 写前检查通过但缺少 `--yes`（`doc rename` 同名幂等除外） | 展示操作类型、目标与影响摘要（必要时先 `--dry-run`），获确认后补 `--yes` 提交 |
| `WRITE_VERIFICATION_FAILED` (6) | 写后纯 HTTP 回读校验未通过 | **禁止自动重试写入**（防重复追加）；立即执行 `dtdoc doc read <url\|nodeId> --with-ids` 核查线上真实状态并报告差异 |
| `PROTOCOL_ERROR` (6) | 网络异常、WS 超时或协议响应异常 | 读/预览阶段可重试一次；写提交阶段必须先 `doc read --with-ids` 确认是否已落地再决定下一步 |
| `INVALID_ARGUMENT` (2) | 命令、参数组合或白板/标题输入非法 | 执行 `dtdoc <group> <command> --help` 核对正确参数后修正重试（`-` 开头标题改用 `--title=<值>`） |

## 行内更新的回读核验

- `data.verificationStatus: "verified"` 表示压缩快照已核对目标和既有结构，可报告「已核验」。
- `data.verificationStatus: "pending"` 表示服务端已确认接收，可报告「已提交，待核验」。用 `dtdoc doc read <url|nodeId> --format json` 回读，等 `data.appliedDeltaCount === 0` 且 `data.baseVersion >= ackVersion` 后，用原块 ID 找到 `data.blocks[].raw`，与回执的 `data.inlineChange.expectedRaw` 核对。单元格替换时核对整张表，包括合并范围、底色及其他单元格。需要确认非目标块时，核对写入前后的 JSON 回读。若压缩快照有差异，报告核验失败及差异。
- `details.submissionStatus: "unknown"` 表示增量已发出但接收结果不明确。先以同样的只读命令回读。核对压缩快照的 `baseVersion > details.baseRevision` 且目标结构等于 `details.inlineChange.expectedRaw` 时，可报告压缩快照中已看到预期改动。若证据不足，报告提交结果仍不明确。
- 待核验、核验失败及提交结果不明确时，回读不得再次执行 `doc update --yes`。旧修订版本冲突时，回到读、预检、提交的顺序。
