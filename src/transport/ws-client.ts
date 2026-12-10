import crypto from "node:crypto";
import { CliError } from "../cli/errors.js";
import { DEFAULT_WS_TIMEOUT_MS } from "../config/runtime.js";
import type { AnyDeltaOperationValue } from "../doc/delta-folder.js";
import type { SecretRedactor } from "../security/redaction.js";
import { isPlainObject } from "../utils/guards.js";

/**
 * 原生 WebSocket 协同写入客户端（ADR-0001）：
 * 仅使用 Node.js 22+ 内置 globalThis.WebSocket，零额外运行时依赖。
 * 支持提交任意 OT 增量操作序列（t=1/6/7/9），供 append / replace / overwrite 共享复用。
 */

export const COLLAB_WS_PATH = "/ws/editing/v3.2";
export const COLLAB_OT_ALG = "aggregation:1.0";

export interface CollabOperationEnvelope {
  targetId: string;
  targetType: string;
  value: AnyDeltaOperationValue;
  version: number;
  groupKey?: string;
}

export interface SubmitCollabDeltaOptions {
  collabWsUrl: string;
  accessToken: string;
  docKey: string;
  contextVersion: number;
  operations: readonly CollabOperationEnvelope[];
  redactor: SecretRedactor;
  timeoutMs?: number;
  WebSocketImpl?: typeof WebSocket;
}

export interface SubmitCollabDeltaResult {
  ackVersion: number;
  guid: string;
  awpConnectId: string;
  logicChannelId: string;
}

interface WsFrame {
  path?: string;
  status?: number;
  headers?: Record<string, unknown>;
  payload?: Record<string, unknown>;
}

function generateShortMid(): string {
  return crypto.randomBytes(6).toString("hex");
}

function decodeWsMessageData(data: unknown): string {
  if (typeof data === "string") {
    return data;
  }
  if (data instanceof ArrayBuffer) {
    return Buffer.from(data).toString("utf8");
  }
  if (ArrayBuffer.isView(data)) {
    return Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString(
      "utf8",
    );
  }
  return String(data);
}

