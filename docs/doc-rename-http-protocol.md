# 钉钉文字文档（`adoc`）纯 HTTP 重命名协议实测与脱敏契约

本文档沉淀自 **Ticket #32** 在真实钉钉服务端（**知识库**与**个人文档空间**双空间沙盒 `adoc` 节点）上的 100% 纯 HTTP 协议探针实测结果，作为后续 `dtdoc doc rename` 实现（[ADR-0006](./adr/0006-document-node-rename-command-and-metadata-boundary.md)）与本地仿真服务端的权威协议基准。

> **Go / No-Go 结论：GO**
>
> 知识库与个人文档空间两类空间的文字文档（`adoc`）均使用**完全一致的纯 HTTP 接口**完成文档标题修改；写后通过现有 `POST /api/document/data` 纯 HTTP 链路即可立即回读新标题，网页端硬刷新后页面标签标题、编辑器顶部标题栏与左侧目录树同步更新，**无需引入 Playwright 浏览器自动化**。

---

## 1. 核心纯 HTTP 接口规范

### 1.1 请求端点与方法

- **HTTP Method**：`PUT`
- **URL Path**：`/core/api/document/rename`（完整地址：`https://alidocs.dingtalk.com/core/api/document/rename`）
- **前置标识获取**（直接复用既有纯 HTTP 读取链路）：
  1. `GET /i/nodes/<nodeId>`：提取 `dentryKey`（及可选 `docKey`）。
  2. `POST /api/document/data`：获取 `data.fileMetaInfo.fileKey`（即权威 `dentryKey`）、`data.fileMetaInfo.docKey`、`data.fileMetaInfo.name`（当前 **文档标题**）与 `abilities`。

> 注：钉钉门户目录树右键改名另存在 `POST /box/api/v2/dentry/rename`，而编辑器标题区调用 `PUT /core/api/document/rename`。后者仅依赖 `a-dentry-key`（无需额外拉取 `spaceId` / `dentryId`），与既有 `readDocumentNode` 链路天然无缝衔接。

### 1.2 请求头规范

| 请求头 | 实测必需性 | 值 / 来源说明 | 缺失或无效时的服务端实测表现 |
|---|---|---|---|
| `cookie` | **服务端强校验** | 包含有效 `doc_atoken` 的网页会话 Cookie | HTTP `401` + `errorCode: "307"` (`P_TOKEN_invalidToken`) |
| `a-dentry-key` | **服务端强校验** | 目标节点 `dentryKey`（`fileMetaInfo.fileKey`） | HTTP `400` + `errorCode: "300"` (`P_ParamsError`) |
| `content-type` | **必需** | `application/json` | 非 JSON 请求体无法解析 |
| `x-xsrf-token` | 建议携带（浏览器对等） | 会话 `XSRF-TOKEN` Cookie 值 | 实测省略或错值时服务端当前仍返回 `200`，建议随 `DingTalkHttpClient` 统一注入 |
| `origin` | 建议携带（浏览器对等） | `https://alidocs.dingtalk.com` | 实测省略时服务端当前仍返回 `200` |
| `referer` | 建议携带（浏览器对等） | `https://alidocs.dingtalk.com/i/nodes/<nodeId>` | 实测省略时服务端当前仍返回 `200` |
| `accept` | 建议携带 | `application/json, text/plain, */*` | — |
| `a-doc-key` | 可选（浏览器附带） | `fileMetaInfo.docKey` | 实测不携带亦可正常改名 |
| `source_doc_app` | 可选（浏览器附带） | `"doc"` | 实测不携带亦可正常改名 |

> 实测确认：**无需携带协同短期令牌 `a-token`（`accessToken`）**，仅凭网页会话 Cookie + `a-dentry-key` 即可完成改名。

### 1.3 请求体与脱敏请求示例

请求体 JSON 仅包含单字段 `name`：

```http
PUT /core/api/document/rename HTTP/1.1
Host: alidocs.dingtalk.com
Cookie: <REDACTED>
X-Xsrf-Token: <REDACTED>
A-Dentry-Key: dentry_example
A-Doc-Key: doc_example
Content-Type: application/json
Accept: application/json, text/plain, */*
Origin: https://alidocs.dingtalk.com
Referer: https://alidocs.dingtalk.com/i/nodes/node_kb_example
Source_doc_app: doc

{"name":"新文档标题（示例）"}
```

---

## 2. 双空间实测对比（知识库 vs 个人文档空间）

在真实网页会话下，对知识库节点（`node_kb_example`）与个人文档空间节点（`node_personal_example`）分别执行纯 HTTP 读取、改名、写后回读及 Playwright 只读硬刷新核验，对比如下：

