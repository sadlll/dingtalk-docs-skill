# 钉钉文字文档（`adoc`）纯 HTTP 文档重命名协议参考

本文档记录 `dtdoc doc rename`（Spec `#31` / Spike `#32`）经真实钉钉服务端在**知识库**与**个人文档空间**两类沙盒 `adoc` 节点上完成 **100% 纯 HTTP 写入、纯 HTTP 回读核验与网页端硬刷新同步展示**验证后的权威脱敏协议契约，作为生产实现与本地仿真服务端（`FakeAlidocsServer`）的 Go 准入基准。

> **Go/No-Go 结论：GO**  
> 两类空间共用同一套 100% 纯 HTTP 接口，写后通过纯 HTTP 读取链路回读 `fileMetaInfo.name` 立即生效，网页端硬刷新后页面标题、顶部标题输入框与左侧目录树均同步更新，且零依赖 Playwright、零 WebSocket 建连。

---

## 1. 端点与双空间兼容性总览

- **HTTP 方法与端点**：`PUT https://alidocs.dingtalk.com/core/api/document/rename`
- **双空间一致性**：**知识库**与**个人文档空间**在端点路径、HTTP 方法、请求头、请求体结构与成功响应结构上**完全一致**，无需按空间类型分支路由。

### 1.1 请求头要求（实测结论）

浏览器真实重命名请求与生产推荐请求头组合：

| 请求头 | 是否必填 | 取值来源 / 说明 |
|---|---|---|
| `cookie` | 与 `a-token` 二选一（生产必传） | 本机网页会话 `Cookie`（含 `doc_atoken`） |
| `x-xsrf-token` | 浏览器默认携带（推荐必传） | 来自会话 Cookie `XSRF-TOKEN`；虽然实测该端点在携带有效 `cookie` 时暂未强制校验 `x-xsrf-token`，仍应通过 `DingTalkHttpClient` 统一注入以对齐浏览器行为与同域接口约定 |
| `a-dentry-key` | 节点标识（与 `a-doc-key` 至少其一有效，推荐必传） | 节点 `fileMetaInfo.fileKey`（或节点 HTML `dentryKey`）；**不可传入 URL `nodeId`（`dentryUuid`）**，否则返回 `400 P_ParamsError` |
| `a-doc-key` | 节点标识（推荐必传） | 节点 `fileMetaInfo.docKey`（注意：节点 HTML 正则首匹配可能命中 `ancestorList` 父节点 `docKey`，须以 `POST /api/document/data` 返回的 `fileMetaInfo.docKey` 为准） |
| `a-token` | 与 `cookie` 二选一（推荐必传） | `POST /api/document/data` 返回的 `data.accessToken`（需立即注册至全局 `SecretRedactor` 脱敏） |
| `content-type` | 必填 | `application/json` |
| `accept` | 推荐 | `application/json, text/plain, */*` |
| `source_doc_app` | 浏览器默认携带（推荐） | `doc` |
| `origin` / `referer` | 浏览器默认携带（推荐） | `https://alidocs.dingtalk.com` / `https://alidocs.dingtalk.com/i/nodes/<nodeId>` |

> **鉴权与参数实测矩阵**：
> - `cookie` 与 `a-token` 均缺失或无效时：返回 HTTP `401`（`errorCode: "307"`, `errorMsg: "P_TOKEN_invalidToken"`）。
> - `a-token`、`a-doc-key`、`a-dentry-key` 全缺失（即使携带有效 `cookie`）或传入非法/伪造 key（如将 `<nodeId>` 当作 `a-dentry-key`）：返回 HTTP `400`（`errorCode: "300"`, `errorMsg: "P_ParamsError"`）。
> - 任一有效 `cookie + a-dentry-key`、`cookie + a-doc-key` 或 `a-token + a-doc-key + a-dentry-key` 均可完成重命名；生产实现统一携带完整浏览器请求头集合以保证最高兼容性。

---

## 2. 脱敏请求与响应样本

### 2.1 成功重命名（双空间通用）

**请求**：

```http
PUT /core/api/document/rename HTTP/1.1
Host: alidocs.dingtalk.com
Content-Type: application/json
Accept: application/json, text/plain, */*
Cookie: <cookieHeader>
X-Xsrf-Token: <xsrfToken>
A-Dentry-Key: <dentryKey>
A-Doc-Key: <docKey>
A-Token: <accessToken>
Source_doc_app: doc
Origin: https://alidocs.dingtalk.com
Referer: https://alidocs.dingtalk.com/i/nodes/<nodeId>

{
  "name": "<newTitle>"
}
```

**响应（HTTP `200`）**：

```json
{
  "isSuccess": true,
  "status": 200
}
```

### 2.2 实测业务与协议错误响应结构

