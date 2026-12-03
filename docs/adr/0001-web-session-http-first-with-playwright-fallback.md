# 采用网页会话与纯 HTTP / 原生 WebSocket 协议（Playwright 仅负责登录与兜底）

由于企业未开放钉钉官方 CLI（`dws`）及开放平台应用授权，本项目放弃服务端 OpenAPI 路线，改用用户本机钉钉网页版登录产生的 **网页会话（Web Session）** 访问 `alidocs.dingtalk.com`。经抛弃型协议原型（`prototype/alidocs-protocol-spike` 分支）在真实账号与测试文档上的实测验证，确立如下分层传输方案：

- **文档读取（`read`）**：100% 纯 HTTP（`GET /i/nodes/<nodeId>` 解析 `dentryKey`/`docKey` → `POST /api/document/data` 获取 `accessToken`、`fileMetaInfo`、明文 JSONML `checkpoint.content` 与 `baseVersion`，必要时经 `GET /api/collab/v2/getDeltasWithVersion` 拉取未合并增量）。
- **文档更新（`update`）**：100% 纯 Node.js 原生 WebSocket（`wss://collab-ws.dingtalk.com/ws/editing/v3.2`，通过 `/create` 建频道后发送明文 JSON `/s/delta`，操作码 `t=1` 插入块、`t=6` 删除块、`t=7` 删文本、`t=9` 改属性，携带 `contextVersion` 做乐观锁；服务端自动将 delta 合并为新 checkpoint，无需客户端上传加密 OSS 快照）。
- **Playwright 职责**：仅用于 `dtdoc auth login` 一次性扫码采集网页会话，以及在未来钉钉调整协同协议导致纯协议短暂失效时的保留兜底通道。

## 备选方案

- **官方 OpenAPI / `dws` CLI**：受限于公司审批与企业应用授权，无法落地。
- **纯 HTTP + 强制 Playwright 承担全部正文写入**：原型验证前曾预期网页编辑强依赖前端协同引擎；实测表明协同 WebSocket 为清晰明文 JSONML 增量操作且服务端自动压缩 checkpoint，免去了日常写入时拉起浏览器的性能与稳定性开销。
- **全量 Playwright 浏览器自动化**：高频读写全部依赖浏览器 DOM，耗时长且易受前端样式改版影响。

## 影响

- 日常 `dtdoc doc read` 与 `dtdoc doc update` 均实现亚秒级、零浏览器执行，且天然按 `uuid` 块级操作无损保留 **保留块（Opaque Block）**。
- 命令行返回结构仍保留 `transport` 字段（`"http"` / `"ws"` / `"playwright"`），便于排障及未来必要时切换兜底通道。
- 协议实测证据与抓包探针脚本归档于独立抛弃分支 `prototype/alidocs-protocol-spike`。