| 对比维度 | 知识库（`team_space`） | 个人文档空间（`person_space`） |
|---|---|---|
| `fileMetaInfo.spaceType` | `"orgBizMeta"` | `"orgBizMeta"` |
| `fileMetaInfo.belongPersonalOrg` | `false` | `false` |
| `fileMetaInfo.extMeta.docMeta.bizType` | `"PORTAL"` | `"PORTAL"` |
| `portalNodeInfo.workSpaceType` | `1`（团队知识库） | `0`（个人文档空间） |
| `portalNodeInfo.documentUrl` 场景参数 | `?utm_scene=team_space` | `?utm_scene=person_space` |
| 核心标识符 | `fileKey` (`dentryKey`)、`docKey`、`dentryUuid` (`nodeId`)、`dentryId`、`spaceId`、`parentKey` | 同左（结构完全一致） |
| 重命名接口路径与方法 | `PUT /core/api/document/rename` | `PUT /core/api/document/rename` |
| 请求头与请求体 Schema | `a-dentry-key` + `{"name": "..."}` | 完全一致，无字段差异 |
| 写后 `POST /api/document/data` 回读 | `fileMetaInfo.name` 立即匹配新标题 | `fileMetaInfo.name` 立即匹配新标题 |
| 网页端硬刷新（`page.reload`）同步 | 页面标签、编辑器标题框、目录树均同步更新 | 页面标签、编辑器标题框、目录树均同步更新 |
| 长度与空串业务错误码 | 空串报 `003`；255 通过、256 报 `1311` | 完全一致（空串报 `003`；255 通过、256 报 `1311`） |

---

## 3. 响应 Schema 与错误码映射

### 3.1 成功响应（HTTP `200`）

```json
{
  "isSuccess": true,
  "status": 200
}
```

### 3.2 HTTP 认证与参数错误

1. **会话缺失或 `doc_atoken` 失效（HTTP `401`）**：

```json
{
  "isSuccess": false,
  "status": 401,
  "errorCode": "307",
  "errorMsg": "P_TOKEN_invalidToken"
}
```

> 若网关层返回 HTTP `302` 重定向至登录页或 HTTP `403`，同样由 `DingTalkHttpClient.assertAuthenticatedResponse()` 统一映射为 `AUTH_EXPIRED`。

2. **缺少或无效 `a-dentry-key`（HTTP `400`）**：

```json
{
  "isSuccess": false,
  "status": 400,
  "errorCode": "300",
  "errorMsg": "P_ParamsError"
}
```

### 3.3 HTTP `200` 业务校验失败响应（`isSuccess: false`）

1. **空标题或纯空白标题（`""` / `"   "`）**：

```json
{
  "isSuccess": false,
  "status": 200,
  "errorCode": "003",
  "errorMsg": "S_ONEPARTY_RemoteServiceError"
}
```

2. **标题长度超出上限（`>= 256`）**：

```json
{
  "isSuccess": false,
  "status": 200,
  "errorCode": "1311",
  "errorMsg": "B_DOC_NAME_outOfSizeLimit"
}
```

### 3.4 权限模型与只读状态指示

本次沙盒仅提供可编辑权限文档，未直接对只读节点发写请求；结合 `POST /api/document/data` 返回结构与官方编辑器前端权限模块实测源码，节点可编辑性由以下元数据指示：

- `fileMetaInfo.abilities`（如可编辑文档为 `{"file": 3, "share": 0, "manage": 3}`）：
  - `abilities.file` 枚举：`0` = `none`、`1` = `viewable`、`2` = `viewableAndDownloadable`、`3` = `editable`、`4` = `manageable`。
  - 前端编辑能力判定要求 `abilities.file >= 3`。
- `fileMetaInfo.actionControls`：逐项给出 `{ key, allow, hidden, disable }` 动作开关。
- `/box/api/v1/page/init/node` 返回的 `visitorRelatedInfo.dentryActions`：可编辑/管理角色包含 `"EDIT"` 与 `"RENAME_DENTRY"`。

---

## 4. 服务端实测标题规则与副作用

### 4.1 长度上限（255 字符）

- **实测精确上限**：**`255` 个 UTF-16 码元（JS `string.length`）**。
- **实测证据**：
  - 纯 ASCII 字符串：长度 `255` 返回 `isSuccess: true`；长度 `256` 立即被拒绝，返回 HTTP `200` + `errorCode: "1311"`（`B_DOC_NAME_outOfSizeLimit`）。
  - 纯中文字符串：长度 `255` 返回 `isSuccess: true`；长度 `256` 同样被拒绝并返回 `1311`。
  - 结论：服务端按字符数 / UTF-16 长度校验，而非 UTF-8 字节数。