| 触发场景 | HTTP 状态码 | 实测响应 JSON（脱敏） | 建议 CLI 错误码映射 |
|---|---|---|---|
| `cookie` 与 `a-token` 均失效/缺失 | `401` | `{"isSuccess":false,"status":401,"errorCode":"307","errorMsg":"P_TOKEN_invalidToken"}` | `AUTH_EXPIRED` |
| 重定向至登录页 / HTTP `401` / `403` | `3xx` / `401` / `403` | `assertAuthenticatedResponse` 统一拦截 | `AUTH_EXPIRED` |
| 标题超过 255 字符（如 256 字符） | `200` | `{"isSuccess":false,"status":200,"errorCode":"1311","errorMsg":"B_DOC_NAME_outOfSizeLimit"}` | `INVALID_ARGUMENT`（且本地 255 字符上限 Fail-Fast） |
| 空串 `""` 或纯空白 `"   "` | `200` | `{"isSuccess":false,"status":200,"errorCode":"003","errorMsg":"S_ONEPARTY_RemoteServiceError"}` | `INVALID_ARGUMENT`（本地 trim 后判空 Fail-Fast） |
| `a-dentry-key` 错传为 `<nodeId>` / 非法 key / 缺失定位头 | `400` | `{"isSuccess":false,"status":400,"errorCode":"300","errorMsg":"P_ParamsError"}` | `PROTOCOL_ERROR` |
| 请求体缺少 `name` 或 `name: null` | `500` | `{"isSuccess":false,"status":500,"errorCode":"000","errorMsg":"S_SYSTEM_Error"}` | `PROTOCOL_ERROR` |

---

## 3. 读取元数据与 `adoc` 识别边界（`fetchBody: false` vs `true`）

重命名前后均需获取节点元信息与写后回读，实测对比 `POST /api/document/data` 两种载荷如下：

1. **`GET /i/nodes/<nodeId>`（SSR HTML）**：
   - 响应 HTML `<script id="ssr_frontend_data">` 中的 `dentryInfo.data` 包含：`dentryKey`、`docKey`、`contentType`（`adoc` 文档为 `"alidoc"`）、`extension`（`"adoc"`）、`name`（`"<title>.adoc"`）、`visitorRelatedInfo.dentryActions`（含 `"RENAME_DENTRY"`）以及 `spaceProfile.type`。
   - **解析陷阱**：HTML 文本中 `ancestorList` 先于目标节点出现，若用全页正则提取 `"docKey"` 可能命中祖先节点 `docKey`；目标节点自身精确的 `fileKey`（`dentryKey`）与 `docKey` 应以 `POST /api/document/data` 的 `data.fileMetaInfo` 为准。
2. **`POST /api/document/data`（`{ "fetchBody": false }`）**：
   - **完整返回**：`data.accessToken`、`data.userInfo.accessToken` 与完整 `data.fileMetaInfo`（含 `name`、`fileKey`、`docKey`、`dentryUuid`、`type`、`gmtModified`、`gmtCreate`、`abilities`、`actionControls`、`extMeta`、`spaceType`、`belongPersonalOrg`）。
   - **不返回**：`data.documentContent` 为空对象 `{}`（无 `checkpoint` 与 `deltas`）。
   - **类型识别注意**：`fileMetaInfo` 本身**不包含** `contentType` 或 `extension` 字段（仅有数字 `type: 0` 与 `extMeta.adocFilePreviewEnabled`）。因此若采用 `fetchBody: false` 轻量读取：
     - 可先由 `GET /i/nodes/<nodeId>` HTML 提取的 `contentType` / `extension`（或精确解析 `ssr_frontend_data`）执行 `ContentAdapterRegistry` 门禁检查；
     - 或保留 `fetchBody: true`（跳过 `GET /api/collab/v2/getDeltasWithVersion` 增量分页拉取）以拿到 `checkpoint.content` 做 `parts[main].type === "application/x-alidocs-word"` 严格校验。
3. **`POST /api/document/data`（`{ "fetchBody": true }`）**：
   - 返回完整 `fileMetaInfo` 与 `documentContent.checkpoint` / `deltas`，与现有 `readDocumentNode` 链路一致。

### 3.1 `fileMetaInfo.abilities` / `actionControls` 与权限字段参考

在可编辑/可管理的沙盒 `adoc` 节点上，`fileMetaInfo` 返回如下权限字段（脱敏记录供后续参考）：

- `fileMetaInfo.abilities`：`{ "file": 3, "share": 0, "manage": 3 }`
- `fileMetaInfo.actionControls`：动作权限数组（包含 `HISTORY`、`MOVE_DENTRY_TO`、`RECYCLE_DENTRY`、`PERMISSION_MANAGE` 等），**注意该数组中不含显式 `RENAME` 键**；显式重命名权限标识 `"RENAME_DENTRY"` 位于节点 HTML `ssr_frontend_data.dentryInfo.data.visitorRelatedInfo.dentryActions` 数组中。

