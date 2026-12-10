import { WebSocketServer, type WebSocket } from "ws";
import type {
  AlidocsPackagePart,
  JsonMlElement,
} from "../../src/adapters/types.js";
import { foldDocumentDeltas, type FoldDeltasResult } from "../../src/doc/delta-folder.js";
import { isPlainObject } from "../../src/utils/guards.js";
import {
  startFakeAlidocsHttpServer,
  type FakeAlidocsHttpServer,
  type FakeDocumentConfig,
  type LoginStatusBehavior,
} from "./fake-alidocs-http.js";

/**
 * 内存级 Fake 钉钉文档 HTTP + WebSocket 协同服务端（测试接缝）：
 * 复用 FakeAlidocsHttpServer 的纯 HTTP 三段读取链路，并在同一 http.Server 上挂载
 * /ws/editing/v3.2 WebSocket 端点，完整模拟：
 * - /create -> status: 200 + /limit/edit (editStatus: "edit")
 * - /s/delta -> 校验 contextVersion、将 t=1/2/6/7/9 操作直接应用到内存 JSONML 并递增修订版本，返回 ack
 * - 支持并发版本冲突注入、WS 认证/协议错误注入、以及写后回读不一致注入
 */

export interface CapturedWsFrame {
  direction: "inbound" | "outbound";
  frame: Record<string, unknown>;
}

export interface CapturedWsConnection {
  url: string;
  token: string | null;
  awpConnectId: string | null;
  frames: CapturedWsFrame[];
}

export type FakeWsBehavior =
  | { kind: "ok" }
  | { kind: "persist_then_disconnect" }
  | {
      kind: "create_error";
      status: number;
      message?: string;
    }
  | {
      kind: "limit_edit_denied";
      editStatus: string;
      status?: number;
    }
  | {
      kind: "close_on_connect";
      code: number;
      reason?: string;
    }
  | {
      kind: "delta_conflict";
      serverVersion?: number;
      status?: number;
      type?: "conflict" | "reject";
    }
  | {
      kind: "delta_error";
      status: number;
      message?: string;
    }
  | {
      /** 模拟服务端返回 ack 与新修订版本，但未真正将变更持久化到 HTTP 回读结果 */
      kind: "ack_without_persist";
      ackVersion?: number;
      /** 若为 true，则仅递增 baseVersion 但不写入新增块，用于验证块级内容回读校验 */
      bumpRevisionOnly?: boolean;
    }
  | {
      /** 模拟服务端仅持久化主文档 body 变更并递增版本，但丢弃非主插件 part 的 init_we_plugin/set_data 增量 */
      kind: "ack_drop_plugin_parts";
    }
  | {
      kind: "ack_mutate_persisted_document";
      mutateDocument(document: FoldDeltasResult): void;
    }
  | {
      /** 模拟在客户端读取之后、/s/delta 提交之前，另一协同用户并发提交使版本递增 */
      kind: "concurrent_bump_before_delta";
      bumpBy?: number;
    }
  | {
      /** 模拟其他协作者在握手期间及 ack 之前推送广播 /s/delta 帧（无 mid、不同 mid 或不同 guid） */
      kind: "collaborator_delta_push";
    }
  | {
      /** 模拟服务端确认写入后持续返回未压缩增量 */
      kind: "ack_pending_compaction";
    }
  | {
      /**
       * 模拟钉钉服务端异步快照压缩：
       * - 首次 HTTP 回读返回未压缩的 baseVersion + collabDeltas（appliedDeltaCount = 1，含全部块）
       * - 随后服务端完成快照压缩（baseVersion = nextVersion, appliedDeltaCount = 0），
       *   并丢弃指定索引块或违反钉钉内联 schema（inlineCode / a 含原始字符串子节点）的顶层块
       */
      kind: "delayed_compaction_drop";
      dropBlockIndices?: number[];
    };

export interface FakeAlidocsServer extends FakeAlidocsHttpServer {
  wsBaseUrl: string;
  wsConnections: CapturedWsConnection[];
  setWsBehavior(behavior: FakeWsBehavior): void;
  getCurrentRevision(nodeId: string): number | undefined;
  clearWsConnections(): void;
}