### 4.2 首尾空白行为

- **服务端不自动裁剪首尾空白**：实测发送 `"  示例标题  "`（或单侧前导/尾随空格）时服务端返回 `isSuccess: true`，回读 `fileMetaInfo.name` 原样保留首尾空格；仅当全串均为空白（如 `"   "`）时服务端拒绝并返回 `003`。
- **CLI 规范化要求**：遵循 [ADR-0006](./adr/0006-document-node-rename-command-and-metadata-boundary.md)，CLI 在发网前先执行 `trim()`，若为空则 Fail-Fast 报 `INVALID_ARGUMENT`。

### 4.3 换行、控制字符与特殊标点

- **服务端实测行为**：`PUT /core/api/document/rename` 接口自身对 `\n`、`\r`、`\t`、`\u0000`、`\u0007` 以及常见路径/系统特殊字符（`/`、`\`、`:`、`*`、`?`、`"`、`<`、`>`、`|`）**均未拦截**，直接返回 `isSuccess: true` 并原样落盘（尽管门户目录树重命名弹窗的前端 i18n 提示语声明禁止 `\ / ? : * " > < |`）。
- **CLI 防护要求**：为防止控制字符破坏目录树渲染、终端输出与 JSON/Markdown 上下文，CLI 须在本地 Fail-Fast 拒绝换行符（`\r`、`\n`）及 ASCII 控制字符（`0x00–0x1F`、`0x7F`）。

### 4.4 同名改写与同目录重名

- **同名改写（No-op）**：对文档传入当前已有标题时，服务端返回 `{"isSuccess":true,"status":200}`，不报错。CLI 层应在预读比对一致时直接零写请求幂等返回（`applied: false`、`unchanged: true`）。
- **同目录重名**：实测将知识库文档重命名为与同父目录下既有兄弟文档完全相同的标题，服务端返回 `{"isSuccess":true,"status":200}`，回读 `fileMetaInfo.name` 与兄弟文档标题完全一致——**允许同目录重名，不会报错拒绝，也不会静默追加 `(1)` 序号**（钉钉节点通过 `dentryUuid` / `dentryKey` 唯一标识）。

### 4.5 对正文修订版本（`Revision`）与 `gmtModified` 的影响

- **对 `baseVersion` / `revision` 无影响**：实测重命名后立即及延迟 2 秒通过 `POST /api/document/data` 与 `getDeltasWithVersion` 回读，`baseVersion` 保持不变，也不会生成新的协同增量（`deltas` 为空，`revision` 不递增）。
- **对 `fileMetaInfo.gmtModified` 无影响**：实测重命名前后 `fileMetaInfo.gmtModified` 保持原内容修改时间戳不变（仅目录节点元数据接口 `/box/api/v1/page/init/node` 的 `dentryInfo.updatedTime` 会刷新）。
- **架构验证结论**：该实测结果直接验证了 [ADR-0006](./adr/0006-document-node-rename-command-and-metadata-boundary.md) 中“重命名不复用正文 `--revision`，而采用 `--expected-title` 标题级 CAS 乐观锁”的设计必要性。

---

## 5. 下游实现与仿真服务端准入清单

1. **CLI 纯 HTTP 写接口**：复用 `DingTalkHttpClient` 发起 `PUT /core/api/document/rename`（携带 `a-dentry-key`、`x-xsrf-token`、`origin`、`referer`、`content-type: application/json`，可选携带 `a-doc-key` 与 `source_doc_app: "doc"`）。
2. **错误映射**：
   - HTTP `302` / `401` / `403`（含 `errorCode: "307"`）→ `AUTH_EXPIRED`；
   - HTTP `400` / 业务失败 `isSuccess: false`（含 `errorCode: "003"`、`"1311"`）→ 命名校验错误映射为 `INVALID_ARGUMENT`，参数或协议异常映射为 `PROTOCOL_ERROR`。
3. **写后核验**：直接复读 `POST /api/document/data` 校验 `fileMetaInfo.name === normalizedTitle`（不涉及正文快照压缩延迟，无需等待 `appliedDeltaCount === 0`）。
4. **本地 `FakeAlidocsServer` 仿真**：实现 `PUT /core/api/document/rename`，校验会话 Cookie（缺失返回 `401 / 307`）与 `a-dentry-key`（缺失或不存在返回 `400 / 300`），校验空串/纯空白（`200 / isSuccess:false / 003`）与长度 `> 255`（`200 / isSuccess:false / 1311`），更新标题但不递增正文 `baseVersion` 或追加 `deltas`。
