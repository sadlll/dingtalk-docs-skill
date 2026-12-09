import crypto from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";

/**
 * 内存级 Fake 钉钉文档 HTTP 服务端（测试接缝 1）：
 * 支持 auth status 探活以及文档读取三段纯 HTTP 链路：
 * 1. GET /i/nodes/<nodeId>
 * 2. POST /api/document/data
 * 3. GET /api/collab/v2/getDeltasWithVersion
 * 同时暴露底层 http.Server，方便下游票据 #4–#6 挂载 WebSocket /ws/editing/v3.2。
 */

export interface CapturedRequest {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  body?: string;
  rawBody?: Buffer;
}

export interface CapturedOssUpload {
  bucketName: string;
  objectKey: string;
  contentType: string;
  authorization: string;
  ossDate: string;
  securityToken: string;
  callbackRaw: string;
  callbackVars: Record<string, unknown>;
  body: Buffer;
  resourceId: string;
  resourceUrl: string;
  headers: http.IncomingHttpHeaders;
}

export type FakeStsBehavior =
  | {
      kind: "ok";
      accessKeyId?: string;
      accessKeySecret?: string;
      securityToken?: string;
      bucketName?: string;
      uploadPathPrefix?: string;
      callback?: Record<string, unknown> | string;
    }
  | { kind: "unauthorized"; status?: 401 | 403 }
  | { kind: "error"; status: number; body: string };

export type FakeOssUploadBehavior =
  | { kind: "ok" }
  | { kind: "error"; status: number; body: string }
  | { kind: "echo_error"; status?: number };

export type LoginStatusBehavior =
  | { kind: "valid" }
  | { kind: "not_logged_in" }
  | { kind: "unauthorized"; status?: 401 | 403; body?: string }
  | { kind: "redirect_login"; location: string }
  | {
      kind: "error_echo_cookie";
      status?: number;
      accessToken?: string;
      wsToken?: string;
      padPrefixLength?: number;
    };

export type FakeRenameBehavior =
  | { kind: "ok" }
  | {
      kind: "unauthorized";
      status?: 401 | 403;
      errorCode?: string;
      errorMsg?: string;
    }
  | { kind: "redirect_login"; location: string }
  | {
      kind: "business_error";
      status?: number;
      errorCode: string;
      errorMsg: string;
    }
  | { kind: "http_error"; status: number; body: string }
  | { kind: "echo_error"; status?: number }
  | { kind: "ack_without_persist" }
  | {
      kind: "ack_silent_rewrite";
      rewriteTitle: (requestedName: string) => string;
    };

export interface FakeDeltaRecord {
  version: number;
  operations: string | unknown[];
}

export interface FakeDocumentConfig {
  nodeId: string;
  dentryKey?: string;
  docKey?: string;
  title?: string;
  accessToken?: string;
  baseVersion?: number;
  /** checkpoint.content 对应的明文包对象或原始字符串 */
  packageContent: Record<string, unknown> | string;
  /** POST /api/document/data 中直接返回的 documentContent.deltas.list */
  inlineDeltas?: FakeDeltaRecord[];
  /** GET /api/collab/v2/getDeltasWithVersion 返回的未合并增量 */
  collabDeltas?: FakeDeltaRecord[];
  fileMetaType?: number;
  fileMetaContentType?: string;
  fileMetaExtension?: string;
  /** HTML 页面内嵌的 contentType 或 extension 提示（如 axls / able / amind） */
  htmlContentType?: string;
  /** 是否省略 documentContent.checkpoint 字段（模拟非 adoc 节点返回无 checkpoint 响应） */
  omitCheckpoint?: boolean;
  gmtModified?: number;
  abilities?: Record<string, number>;
  spaceType?: string;
  belongPersonalOrg?: boolean;
  portalWorkSpaceType?: 0 | 1;
  /** HTML 中是否以转义 JSON 形式嵌入 dentryKey/docKey */
  escapedHtmlJson?: boolean;
  /** 覆盖特定阶段响应行为（如模拟 302 跳登录、401 或 500 回显凭据） */
  nodePageBehavior?:
    | { kind: "ok" }
    | { kind: "redirect_login"; location: string }
    | { kind: "status"; status: number; body?: string };
  documentDataBehavior?:
    | { kind: "ok" }
    | { kind: "unauthorized"; status?: 401 | 403 }
    | { kind: "error"; status: number; body: string };
  /** 可选钩子：在 GET /api/collab/v2/getDeltasWithVersion 返回响应后触发（用于模拟服务端延迟快照压缩） */
  onCollabDeltasRead?: () => void;
  collabDeltasBehavior?:
    | { kind: "ok" }
    | { kind: "unauthorized"; status?: 401 | 403 }
    | { kind: "error"; status: number; body: string };
  renameBehavior?: FakeRenameBehavior;
}