function hasRawStringChildInStrictInline(node: unknown): boolean {
  if (!Array.isArray(node) || typeof node[0] !== "string") {
    return false;
  }
  const tag = node[0];
  const children = isPlainObject(node[1]) ? node.slice(2) : node.slice(1);
  if (tag === "inlineCode" || tag === "a") {
    if (children.some((child) => typeof child === "string")) {
      return true;
    }
  }
  return children.some((child) => hasRawStringChildInStrictInline(child));
}

function compactBodyEnforcingDingTalkInlineSchema(
  body: JsonMlElement,
  dropIndices?: ReadonlySet<number>,
): JsonMlElement {
  const attrs = isPlainObject(body[1]) ? body[1] : {};
  const blocks = isPlainObject(body[1]) ? body.slice(2) : body.slice(1);
  const kept = blocks.filter((blk, idx) => {
    if (dropIndices?.has(idx)) {
      return false;
    }
    return !hasRawStringChildInStrictInline(blk);
  });
  return ["root", attrs, ...kept];
}

function computeCurrentRevision(doc: FakeDocumentConfig): number {
  let max = doc.baseVersion ?? 1;
  for (const d of doc.inlineDeltas ?? []) {
    if (d.version > max) {
      max = d.version;
    }
  }
  for (const d of doc.collabDeltas ?? []) {
    if (d.version > max) {
      max = d.version;
    }
  }
  return max;
}

function parseDocPackage(doc: FakeDocumentConfig): Record<string, unknown> {
  if (typeof doc.packageContent === "string") {
    return JSON.parse(doc.packageContent) as Record<string, unknown>;
  }
  return structuredClone(doc.packageContent);
}