---

## 4. 边界条件、校验规则与修订版本影响（实测）

| 探针项 | 实测服务端行为 | CLI 契约（ADR-0006）对齐结论 |
|---|---|---|
| **最大长度上限** | 二分实测确认后端上限为 **255 字符**（ASCII 与中文汉字均为 255）；256 字符时返回 HTTP `200`、`errorCode: "1311"`、`errorMsg: "B_DOC_NAME_outOfSizeLimit"`（注：网页端目录树快改前端 UI 另有 50 字符软提示，但后端 API 硬上限为 255） | 本地 Fail-Fast 上限按 **255** 字符校验（超出报 `INVALID_ARGUMENT`）；服务端返回 `1311` 亦映射为 `INVALID_ARGUMENT` |
| **首尾空白处理** | 服务端**不会自动 `trim()`**，会原样保存首尾空格（如 `"  <title>  "` 回读仍带首尾空格） | CLI 对 `--title` 执行 `trim()` 后再预览、发网与回读校验，完全消除空格差异 |
| **空串与纯空白** | `""` 与 `"   "` 均被服务端拒绝（HTTP `200`，`errorCode: "003"`，`errorMsg: "S_ONEPARTY_RemoteServiceError"`） | 本地 `trim()` 后为空串即 Fail-Fast 报 `INVALID_ARGUMENT`（零网络请求） |
| **控制字符与特殊符号** | 后端 `/core/api/document/rename` 接受 `\n`、`\r`、`\t`、`\u0000` 以及 `/`、`\`、`:`、`*`、`?`、`"`、`<`、`>`、`|`、`-`（首字符或中间均原样落盘；仅网页端前端 UI 会拦截首字符为 `\/?:*"<>|`） | 遵循 ADR-0006，CLI 本地 Fail-Fast 拦截 `\r`、`\n`、`\t` 及所有 ASCII 控制字符（`0x00–0x1f`、`0x7f`）；支持 `--title=-foo` 等以 `-` 开头的普通符号标题 |
| **同名改名** | 目标标题与当前标题完全相同时，服务端返回 HTTP `200` `{"isSuccess":true,"status":200}`（幂等成功） | CLI 层在 `oldTitle === newTitle` 时走本地零写入幂等 No-op（`applied: false`, `unchanged: true`，且不触发 `CONFIRMATION_REQUIRED`） |
| **同目录重名** | 将文档改为同目录下已有兄弟节点标题时，服务端返回 HTTP `200` `{"isSuccess":true,"status":200}`，回读即为该同名标题，**既不拒绝也不静默追加序号** | 与回读精确比对（`readBackTitle === newTitle`）天然兼容 |
| **正文 `baseVersion` / `revision` / `gmtModified`** | 双空间改名前后对比均**保持完全不变**（知识库 `0 -> 0`，个人空间 `90 -> 90`，`fileMetaInfo.gmtModified` 亦未递增） | 证实改名完全不修改正文协同修订版本，必须使用 `--expected-title` 做标题级乐观锁，不可复用 `--revision`（与 ADR-0006 完全一致） |

---

## 5. 对后续实现（`#33` / `#34`）的约束

1. **生产写入实现（`#33`）**：
   - 使用 `DingTalkHttpClient` 发起 `PUT <alidocsBaseUrl>/core/api/document/rename`，携带 `{ name: newTitle }` 与第 1.1 节完整请求头。
   - 本地 Fail-Fast 最大长度阈值定为 `255` 字符（与服务端 `1311 B_DOC_NAME_outOfSizeLimit` 对齐）。
   - 错误映射：`401`/`403`/`3xx` 及 `errorCode: "307"` 映射为 `AUTH_EXPIRED`；`errorCode: "1311"`（超长）及命名业务校验拒绝映射为 `INVALID_ARGUMENT`；`300 P_ParamsError` / `000 S_SYSTEM_Error` 等映射为 `PROTOCOL_ERROR`。
   - 写后通过纯 HTTP 回读确认 `fileMetaInfo.name === newTitle` 后返回 `verified: true`。
2. **本地仿真服务端（`FakeAlidocsServer`）**：
   - 挂载 `PUT /core/api/document/rename` 路由，校验会话 Cookie / `a-token` / `a-dentry-key` / `a-doc-key`、255 字符上限（超限返回 `200` + `errorCode: "1311"`）与空串拒绝，且更新节点标题时不改动正文 `baseVersion`、`revision` 与 `gmtModified`。