export async function submitCollabDelta(
  options: SubmitCollabDeltaOptions,
): Promise<SubmitCollabDeltaResult> {
  const {
    collabWsUrl,
    accessToken,
    docKey,
    contextVersion,
    operations,
    redactor,
  } = options;

  // 立即注册 accessToken，确保任何异常路径都不会泄露令牌原文
  redactor.registerSecret(accessToken);

  if (!accessToken) {
    throw new CliError(
      "AUTH_EXPIRED",
      "缺少协同写入所需的访问令牌，请重新执行 dtdoc auth login。",
    );
  }
  if (!docKey) {
    throw new CliError(
      "PROTOCOL_ERROR",
      "缺少文档 docKey，无法建立协同 WebSocket 编辑频道。",
    );
  }

  const WebSocketCtor = options.WebSocketImpl ?? globalThis.WebSocket;
  if (typeof WebSocketCtor !== "function") {
    throw new CliError(
      "PROTOCOL_ERROR",
      "当前 Node.js 运行环境不支持原生 WebSocket（需要 Node.js >= 22）。",
    );
  }

  const timeoutMs =
    typeof options.timeoutMs === "number" && options.timeoutMs > 0
      ? options.timeoutMs
      : DEFAULT_WS_TIMEOUT_MS;

  const awpConnectId = crypto.randomUUID();
  const logicChannelId = crypto.randomUUID();
  const createMid = generateShortMid();
  const deltaMid = generateShortMid();
  const deltaGuid = crypto.randomUUID();

  const baseWsUrl = collabWsUrl.replace(/\/+$/, "");
  const fullWsUrl = `${baseWsUrl}${COLLAB_WS_PATH}?token=${encodeURIComponent(accessToken)}&awpConnectId=${encodeURIComponent(awpConnectId)}`;
  const safeEndpoint = redactor.sanitizeUrlForDisplay(fullWsUrl);

  return new Promise<SubmitCollabDeltaResult>((resolve, reject) => {
    let settled = false;
    let createReady = false;
    let limitEditReady = false;
    let deltaSent = false;
    let socket: WebSocket | undefined;

    const cleanup = (): void => {
      clearTimeout(timer);
      if (socket) {
        try {
          if (
            socket.readyState === WebSocketCtor.OPEN ||
            socket.readyState === WebSocketCtor.CONNECTING
          ) {
            socket.close(1000, "done");
          }
        } catch {
          // 忽略关闭阶段异常
        }
      }
    };

    const fail = (err: CliError, mayHaveApplied = false): void => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      reject(mayHaveApplied && deltaSent
        ? new CliError(err.errorCode, err.message, { ...err.details, submissionStatus: "unknown" })
        : err);
    };

    const succeed = (result: SubmitCollabDeltaResult): void => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      resolve(result);
    };

    const timer = setTimeout(() => {
      fail(
        new CliError(
          "PROTOCOL_ERROR",
          `协同 WebSocket 写入超时（>${timeoutMs}ms，endpoint=${safeEndpoint}）。`,
          { endpoint: safeEndpoint, timeoutMs, deltaSent },
        ),
        true,
      );
    }, timeoutMs);

    try {
      socket = new WebSocketCtor(fullWsUrl);
    } catch (err) {
      const safeMsg = redactor.redactString(
        err instanceof Error ? err.message : String(err),
      );
      fail(
        new CliError(
          "PROTOCOL_ERROR",
          `建立协同 WebSocket 连接失败：${safeMsg}`,
          { endpoint: safeEndpoint },
        ),
      );
      return;
    }

    const sendDeltaIfReady = (): void => {
      if (!createReady || !limitEditReady || deltaSent || !socket) {
        return;
      }
      const now = Date.now();
      const deltaFrame = {
        path: "/s/delta",
        headers: {
          mid: deltaMid,
          awpConnectId,
          inboundSendTime: now,
          hasPermission: true,
          multiChannelKey: docKey,
          logicChannelId,
        },
        payload: {
          bornTime: now,
          guid: deltaGuid,
          contextVersion,
          protocolVersion: 1,
          otAlg: COLLAB_OT_ALG,
          opMeta: {},
          type: "normal",
          operations: JSON.stringify(operations),
        },
      };
      try {
        socket.send(JSON.stringify(deltaFrame));
        deltaSent = true;
      } catch (err) {
        const safeMsg = redactor.redactString(
          err instanceof Error ? err.message : String(err),
        );
        fail(
          new CliError(
            "PROTOCOL_ERROR",
            `发送协同增量帧（/s/delta）失败：${safeMsg}`,
            { endpoint: safeEndpoint },
          ),
        );
      }
    };

    socket.addEventListener("open", () => {
      if (settled || !socket) {
        return;
      }
      const createFrame = {
        path: "/create",
        headers: {
          mid: createMid,
          awpConnectId,
          docKey,
          multiChannelKey: docKey,
          logicChannelId,
        },
        payload: {
          sessionFeature: 0,
          disableUserChange: false,
        },
      };
      try {
        socket.send(JSON.stringify(createFrame));
      } catch (err) {
        const safeMsg = redactor.redactString(
          err instanceof Error ? err.message : String(err),
        );
        fail(
          new CliError(
            "PROTOCOL_ERROR",
            `发送协同频道建连帧（/create）失败：${safeMsg}`,
            { endpoint: safeEndpoint },
          ),
        );
      }
    });

    socket.addEventListener("message", (event) => {
      if (settled) {
        return;
      }
      const rawText = decodeWsMessageData(event.data);
      let frame: WsFrame;
      try {
        const parsed = JSON.parse(rawText) as unknown;
        if (!isPlainObject(parsed)) {
          return;
        }
        frame = parsed as WsFrame;
      } catch {
        // 忽略非 JSON 心跳或控制帧
        return;
      }

      const framePath = typeof frame.path === "string" ? frame.path : "";
      const status = typeof frame.status === "number" ? frame.status : undefined;
      const payload = isPlainObject(frame.payload) ? frame.payload : {};
      const headers = isPlainObject(frame.headers) ? frame.headers : {};

      // 忽略服务端推送帧与心跳帧
      if (framePath === "/!" || framePath === "/s/userChange") {
        return;
      }

      if (framePath === "/create") {
        if (status === 401 || status === 403) {
          fail(
            new CliError(
              "AUTH_EXPIRED",
              "协同 WebSocket 频道鉴权失败，请重新执行 dtdoc auth login。",
              { endpoint: safeEndpoint, wsStatus: status },
            ),
          );
          return;
        }
        if (status !== 200) {
          const msg =
            typeof payload.message === "string"
              ? redactor.redactString(payload.message)
              : `status=${String(status)}`;
          fail(
            new CliError(
              "PROTOCOL_ERROR",
              `协同频道 /create 握手失败：${msg}`,
              { endpoint: safeEndpoint, wsStatus: status },
            ),
          );
          return;
        }
        createReady = true;
        sendDeltaIfReady();
        return;
      }

      if (framePath === "/limit/edit") {
        if (status === 401 || status === 403) {
          fail(
            new CliError(
              "AUTH_EXPIRED",
              "当前网页会话无权编辑该文字文档，请确认权限或重新登录。",
              { endpoint: safeEndpoint, wsStatus: status },
            ),
          );
          return;
        }
        const editStatus =
          typeof payload.editStatus === "string" ? payload.editStatus : "";
        if (status !== 200 || editStatus !== "edit") {
          fail(
            new CliError(
              "PROTOCOL_ERROR",
              `协同服务端未授予编辑状态（editStatus=${redactor.redactString(editStatus || "unknown")}）。`,
              {
                endpoint: safeEndpoint,
                wsStatus: status,
                editStatus: redactor.redactString(editStatus || "unknown"),
              },
            ),
          );
          return;
        }
        limitEditReady = true;
        sendDeltaIfReady();
        return;
      }

      if (framePath === "/s/delta") {
        // 尚未发出本次 /s/delta 前收到的均为其他协作者广播，直接忽略
        if (!deltaSent) {
          return;
        }

        const frameMid = typeof headers.mid === "string" ? headers.mid : "";
        const frameGuid = typeof payload.guid === "string" ? payload.guid : "";
        const payloadType =
          typeof payload.type === "string" ? payload.type : "";

        // 任一标识（mid 或 guid）存在且不匹配本次提交时，均属于其他协作者帧
        if (
          (frameMid && frameMid !== deltaMid) ||
          (frameGuid && frameGuid !== deltaGuid)
        ) {
          return;
        }

        // 其他协作者的无 mid/guid 正常广播（type === "normal" 且非错误状态）同样忽略
        if (
          payloadType === "normal" &&
          (status === undefined || status === 200) &&
          frameMid !== deltaMid &&
          frameGuid !== deltaGuid
        ) {
          return;
        }

        const serverVersion =
          typeof payload.version === "number" ? payload.version : undefined;

        if (status === 401 || status === 403) {
          fail(
            new CliError(
              "AUTH_EXPIRED",
              "提交协同增量时认证失效或无编辑权限，请重新执行 dtdoc auth login。",
              { endpoint: safeEndpoint, wsStatus: status },
            ),
          );
          return;
        }

        if (
          status === 409 ||
          payloadType === "conflict" ||
          payloadType === "reject" ||
          payload.code === "REVISION_CONFLICT"
        ) {
          fail(
            new CliError(
              "REVISION_CONFLICT",
              `提交期间发生并发修订版本冲突：提交基于 revision=${contextVersion}${serverVersion !== undefined ? `，服务端当前为 ${serverVersion}` : ""}。请重新读取最新文档后再重试。`,
              {
                stage: "ws_submit",
                expectedRevision: contextVersion,
                ...(serverVersion !== undefined
                  ? { currentRevision: serverVersion }
                  : {}),
              },
            ),
          );
          return;
        }

        if (
          status === 200 &&
          payloadType === "ack" &&
          serverVersion !== undefined
        ) {
          succeed({
            ackVersion: serverVersion,
            guid: deltaGuid,
            awpConnectId,
            logicChannelId,
          });
          return;
        }

        const msg =
          typeof payload.message === "string"
            ? redactor.redactString(payload.message)
            : `status=${String(status)} type=${redactor.redactString(payloadType || "unknown")}`;
        fail(
          new CliError(
            "PROTOCOL_ERROR",
            `协同增量提交被拒绝或响应异常：${msg}`,
            {
              endpoint: safeEndpoint,
              wsStatus: status,
              payloadType: redactor.redactString(payloadType || "unknown"),
            },
          ),
          status === undefined || status < 400 || status >= 500,
        );
      }
    });

    socket.addEventListener("error", (event) => {
      if (settled) {
        return;
      }
      const rawMsg =
        "message" in event && typeof event.message === "string"
          ? event.message
          : "WebSocket 传输发生错误";
      fail(
        new CliError(
          "PROTOCOL_ERROR",
          `协同 WebSocket 连接异常：${redactor.redactString(rawMsg)}`,
          { endpoint: safeEndpoint },
        ),
        true,
      );
    });

    socket.addEventListener("close", (event) => {
      if (settled) {
        return;
      }
      const closeCode = event.code;
      const safeReason = redactor.redactString(event.reason || "");
      if (closeCode === 4401 || closeCode === 4403) {
        fail(
          new CliError(
            "AUTH_EXPIRED",
            "协同 WebSocket 连接被服务端鉴权拒绝，请重新执行 dtdoc auth login。",
            { endpoint: safeEndpoint, closeCode },
          ),
          true,
        );
        return;
      }
      fail(
        new CliError(
          "PROTOCOL_ERROR",
          `协同 WebSocket 在收到 ack 前意外断开（code=${closeCode}${safeReason ? `，reason=${safeReason}` : ""}）。`,
          { endpoint: safeEndpoint, closeCode },
        ),
        true,
      );
    });
  });
}