export async function startFakeAlidocsServer(
  initialLoginBehavior: LoginStatusBehavior = { kind: "valid" },
): Promise<FakeAlidocsServer> {
  const httpServer = await startFakeAlidocsHttpServer(initialLoginBehavior);
  const wsConnections: CapturedWsConnection[] = [];
  let wsBehavior: FakeWsBehavior = { kind: "ok" };

  // 维护 docKey -> nodeId 索引，便于 WS /create 和 /s/delta 按 docKey 查找内存文档
  const docKeyToNodeId = new Map<string, string>();

  const trackDocument = (doc: FakeDocumentConfig): void => {
    const docKey = doc.docKey ?? `doc_${doc.nodeId}`;
    docKeyToNodeId.set(docKey, doc.nodeId);
  };

  const originalSetDocument = httpServer.setDocument.bind(httpServer);
  const setDocument = (doc: FakeDocumentConfig): void => {
    trackDocument(doc);
    originalSetDocument(doc);
  };

  const wss = new WebSocketServer({ noServer: true });
  const activeSockets = new Set<WebSocket>();

  httpServer.server.on("upgrade", (request, socket, head) => {
    const parsedUrl = new URL(request.url ?? "/", "http://127.0.0.1");
    if (parsedUrl.pathname !== "/ws/editing/v3.2") {
      socket.write("HTTP/1.1 404 Not Found\r\n\r\n");
      socket.destroy();
      return;
    }

    wss.handleUpgrade(request, socket, head, (ws) => {
      wss.emit("connection", ws, request);
    });
  });

  wss.on("connection", (ws, request) => {
    activeSockets.add(ws);
    ws.on("close", () => {
      activeSockets.delete(ws);
    });

    const rawUrl = request.url ?? "/ws/editing/v3.2";
    const parsedUrl = new URL(rawUrl, "http://127.0.0.1");
    const token = parsedUrl.searchParams.get("token");
    const awpConnectId = parsedUrl.searchParams.get("awpConnectId");

    const connRecord: CapturedWsConnection = {
      url: rawUrl,
      token,
      awpConnectId,
      frames: [],
    };
    wsConnections.push(connRecord);

    const sendFrame = (frame: Record<string, unknown>): void => {
      connRecord.frames.push({ direction: "outbound", frame });
      if (ws.readyState === ws.OPEN) {
        ws.send(JSON.stringify(frame));
      }
    };

    if (wsBehavior.kind === "close_on_connect") {
      ws.close(wsBehavior.code, wsBehavior.reason ?? "closed by fake server");
      return;
    }

    let boundDocKey: string | undefined;

    ws.on("message", (rawData) => {
      let frame: Record<string, unknown>;
      try {
        frame = JSON.parse(rawData.toString("utf8")) as Record<string, unknown>;
      } catch {
        sendFrame({
          path: "/error",
          status: 400,
          payload: { message: "invalid json frame" },
        });
        return;
      }

      connRecord.frames.push({ direction: "inbound", frame });

      const framePath = typeof frame.path === "string" ? frame.path : "";
      const headers = isPlainObject(frame.headers) ? frame.headers : {};
      const payload = isPlainObject(frame.payload) ? frame.payload : {};
      const mid = typeof headers.mid === "string" ? headers.mid : "";

      if (framePath === "/create") {
        const docKey =
          typeof headers.docKey === "string"
            ? headers.docKey
            : typeof headers.multiChannelKey === "string"
              ? headers.multiChannelKey
              : "";
        const nodeId = docKeyToNodeId.get(docKey);
        const doc = nodeId ? httpServer.getDocument(nodeId) : undefined;

        if (!doc) {
          sendFrame({
            path: "/create",
            status: 404,
            headers: { mid, multiChannelKey: docKey },
            payload: { message: "document not found" },
          });
          return;
        }

        if (doc.accessToken && token !== doc.accessToken) {
          sendFrame({
            path: "/create",
            status: 401,
            headers: { mid, multiChannelKey: docKey },
            payload: { message: `invalid token=${token ?? ""}` },
          });
          return;
        }

        if (wsBehavior.kind === "create_error") {
          sendFrame({
            path: "/create",
            status: wsBehavior.status,
            headers: { mid, multiChannelKey: docKey },
            payload: {
              message:
                wsBehavior.message ??
                `create failed accessToken=${doc.accessToken ?? ""} ws=wss://collab-ws.dingtalk.com/ws/editing/v3.2?token=${token ?? ""}`,
            },
          });
          return;
        }

        boundDocKey = docKey;

        // 模拟真实钉钉服务端：发送 /create 200、心跳/推送干扰帧、以及 /limit/edit
        sendFrame({
          path: "/create",
          status: 200,
          headers: {
            mid,
            outboundSendTime: Date.now(),
            multiChannelKey: docKey,
          },
          payload: {},
        });

        sendFrame({
          path: "/s/userChange",
          status: 200,
          headers: { multiChannelKey: docKey },
          payload: { users: [{ uid: 1001, nick: "Tester" }] },
        });

        if (wsBehavior.kind === "collaborator_delta_push") {
          // 在客户端发送自身 /s/delta 之前，模拟其他协作者广播的 /s/delta（无 mid）
          sendFrame({
            path: "/s/delta",
            status: 200,
            headers: { multiChannelKey: docKey },
            payload: {
              guid: "collab-broadcast-before-send",
              type: "normal",
              operations: "[]",
            },
          });
        }

        if (wsBehavior.kind === "limit_edit_denied") {
          sendFrame({
            path: "/limit/edit",
            status: wsBehavior.status ?? 200,
            headers: {
              mid,
              outboundSendTime: Date.now(),
              multiChannelKey: docKey,
            },
            payload: { editStatus: wsBehavior.editStatus },
          });
          return;
        }

        sendFrame({
          path: "/limit/edit",
          status: 200,
          headers: {
            mid,
            outboundSendTime: Date.now(),
            multiChannelKey: docKey,
          },
          payload: { editStatus: "edit" },
        });
        return;
      }

      if (framePath === "/s/delta") {
        const docKey =
          typeof headers.multiChannelKey === "string"
            ? headers.multiChannelKey
            : boundDocKey ?? "";
        const nodeId = docKeyToNodeId.get(docKey);
        const doc = nodeId ? httpServer.getDocument(nodeId) : undefined;

        if (!doc) {
          sendFrame({
            path: "/s/delta",
            status: 404,
            headers: { mid, multiChannelKey: docKey },
            payload: { message: "document not found" },
          });
          return;
        }

        if (wsBehavior.kind === "delta_error") {
          sendFrame({
            path: "/s/delta",
            status: wsBehavior.status,
            headers: { mid, multiChannelKey: docKey },
            payload: {
              message:
                wsBehavior.message ??
                `delta failed accessToken=${doc.accessToken ?? ""} token=${token ?? ""}`,
            },
          });
          return;
        }

        let currentRevision = computeCurrentRevision(doc);

        if (wsBehavior.kind === "concurrent_bump_before_delta") {
          const bumpBy = wsBehavior.bumpBy ?? 1;
          currentRevision += bumpBy;
          doc.baseVersion = currentRevision;
          doc.inlineDeltas = [];
          doc.collabDeltas = [];
          // 仅触发一次并发递增，避免干扰后续重试
          wsBehavior = { kind: "ok" };
        }

        const contextVersion =
          typeof payload.contextVersion === "number"
            ? payload.contextVersion
            : -1;

        if (wsBehavior.kind === "delta_conflict") {
          sendFrame({
            path: "/s/delta",
            status: wsBehavior.status ?? 409,
            headers: { mid, multiChannelKey: docKey },
            payload: {
              type: wsBehavior.type ?? "conflict",
              version: wsBehavior.serverVersion ?? currentRevision + 1,
              guid: payload.guid,
              message: "stale contextVersion",
            },
          });
          return;
        }

        if (contextVersion !== currentRevision) {
          sendFrame({
            path: "/s/delta",
            status: 409,
            headers: { mid, multiChannelKey: docKey },
            payload: {
              type: "conflict",
              version: currentRevision,
              guid: payload.guid,
              message: `contextVersion mismatch: expected ${currentRevision}, got ${contextVersion}`,
            },
          });
          return;
        }

        if (wsBehavior.kind === "ack_without_persist") {
          const fakeVersion = wsBehavior.ackVersion ?? currentRevision + 1;
          if (wsBehavior.bumpRevisionOnly) {
            doc.baseVersion = fakeVersion;
          }
          sendFrame({
            path: "/s/delta",
            status: 200,
            headers: {
              mid,
              multiChannelKey: docKey,
              outboundSendTime: Date.now(),
            },
            payload: {
              bornTime: payload.bornTime ?? Date.now(),
              otAlg: payload.otAlg ?? "aggregation:1.0",
              guid: payload.guid,
              protocolVersion: payload.protocolVersion ?? 1,
              type: "ack",
              version: fakeVersion,
            },
          });
          return;
        }

        const rawOps = payload.operations;
        if (typeof rawOps !== "string" && !Array.isArray(rawOps)) {
          sendFrame({
            path: "/s/delta",
            status: 400,
            headers: { mid, multiChannelKey: docKey },
            payload: { message: "missing operations" },
          });
          return;
        }

        const nextVersion = currentRevision + 1;
        const pkg = parseDocPackage(doc);
        const mainPartId =
          typeof pkg.main === "string"
            ? pkg.main
            : "00000000-0000-0000-0000-000000000001";
        const parts = isPlainObject(pkg.parts) ? pkg.parts : {};
        const mainPart = isPlainObject(parts[mainPartId])
          ? parts[mainPartId]
          : undefined;
        const partData =
          mainPart && isPlainObject(mainPart.data) ? mainPart.data : undefined;
        const rawBody = partData?.body;

        if (!Array.isArray(rawBody) || rawBody[0] !== "root") {
          sendFrame({
            path: "/s/delta",
            status: 500,
            headers: { mid, multiChannelKey: docKey },
            payload: { message: "invalid stored adoc body" },
          });
          return;
        }

        let effectiveRawOps: string | unknown[] = rawOps;
        if (wsBehavior.kind === "ack_drop_plugin_parts") {
          const parsedOps =
            typeof rawOps === "string"
              ? (JSON.parse(rawOps) as Array<{ targetId?: string }>)
              : (rawOps as Array<{ targetId?: string }>);
          effectiveRawOps = parsedOps.filter(
            (op) => !op?.targetId || op.targetId === mainPartId,
          );
        }

        // 先折叠历史未合并增量，再应用本次 /s/delta 操作，模拟钉钉服务端合并 checkpoint（含多 part 插件增量）
        const folded = foldDocumentDeltas({
          body: rawBody as JsonMlElement,
          baseVersion: doc.baseVersion ?? 1,
          mainPartId,
          parts: parts as Record<string, AlidocsPackagePart>,
          inlineDeltas: doc.inlineDeltas ?? [],
          remoteDeltas: [
            ...(doc.collabDeltas ?? []),
            {
              version: nextVersion,
              operations: effectiveRawOps,
            },
          ],
        });

        const dropSet =
          wsBehavior.kind === "delayed_compaction_drop" &&
          wsBehavior.dropBlockIndices
            ? new Set(wsBehavior.dropBlockIndices)
            : undefined;
        const compactedMainPart = folded.parts[mainPartId];
        if (
          compactedMainPart &&
          isPlainObject(compactedMainPart.data) &&
          Array.isArray(compactedMainPart.data.body)
        ) {
          const compactedBody = compactBodyEnforcingDingTalkInlineSchema(
            compactedMainPart.data.body as JsonMlElement,
            dropSet,
          );
          compactedMainPart.data.body = compactedBody;
          folded.body = compactedBody;
        }

        if (wsBehavior.kind === "ack_mutate_persisted_document") {
          wsBehavior.mutateDocument(folded);
        }

        if (wsBehavior.kind === "ack_pending_compaction" || wsBehavior.kind === "delayed_compaction_drop") {
          // HTTP 回读仍看到未压缩增量（baseVersion 滞后、collabDeltas 含最新未合并 delta）。
          doc.collabDeltas = [
            ...(doc.collabDeltas ?? []),
            {
              version: nextVersion,
              operations: effectiveRawOps,
            },
          ];
          if (wsBehavior.kind === "delayed_compaction_drop") {
            const compactedPkg = { ...pkg, parts: folded.parts };
            // 首次读取后立即将压缩过滤后的快照写入 checkpoint。
            doc.onCollabDeltasRead = () => {
              doc.packageContent = compactedPkg;
              doc.baseVersion = nextVersion;
              doc.inlineDeltas = [];
              doc.collabDeltas = [];
              doc.onCollabDeltasRead = undefined;
            };
          }
          doc.gmtModified = Date.now();
        } else {
          pkg.parts = folded.parts;
          doc.packageContent = pkg;
          doc.baseVersion = nextVersion;
          doc.inlineDeltas = [];
          doc.collabDeltas = [];
          doc.gmtModified = Date.now();
        }

        if (wsBehavior.kind === "persist_then_disconnect") {
          ws.close(1011, "connection interrupted");
          return;
        }

        if (wsBehavior.kind === "collaborator_delta_push") {
          // 在返回本次提交 ack 前，注入多条协作者广播帧：
          // 1) 缺失 headers.mid 且不同 guid 的 normal 广播
          sendFrame({
            path: "/s/delta",
            status: 200,
            headers: { multiChannelKey: docKey },
            payload: {
              guid: "other-collaborator-guid-001",
              type: "normal",
              version: currentRevision,
              operations: "[]",
            },
          });
          // 2) 不同 headers.mid 且无 guid 的广播
          sendFrame({
            path: "/s/delta",
            status: 200,
            headers: { mid: "other-mid-999", multiChannelKey: docKey },
            payload: {
              type: "normal",
              operations: "[]",
            },
          });
          // 3) 无 mid 且无 guid 的协作者 normal 广播
          sendFrame({
            path: "/s/delta",
            status: 200,
            headers: { multiChannelKey: docKey },
            payload: {
              type: "normal",
              operations: "[]",
            },
          });
        }

        sendFrame({
          path: "/s/delta",
          status: 200,
          headers: {
            mid,
            multiChannelKey: docKey,
            traceId: `fake-trace-${nextVersion}`,
            inboundSendTime: headers.inboundSendTime ?? Date.now(),
            inboundReceiveTime: Date.now(),
            outboundSendTime: Date.now(),
          },
          payload: {
            bornTime: payload.bornTime ?? Date.now(),
            otAlg: payload.otAlg ?? "aggregation:1.0",
            guid: payload.guid,
            protocolVersion: payload.protocolVersion ?? 1,
            type: "ack",
            version: nextVersion,
          },
        });
      }
    });
  });

  const wsBaseUrl = httpServer.baseUrl.replace(/^http:/, "ws:");

  return {
    ...httpServer,
    wsBaseUrl,
    wsConnections,
    setDocument,
    setWsBehavior(next) {
      wsBehavior = next;
    },
    getCurrentRevision(nodeId) {
      const doc = httpServer.getDocument(nodeId);
      return doc ? computeCurrentRevision(doc) : undefined;
    },
    clearWsConnections() {
      wsConnections.length = 0;
    },
    async close() {
      for (const sock of activeSockets) {
        sock.terminate();
      }
      activeSockets.clear();
      await new Promise<void>((resolve) => {
        wss.close(() => resolve());
      });
      await httpServer.close();
    },
  };
}
