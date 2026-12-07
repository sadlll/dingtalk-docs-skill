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
}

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
}

export interface FakeAlidocsHttpServer {
  baseUrl: string;
  server: http.Server;
  requests: CapturedRequest[];
  setLoginStatusBehavior(behavior: LoginStatusBehavior): void;
  setDocument(doc: FakeDocumentConfig): void;
  getDocument(nodeId: string): FakeDocumentConfig | undefined;
  clearRequests(): void;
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

function readRequestBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer | string) => {
      chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

export async function startFakeAlidocsHttpServer(
  initialBehavior: LoginStatusBehavior = { kind: "valid" },
): Promise<FakeAlidocsHttpServer> {
  let behavior = initialBehavior;
  const requests: CapturedRequest[] = [];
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
    const body =
      method === "POST" || method === "PUT" || method === "PATCH"
        ? await readRequestBody(req)
        : undefined;

    requests.push({
      method,
      url: rawUrl,
      headers: req.headers,
      ...(body !== undefined ? { body } : {}),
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
      const extraHtmlField = doc.htmlContentType
        ? doc.escapedHtmlJson
          ? `,\\"contentType\\":\\"${doc.htmlContentType}\\"`
          : `,"contentType":"${doc.htmlContentType}"`
        : "";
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
              spaceType: "orgBizMeta",
              commentsCount: 0,
              extMeta: {
                otAlg: "aggregation:1.0",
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

    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ status: 404, message: "not found" }));
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });

  const address = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${address.port}`;

  return {
    baseUrl,
    server,
    requests,
    setLoginStatusBehavior(next) {
      behavior = next;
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
    close() {
      return new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
    },
  };
}
