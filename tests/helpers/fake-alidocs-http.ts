import http from "node:http";
import type { AddressInfo } from "node:net";

/**
 * 内存级 Fake 钉钉文档 HTTP 服务端（测试接缝 1）：
 * 供 auth status 探活测试真实走完 Node.js fetch -> HTTP Header 构造 -> 响应解析全链路。
 */

export interface CapturedRequest {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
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

export interface FakeAlidocsHttpServer {
  baseUrl: string;
  requests: CapturedRequest[];
  setLoginStatusBehavior(behavior: LoginStatusBehavior): void;
  close(): Promise<void>;
}

export async function startFakeAlidocsHttpServer(
  initialBehavior: LoginStatusBehavior = { kind: "valid" },
): Promise<FakeAlidocsHttpServer> {
  let behavior = initialBehavior;
  const requests: CapturedRequest[] = [];

  const server = http.createServer((req, res) => {
    requests.push({
      method: req.method ?? "GET",
      url: req.url ?? "/",
      headers: req.headers,
    });

    if (req.method === "GET" && req.url?.startsWith("/i/api/login/status")) {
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
    requests,
    setLoginStatusBehavior(next) {
      behavior = next;
    },
    close() {
      return new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
    },
  };
}