export type FakeStsBehaviorResolver =
  | FakeStsBehavior
  | ((callIndex: number) => FakeStsBehavior);

export type FakeOssUploadBehaviorResolver =
  | FakeOssUploadBehavior
  | ((callIndex: number) => FakeOssUploadBehavior);

export interface FakeAlidocsHttpServer {
  baseUrl: string;
  server: http.Server;
  requests: CapturedRequest[];
  ossUploads: CapturedOssUpload[];
  setLoginStatusBehavior(behavior: LoginStatusBehavior): void;
  setStsBehavior(behavior: FakeStsBehaviorResolver): void;
  setOssUploadBehavior(behavior: FakeOssUploadBehaviorResolver): void;
  setRenameBehavior(behavior: FakeRenameBehavior): void;
  setDocument(doc: FakeDocumentConfig): void;
  getDocument(nodeId: string): FakeDocumentConfig | undefined;
  clearRequests(): void;
  clearOssUploads(): void;
  close(): Promise<void>;
}

export function buildAdocPackage(
  blocks: unknown[],
  options: {
    mainPartId?: string;
    partType?: string;
    sectPr?: Record<string, unknown>;
    extraParts?: Record<string, Record<string, unknown>>;
  } = {},
): Record<string, unknown> {
  const mainPartId =
    options.mainPartId ?? "00000000-0000-0000-0000-000000000001";
  const partType = options.partType ?? "application/x-alidocs-word";
  return {
    version: 1,
    type: "application/x-alidocs-package",
    main: mainPartId,
    parts: {
      ...(options.extraParts ?? {}),
      [mainPartId]: {
        type: partType,
        data: {
          body: ["root", { sectPr: options.sectPr ?? {} }, ...blocks],
        },
      },
    },
  };
}

const PNG_MAGIC_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function readRequestBodyBuffer(req: http.IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer | string) => {
      chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

function computeExpectedOssV1Signature(
  method: string,
  headers: http.IncomingHttpHeaders,
  canonicalResource: string,
  accessKeySecret: string,
): string {
  const contentMd5 = typeof headers["content-md5"] === "string" ? headers["content-md5"] : "";
  const contentType = typeof headers["content-type"] === "string" ? headers["content-type"] : "";
  const dateHeader =
    (typeof headers["x-oss-date"] === "string" ? headers["x-oss-date"] : "") ||
    (typeof headers.date === "string" ? headers.date : "");
  const canonicalOssHeaders = Object.entries(headers)
    .filter(([key]) => key.toLowerCase().startsWith("x-oss-"))
    .map(([key, value]) => [
      key.toLowerCase(),
      Array.isArray(value) ? value.join(",") : String(value ?? "").trim(),
    ] as const)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([key, value]) => `${key}:${value}\n`)
    .join("");
  const stringToSign = [
    method.toUpperCase(),
    contentMd5,
    contentType,
    dateHeader,
    `${canonicalOssHeaders}${canonicalResource}`,
  ].join("\n");
  return crypto
    .createHmac("sha1", accessKeySecret)
    .update(stringToSign, "utf8")
    .digest("base64");
}

export async function startFakeAlidocsHttpServer(
  initialBehavior: LoginStatusBehavior = { kind: "valid" },
): Promise<FakeAlidocsHttpServer> {
  let behavior = initialBehavior;
  let stsBehavior: FakeStsBehaviorResolver = { kind: "ok" };
  let stsCallCount = 0;
  let ossUploadBehavior: FakeOssUploadBehaviorResolver = { kind: "ok" };
  let ossUploadCallCount = 0;
  let renameBehavior: FakeRenameBehavior = { kind: "ok" };
  let uploadSeq = 0;
  let serverBaseUrl = "";
  const requests: CapturedRequest[] = [];
  const ossUploads: CapturedOssUpload[] = [];
  const issuedStsSessions = new Map<
    string,
    {
      accessKeyId: string;
      accessKeySecret: string;
      securityToken: string;
      bucketName: string;
      uploadPathPrefix: string;
    }
  >();
  const documentsByNodeId = new Map<string, FakeDocumentConfig>();
  const documentsByDentryKey = new Map<string, FakeDocumentConfig>();
  const documentsByDocKey = new Map<string, FakeDocumentConfig>();

  const registerDocument = (doc: FakeDocumentConfig): void => {
    const dentryKey = doc.dentryKey ?? `dentry_${doc.nodeId}`;
    const docKey = doc.docKey ?? `doc_${doc.nodeId}`;
    const normalized: FakeDocumentConfig = {
      ...doc,
      dentryKey,
      docKey,
      title: doc.title ?? "测试文档",
      accessToken: doc.accessToken ?? `FAKE_ACCESS_TOKEN_${doc.nodeId}`,
      baseVersion: doc.baseVersion ?? 1,
      inlineDeltas: doc.inlineDeltas ?? [],
      collabDeltas: doc.collabDeltas ?? [],
      fileMetaType: doc.fileMetaType ?? 0,
      gmtModified: doc.gmtModified ?? 1796183358000,
    };
    documentsByNodeId.set(normalized.nodeId, normalized);
    documentsByDentryKey.set(dentryKey, normalized);
    documentsByDocKey.set(docKey, normalized);
  };

  const server = http.createServer(async (req, res) => {
    const method = req.method ?? "GET";
    const rawUrl = req.url ?? "/";
    const rawBody =
      method === "POST" || method === "PUT" || method === "PATCH"
        ? await readRequestBodyBuffer(req)
        : undefined;
    const body = rawBody !== undefined ? rawBody.toString("utf8") : undefined;

    requests.push({
      method,
      url: rawUrl,
      headers: req.headers,
      ...(body !== undefined ? { body } : {}),
      ...(rawBody !== undefined ? { rawBody } : {}),
    });

    const parsedUrl = new URL(rawUrl, "http://127.0.0.1");

    // 1. 登录状态探针
    if (method === "GET" && parsedUrl.pathname === "/i/api/login/status") {
      switch (behavior.kind) {
        case "valid": {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              status: 200,
              isSuccess: true,
              data: { isLogin: true },
            }),
          );
          return;
        }
        case "not_logged_in": {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              status: 200,
              isSuccess: true,
              data: { isLogin: false },
            }),
          );
          return;
        }
        case "unauthorized": {
          res.writeHead(behavior.status ?? 401, {
            "content-type": "application/json",
          });
          res.end(
            behavior.body ??
              JSON.stringify({
                status: behavior.status ?? 401,
                code: "52600001",
                message: "unauthorized",
              }),
          );
          return;
        }
        case "redirect_login": {
          res.writeHead(302, {
            location: behavior.location,
            "content-type": "text/html",
          });
          res.end("Found. Redirecting to login...");
          return;
        }
        case "error_echo_cookie": {
          res.writeHead(behavior.status ?? 500, {
            "content-type": "text/plain",
          });
          const prefix = "x".repeat(behavior.padPrefixLength ?? 0);
          const accessToken =
            behavior.accessToken ?? "ACCESS_TOKEN_ECHO_SECRET_556677";
          const wsToken = behavior.wsToken ?? "WS_SECRET_TOKEN_999999";
          res.end(
            `${prefix}upstream failed {"accessToken":"${accessToken}"} accessToken=${accessToken} doc_atoken=${req.headers.cookie ?? ""} x-xsrf-token=${req.headers["x-xsrf-token"] ?? ""} ws=wss://collab-ws.dingtalk.com/ws/editing/v3.2?token=${wsToken}`,
          );
          return;
        }
      }
    }

    // 2. 文档节点 HTML 壳页：GET /i/nodes/:nodeId
    const nodeMatch = /^\/i\/nodes\/([^/]+)\/?$/.exec(parsedUrl.pathname);
    if (method === "GET" && nodeMatch?.[1]) {
      const nodeId = decodeURIComponent(nodeMatch[1]);
      const doc = documentsByNodeId.get(nodeId);
      if (!doc) {
        res.writeHead(404, { "content-type": "text/html" });
        res.end("<html><body>Not Found</body></html>");
        return;
      }

      if (doc.nodePageBehavior?.kind === "redirect_login") {
        res.writeHead(302, {
          location: doc.nodePageBehavior.location,
          "content-type": "text/html",
        });
        res.end("Found. Redirecting to login...");
        return;
      }
      if (doc.nodePageBehavior?.kind === "status") {
        res.writeHead(doc.nodePageBehavior.status, {
          "content-type": "text/html",
        });
        res.end(doc.nodePageBehavior.body ?? "error");
        return;
      }

      const dentryKey = doc.dentryKey ?? nodeId;
      const docKey = doc.docKey ?? `doc_${nodeId}`;
      const extraParts: string[] = [];
      if (doc.htmlContentType) {
        extraParts.push(
          doc.escapedHtmlJson
            ? `\\"contentType\\":\\"${doc.htmlContentType}\\"`
            : `"contentType":"${doc.htmlContentType}"`,
        );
      }
      if (doc.portalWorkSpaceType !== undefined) {
        extraParts.push(
          doc.escapedHtmlJson
            ? `\\"portalNodeInfo\\":{\\"workSpaceType\\":${doc.portalWorkSpaceType}}`
            : `"portalNodeInfo":{"workSpaceType":${doc.portalWorkSpaceType}}`,
        );
      }
      const extraHtmlField =
        extraParts.length > 0 ? `,${extraParts.join(",")}` : "";
      const payloadFragment = doc.escapedHtmlJson
        ? `\\"dentryKey\\":\\"${dentryKey}\\",\\"docKey\\":\\"${docKey}\\"${extraHtmlField}`
        : `"dentryKey":"${dentryKey}","docKey":"${docKey}"${extraHtmlField}`;

      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(
        `<!doctype html><html><body><script>window.mainsite_server_content = {${payloadFragment}};</script></body></html>`,
      );
      return;
    }

    // 3. 文档数据与 checkpoint：POST /api/document/data
    if (method === "POST" && parsedUrl.pathname === "/api/document/data") {
      const dentryKeyHeader = String(req.headers["a-dentry-key"] ?? "");
      const doc =
        documentsByDentryKey.get(dentryKeyHeader) ??
        documentsByNodeId.get(dentryKeyHeader);
      if (!doc) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            status: 404,
            isSuccess: false,
            message: "document not found",
          }),
        );
        return;
      }

      if (doc.documentDataBehavior?.kind === "unauthorized") {
        const status = doc.documentDataBehavior.status ?? 401;
        res.writeHead(status, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            status,
            isSuccess: false,
            code: "52600001",
            message: "unauthorized",
          }),
        );
        return;
      }
      if (doc.documentDataBehavior?.kind === "error") {
        res.writeHead(doc.documentDataBehavior.status, {
          "content-type": "text/plain",
        });
        res.end(doc.documentDataBehavior.body);
        return;
      }

      const contentStr =
        typeof doc.packageContent === "string"
          ? doc.packageContent
          : JSON.stringify(doc.packageContent);

      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          status: 200,
          isSuccess: true,
          data: {
            accessToken: doc.accessToken,
            dataLoadStrategy: {},
            documentContent: {
              ...(doc.omitCheckpoint
                ? {}
                : {
                    checkpoint: {
                      cpOssSize: 0,
                      ossKey: `oss/${doc.docKey}`,
                      baseVersion: doc.baseVersion ?? 1,
                      gmtCreate: doc.gmtModified ?? 1796183358000,
                      content: contentStr,
                    },
                  }),
              deltas: {
                limit: 500,
                list: (doc.inlineDeltas ?? []).map((delta) => ({
                  version: delta.version,
                  operations:
                    typeof delta.operations === "string"
                      ? delta.operations
                      : JSON.stringify(delta.operations),
                })),
              },
              containsRollbackPoint: false,
            },
            fileMetaInfo: {
              name: doc.title,
              fileKey: doc.dentryKey,
              docKey: doc.docKey,
              dentryUuid: doc.nodeId,
              type: doc.fileMetaType ?? 0,
              ...(doc.fileMetaContentType
                ? { contentType: doc.fileMetaContentType }
                : {}),
              ...(doc.fileMetaExtension
                ? { extension: doc.fileMetaExtension }
                : {}),
              gmtCreate: doc.gmtModified ?? 1796183358000,
              gmtModified: doc.gmtModified ?? 1796183358000,
              ...(doc.abilities ? { abilities: doc.abilities } : {}),
              spaceType: doc.spaceType ?? "orgBizMeta",
              belongPersonalOrg: doc.belongPersonalOrg ?? false,
              commentsCount: 0,
              extMeta: {
                otAlg: "aggregation:1.0",
                docMeta: {
                  bizType: "PORTAL",
                },
              },
            },
            userInfo: {
              accessToken: doc.accessToken,
              isVisitor: false,
              user: { uid: 1001, nick: "Tester" },
            },
          },
        }),
      );
      return;
    }

    // 4. 协同增量拉取：GET /api/collab/v2/getDeltasWithVersion
    if (
      method === "GET" &&
      parsedUrl.pathname === "/api/collab/v2/getDeltasWithVersion"
    ) {
      const docKeyHeader = String(req.headers["a-doc-key"] ?? "");
      const tokenHeader = String(req.headers["a-token"] ?? "");
      const doc = documentsByDocKey.get(docKeyHeader);

      if (!doc) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            status: 404,
            isSuccess: false,
            message: "collab doc not found",
          }),
        );
        return;
      }

      if (doc.collabDeltasBehavior?.kind === "unauthorized") {
        const status = doc.collabDeltasBehavior.status ?? 401;
        res.writeHead(status, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            status,
            isSuccess: false,
            message: "unauthorized",
          }),
        );
        return;
      }
      if (doc.collabDeltasBehavior?.kind === "error") {
        res.writeHead(doc.collabDeltasBehavior.status, {
          "content-type": "text/plain",
        });
        res.end(doc.collabDeltasBehavior.body);
        return;
      }

      if (doc.accessToken && tokenHeader !== doc.accessToken) {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            status: 401,
            isSuccess: false,
            message: "invalid access token",
          }),
        );
        return;
      }

      const sinceVersion = Number(parsedUrl.searchParams.get("version") ?? "0");
      const limit = Number(parsedUrl.searchParams.get("limit") ?? "500");
      const list = (doc.collabDeltas ?? [])
        .filter((d) => d.version > sinceVersion)
        .sort((a, b) => a.version - b.version)
        .slice(0, limit)
        .map((delta) => ({
          version: delta.version,
          operations:
            typeof delta.operations === "string"
              ? delta.operations
              : JSON.stringify(delta.operations),
        }));

      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          status: 200,
          isSuccess: true,
          data: {
            limit,
            list,
          },
        }),
      );
      doc.onCollabDeltasRead?.();
      return;
    }

    // 5. 本地 PNG STS 凭据签发：GET /core/api/resources/1/sts_access_info
    if (
      method === "GET" &&
      parsedUrl.pathname === "/core/api/resources/1/sts_access_info"
    ) {
      const currentStsBehavior =
        typeof stsBehavior === "function" ? stsBehavior(stsCallCount) : stsBehavior;
      stsCallCount += 1;
      if (currentStsBehavior.kind === "unauthorized") {
        const status = currentStsBehavior.status ?? 401;
        res.writeHead(status, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            status,
            isSuccess: false,
            message: "sts unauthorized",
          }),
        );
        return;
      }
      if (currentStsBehavior.kind === "error") {
        res.writeHead(currentStsBehavior.status, { "content-type": "text/plain" });
        res.end(currentStsBehavior.body);
        return;
      }

      const docKeyHeader = String(req.headers["a-doc-key"] ?? "");
      const aTokenHeader = String(req.headers["a-token"] ?? "");
      if (!docKeyHeader || !documentsByDocKey.has(docKeyHeader)) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ status: 404, isSuccess: false, message: "unknown a-doc-key" }));
        return;
      }
      if (!aTokenHeader) {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ status: 401, isSuccess: false, message: "missing a-token" }));
        return;
      }

      const accessKeyId = currentStsBehavior.accessKeyId ?? "STS.FAKE_ACCESS_KEY_ID_27";
      const accessKeySecret = currentStsBehavior.accessKeySecret ?? "FAKE_STS_SECRET_KEY_27_ABCDEF";
      const securityToken = currentStsBehavior.securityToken ?? "FAKE_STS_SECURITY_TOKEN_27_XYZ";
      const bucketName = currentStsBehavior.bucketName ?? "fake-alidocs-bucket";
      const uploadPathPrefix = currentStsBehavior.uploadPathPrefix ?? "res/img/";
      const callback =
        currentStsBehavior.callback ?? {
          callbackUrl: "https://alidocs.example.invalid/core/api/resources/oss/callback",
          callbackBody: "resource_type=${x:resource_type}&res_name=${x:res_name}",
        };

      issuedStsSessions.set(accessKeyId, {
        accessKeyId,
        accessKeySecret,
        securityToken,
        bucketName,
        uploadPathPrefix,
      });

      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          status: 200,
          isSuccess: true,
          data: {
            accessKeyId,
            accessKeySecret,
            securityToken,
            callback: typeof callback === "string" ? callback : JSON.stringify(callback),
            resTypeToOssInfoMap: {
              "0": {
                bucketName,
                endpoint: `${serverBaseUrl}/oss-upload`,
                uploadPathPrefix,
              },
            },
          },
        }),
      );
      return;
    }

    // 6. 本地 OSS V1 签名直传与钉钉回调仿真：PUT /oss-upload/<bucketName>/<objectKey>
    if (method === "PUT" && parsedUrl.pathname.startsWith("/oss-upload/")) {
      const currentOssBehavior =
        typeof ossUploadBehavior === "function"
          ? ossUploadBehavior(ossUploadCallCount)
          : ossUploadBehavior;
      ossUploadCallCount += 1;
      if (currentOssBehavior.kind === "error") {
        res.writeHead(currentOssBehavior.status, { "content-type": "text/plain" });
        res.end(currentOssBehavior.body);
        return;
      }
      if (currentOssBehavior.kind === "echo_error") {
        const status = currentOssBehavior.status ?? 500;
        const actualUploadUrl = `${serverBaseUrl}${rawUrl}`;
        res.writeHead(status, { "content-type": "text/plain" });
        res.end(
          `upload rejected at ${actualUploadUrl} token ${String(req.headers["x-oss-security-token"] ?? "")} cb ${String(req.headers["x-oss-callback-var"] ?? "")} auth ${String(req.headers.authorization ?? "")}`,
        );
        return;
      }

      const relPath = parsedUrl.pathname.slice("/oss-upload/".length);
      const slashIdx = relPath.indexOf("/");
      if (slashIdx <= 0) {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ code: "InvalidBucketName", message: "invalid upload path" }));
        return;
      }
      const bucketName = relPath.slice(0, slashIdx);
      const objectKey = relPath.slice(slashIdx + 1);
      const authHeader = String(req.headers.authorization ?? "");
      const authMatch = /^OSS\s+([^:]+):(.+)$/.exec(authHeader);
      if (!authMatch?.[1] || !authMatch[2]) {
        res.writeHead(403, { "content-type": "application/json" });
        res.end(JSON.stringify({ code: "AccessDenied", message: "missing OSS V1 authorization header" }));
        return;
      }

      const accessKeyId = authMatch[1];
      const providedSignature = authMatch[2];
      const sts = issuedStsSessions.get(accessKeyId);
      if (!sts || sts.bucketName !== bucketName) {
        res.writeHead(403, { "content-type": "application/json" });
        res.end(JSON.stringify({ code: "InvalidAccessKeyId", message: "unknown STS accessKeyId or bucket" }));
        return;
      }

      const securityToken = String(req.headers["x-oss-security-token"] ?? "");
      if (securityToken !== sts.securityToken) {
        res.writeHead(403, { "content-type": "application/json" });
        res.end(JSON.stringify({ code: "SecurityTokenExpired", message: "mismatched x-oss-security-token" }));
        return;
      }

      const ossDate = String(req.headers["x-oss-date"] ?? "");
      if (!ossDate || Number.isNaN(Date.parse(ossDate))) {
        res.writeHead(403, { "content-type": "application/json" });
        res.end(JSON.stringify({ code: "InvalidDate", message: "missing or invalid x-oss-date" }));
        return;
      }

      const contentType = String(req.headers["content-type"] ?? "");
      if (contentType !== "image/png") {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ code: "InvalidContentType", message: `expected image/png, got ${contentType}` }));
        return;
      }

      const canonicalResource = `/${bucketName}/${objectKey}`;
      const expectedSignature = computeExpectedOssV1Signature(
        method,
        req.headers,
        canonicalResource,
        sts.accessKeySecret,
      );
      if (providedSignature !== expectedSignature) {
        res.writeHead(403, { "content-type": "application/json" });
        res.end(JSON.stringify({ code: "SignatureDoesNotMatch", message: "OSS V1 HMAC-SHA1 signature mismatch" }));
        return;
      }

      const callbackHeader = String(req.headers["x-oss-callback"] ?? "");
      const callbackVarHeader = String(req.headers["x-oss-callback-var"] ?? "");
      if (!callbackHeader || !callbackVarHeader) {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ code: "InvalidCallback", message: "missing x-oss-callback or x-oss-callback-var" }));
        return;
      }

      let callbackRaw: string;
      let callbackVars: Record<string, unknown>;
      try {
        callbackRaw = Buffer.from(callbackHeader, "base64").toString("utf8");
        callbackVars = JSON.parse(
          Buffer.from(callbackVarHeader, "base64").toString("utf8"),
        ) as Record<string, unknown>;
      } catch {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ code: "InvalidCallback", message: "malformed base64 callback headers" }));
        return;
      }

      if (
        callbackVars["x:resource_type"] !== "12" ||
        callbackVars["x:sub_resource_type"] !== "png" ||
        typeof callbackVars["x:a_token"] !== "string" ||
        !callbackVars["x:a_token"] ||
        typeof callbackVars["x:doc_key"] !== "string" ||
        !callbackVars["x:doc_key"] ||
        typeof callbackVars["x:res_name"] !== "string" ||
        !callbackVars["x:res_name"]
      ) {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ code: "InvalidCallbackVar", message: "incomplete x-oss-callback-var fields" }));
        return;
      }

      const pngBuffer = rawBody ?? Buffer.alloc(0);
      if (
        pngBuffer.length < PNG_MAGIC_BYTES.length ||
        !pngBuffer.subarray(0, PNG_MAGIC_BYTES.length).equals(PNG_MAGIC_BYTES)
      ) {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ code: "InvalidImage", message: "uploaded body is not a valid PNG" }));
        return;
      }

      uploadSeq += 1;
      const resourceId = `res_png_${String(uploadSeq).padStart(4, "0")}`;
      const resourceUrl = `/core/api/resources/img/opaque_img_token_${String(uploadSeq).padStart(4, "0")}`;
      ossUploads.push({
        bucketName,
        objectKey,
        contentType,
        authorization: authHeader,
        ossDate,
        securityToken,
        callbackRaw,
        callbackVars,
        body: Buffer.from(pngBuffer),
        resourceId,
        resourceUrl,
        headers: req.headers,
      });

      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          status: 200,
          isSuccess: true,
          data: {
            resourceId,
            resourceUrl,
          },
        }),
      );
      return;
    }

    // 7. 纯 HTTP 文档重命名：PUT /core/api/document/rename
    if (method === "PUT" && parsedUrl.pathname === "/core/api/document/rename") {
      const dentryKeyHeader = String(req.headers["a-dentry-key"] ?? "");
      const doc = dentryKeyHeader
        ? documentsByDentryKey.get(dentryKeyHeader)
        : undefined;
      const activeRenameBehavior =
        renameBehavior.kind !== "ok"
          ? renameBehavior
          : (doc?.renameBehavior ?? { kind: "ok" });

      if (activeRenameBehavior.kind === "redirect_login") {
        res.writeHead(302, {
          location: activeRenameBehavior.location,
          "content-type": "text/html",
        });
        res.end("Found. Redirecting to login...");
        return;
      }

      if (activeRenameBehavior.kind === "echo_error") {
        const status = activeRenameBehavior.status ?? 500;
        res.writeHead(status, { "content-type": "text/plain" });
        res.end(
          `rename failed accessToken=${doc?.accessToken ?? "ACCESS_TOKEN_RENAME_ECHO"} cookie=${String(req.headers.cookie ?? "")} x-xsrf-token=${String(req.headers["x-xsrf-token"] ?? "")}`,
        );
        return;
      }

      if (activeRenameBehavior.kind === "http_error") {
        res.writeHead(activeRenameBehavior.status, {
          "content-type": "text/plain",
        });
        res.end(activeRenameBehavior.body);
        return;
      }

      if (activeRenameBehavior.kind === "unauthorized") {
        const status = activeRenameBehavior.status ?? 401;
        res.writeHead(status, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            isSuccess: false,
            status,
            errorCode:
              activeRenameBehavior.errorCode ??
              (status === 403 ? "403" : "307"),
            errorMsg:
              activeRenameBehavior.errorMsg ??
              (status === 403 ? "P_AUTH_noPermission" : "P_TOKEN_invalidToken"),
          }),
        );
        return;
      }

      const cookieHeader = String(req.headers.cookie ?? "");
      if (!cookieHeader || !/doc_atoken=[^;\s]+/i.test(cookieHeader)) {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            isSuccess: false,
            status: 401,
            errorCode: "307",
            errorMsg: "P_TOKEN_invalidToken",
          }),
        );
        return;
      }

      if (!doc) {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            isSuccess: false,
            status: 400,
            errorCode: "300",
            errorMsg: "P_ParamsError",
          }),
        );
        return;
      }

      let parsedBody: { name?: unknown };
      try {
        parsedBody = JSON.parse(body ?? "") as { name?: unknown };
      } catch {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            isSuccess: false,
            status: 400,
            errorCode: "300",
            errorMsg: "P_ParamsError",
          }),
        );
        return;
      }

      if (typeof parsedBody.name !== "string" || parsedBody.name.trim().length === 0) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            isSuccess: false,
            status: 200,
            errorCode: "003",
            errorMsg: "S_ONEPARTY_RemoteServiceError",
          }),
        );
        return;
      }

      if (parsedBody.name.length > 255) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            isSuccess: false,
            status: 200,
            errorCode: "1311",
            errorMsg: "B_DOC_NAME_outOfSizeLimit",
          }),
        );
        return;
      }

      if (activeRenameBehavior.kind === "business_error") {
        const status = activeRenameBehavior.status ?? 200;
        res.writeHead(status, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            isSuccess: false,
            status,
            errorCode: activeRenameBehavior.errorCode,
            errorMsg: activeRenameBehavior.errorMsg,
          }),
        );
        return;
      }

      if (activeRenameBehavior.kind === "ack_without_persist") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ isSuccess: true, status: 200 }));
        return;
      }

      if (activeRenameBehavior.kind === "ack_silent_rewrite") {
        doc.title = activeRenameBehavior.rewriteTitle(parsedBody.name);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ isSuccess: true, status: 200 }));
        return;
      }

      doc.title = parsedBody.name;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ isSuccess: true, status: 200 }));
      return;
    }

    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ status: 404, message: "not found" }));
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });

  const address = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${address.port}`;
  serverBaseUrl = baseUrl;

  return {
    baseUrl,
    server,
    requests,
    ossUploads,
    setLoginStatusBehavior(next) {
      behavior = next;
    },
    setStsBehavior(next) {
      stsBehavior = next;
      stsCallCount = 0;
    },
    setOssUploadBehavior(next) {
      ossUploadBehavior = next;
      ossUploadCallCount = 0;
    },
    setRenameBehavior(next) {
      renameBehavior = next;
    },
    setDocument(doc) {
      registerDocument(doc);
    },
    getDocument(nodeId) {
      return documentsByNodeId.get(nodeId);
    },
    clearRequests() {
      requests.length = 0;
    },
    clearOssUploads() {
      ossUploads.length = 0;
    },
    close() {
      return new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
    },
  };
}
