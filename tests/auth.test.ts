import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runCli } from "../src/cli/run-cli.js";
import {
  startFakeAlidocsHttpServer,
  type FakeAlidocsHttpServer,
} from "./helpers/fake-alidocs-http.js";

const tempDirs: string[] = [];
const activeServers: FakeAlidocsHttpServer[] = [];

function createTempSessionPath(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dtdoc-auth-test-"));
  tempDirs.push(dir);
  return path.join(dir, "session.json");
}

afterEach(async () => {
  while (activeServers.length > 0) {
    const server = activeServers.pop();
    if (server) {
      await server.close();
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("dtdoc auth 网页会话管理", () => {
  it("当本地会话文件与 DINGTALK_COOKIE 均缺失时，auth status 返回 AUTH_MISSING 且退出码非零", async () => {
    const sessionPath = createTempSessionPath();

    const result = await runCli(["auth", "status"], {
      env: {
        DTDOC_SESSION_PATH: sessionPath,
      },
    });

    expect(result.exitCode).not.toBe(0);
    const parsed = JSON.parse(result.stdout);
    expect(parsed).toMatchObject({
      ok: false,
      command: "auth.status",
      errorCode: "AUTH_MISSING",
    });
    expect(typeof parsed.message).toBe("string");
    expect(parsed.message.length).toBeGreaterThan(0);
  });

  it("auth login 通过可注入 LoginProvider 采集 Cookie，以 0600 权限落盘且不泄露明文凭据", async () => {
    const sessionPath = createTempSessionPath();
    const secretDocAtoken = "DOC_ATOKEN_SUPER_SECRET_VALUE_9876543210";
    const secretXsrf = "XSRF_SECRET_TOKEN_ABCDEF123456";

    const result = await runCli(["auth", "login"], {
      env: {
        DTDOC_SESSION_PATH: sessionPath,
        DTDOC_ALIDOCS_BASE_URL: "https://alidocs.example.test",
      },
      loginProvider: {
        async login(ctx) {
          ctx.onLog?.("正在等待扫码登录...");
          return [
            {
              name: "doc_atoken",
              value: secretDocAtoken,
              domain: ".dingtalk.com",
              path: "/",
              httpOnly: true,
              secure: true,
            },
            {
              name: "XSRF-TOKEN",
              value: secretXsrf,
              domain: "alidocs.dingtalk.com",
              path: "/",
              httpOnly: false,
              secure: true,
            },
          ];
        },
      },
    });

    expect(result.exitCode).toBe(0);
    const parsed = JSON.parse(result.stdout);
    expect(parsed).toMatchObject({
      ok: true,
      command: "auth.login",
      transport: "playwright",
      data: {
        authenticated: true,
        sessionPath,
        cookieCount: 2,
        cookieNames: ["doc_atoken", "XSRF-TOKEN"],
        hasAuthCookie: true,
        hasXsrfToken: true,
      },
    });
    expect(typeof parsed.data.savedAt).toBe("string");

    // 真实校验 0600 文件权限与内容落盘
    const stat = fs.statSync(sessionPath);
    expect(stat.mode & 0o777).toBe(0o600);
    const stored = JSON.parse(fs.readFileSync(sessionPath, "utf8"));
    expect(stored.version).toBe(1);
    expect(stored.cookies).toHaveLength(2);

    // 断言 stdout / stderr 零明文泄露
    expect(result.stdout).not.toContain(secretDocAtoken);
    expect(result.stdout).not.toContain(secretXsrf);
    expect(result.stderr).not.toContain(secretDocAtoken);
    expect(result.stderr).not.toContain(secretXsrf);
  });

  it("auth status 使用本地 0600 会话文件向可配置远端发起 HTTP 探活并返回有效状态", async () => {
    const server = await startFakeAlidocsHttpServer({ kind: "valid" });
    activeServers.push(server);

    const sessionPath = createTempSessionPath();
    const secretDocAtoken = "VALID_DOC_ATOKEN_FILE_SECRET_11223344";
    const secretXsrf = "VALID_XSRF_FILE_SECRET_55667788";

    await runCli(["auth", "login"], {
      env: {
        DTDOC_SESSION_PATH: sessionPath,
        DTDOC_ALIDOCS_BASE_URL: server.baseUrl,
      },
      loginProvider: {
        async login() {
          return [
            { name: "doc_atoken", value: secretDocAtoken },
            { name: "XSRF-TOKEN", value: secretXsrf },
          ];
        },
      },
    });

    const result = await runCli(["auth", "status"], {
      env: {
        DTDOC_SESSION_PATH: sessionPath,
        DTDOC_ALIDOCS_BASE_URL: server.baseUrl,
      },
    });

    expect(result.exitCode).toBe(0);
    const parsed = JSON.parse(result.stdout);
    expect(parsed).toMatchObject({
      ok: true,
      command: "auth.status",
      transport: "http",
      data: {
        authenticated: true,
        source: "file",
        sessionPath,
        cookieCount: 2,
        hasAuthCookie: true,
        hasXsrfToken: true,
      },
    });

    // 验证真实 HTTP 探针发送了正确的 Cookie 与 XSRF Header
    expect(server.requests).toHaveLength(1);
    expect(server.requests[0]?.url).toBe("/i/api/login/status");
    expect(server.requests[0]?.headers.cookie).toContain(
      `doc_atoken=${secretDocAtoken}`,
    );
    expect(server.requests[0]?.headers["x-xsrf-token"]).toBe(secretXsrf);

    // 验证 stdout / stderr 零明文泄露
    expect(result.stdout).not.toContain(secretDocAtoken);
    expect(result.stdout).not.toContain(secretXsrf);
    expect(result.stderr).not.toContain(secretDocAtoken);
    expect(result.stderr).not.toContain(secretXsrf);
  });

  it("本地会话文件缺失时，auth status 支持通过 DINGTALK_COOKIE 环境变量兜底探活且不泄露明文", async () => {
    const server = await startFakeAlidocsHttpServer({ kind: "valid" });
    activeServers.push(server);

    const sessionPath = createTempSessionPath();
    const secretDocAtoken = "ENV_DOC_ATOKEN_BASE64_SECRET==";
    const secretXsrf = "ENV_XSRF_SECRET_TOKEN_998877";
    const rawCookie = `doc_atoken=${secretDocAtoken}; XSRF-TOKEN=${secretXsrf}; account=tester`;

    const result = await runCli(["auth", "status"], {
      env: {
        DTDOC_SESSION_PATH: sessionPath,
        DTDOC_ALIDOCS_BASE_URL: server.baseUrl,
        DINGTALK_COOKIE: rawCookie,
      },
    });

    expect(result.exitCode).toBe(0);
    const parsed = JSON.parse(result.stdout);
    expect(parsed).toMatchObject({
      ok: true,
      command: "auth.status",
      transport: "http",
      data: {
        authenticated: true,
        source: "env",
        cookieCount: 3,
        hasAuthCookie: true,
        hasXsrfToken: true,
      },
    });

    expect(server.requests).toHaveLength(1);
    expect(server.requests[0]?.headers.cookie).toContain(
      `doc_atoken=${secretDocAtoken}`,
    );
    expect(server.requests[0]?.headers["x-xsrf-token"]).toBe(secretXsrf);

    expect(result.stdout).not.toContain(secretDocAtoken);
    expect(result.stdout).not.toContain(secretXsrf);
    expect(result.stderr).not.toContain(secretDocAtoken);
    expect(result.stderr).not.toContain(secretXsrf);
  });

  it("当远端返回 302 跳转登录页、isLogin=false 或 401 时，auth status 均准确返回 AUTH_EXPIRED", async () => {
    const server = await startFakeAlidocsHttpServer({
      kind: "redirect_login",
      location:
        "https://login.dingtalk.com/oauth2/auth?token=REDIRECT_SECRET_TOKEN_777&state=123",
    });
    activeServers.push(server);

    const sessionPath = createTempSessionPath();
    const secretDocAtoken = "EXPIRED_DOC_ATOKEN_SECRET_445566";
    const env = {
      DTDOC_SESSION_PATH: sessionPath,
      DTDOC_ALIDOCS_BASE_URL: server.baseUrl,
      DINGTALK_COOKIE: `doc_atoken=${secretDocAtoken}; XSRF-TOKEN=EXPIRED_XSRF_1122`,
    };

    // 1. 302 重定向登录页
    const redirectRes = await runCli(["auth", "status"], { env });
    expect(redirectRes.exitCode).not.toBe(0);
    const redirectJson = JSON.parse(redirectRes.stdout);
    expect(redirectJson).toMatchObject({
      ok: false,
      command: "auth.status",
      errorCode: "AUTH_EXPIRED",
      details: {
        httpStatus: 302,
        redirectTarget: "https://login.dingtalk.com/oauth2/auth",
      },
    });
    expect(redirectRes.stdout).not.toContain("REDIRECT_SECRET_TOKEN_777");
    expect(redirectRes.stdout).not.toContain(secretDocAtoken);
    expect(redirectRes.stderr).not.toContain(secretDocAtoken);

    // 2. 200 + data.isLogin === false
    server.setLoginStatusBehavior({ kind: "not_logged_in" });
    const notLoginRes = await runCli(["auth", "status"], { env });
    expect(notLoginRes.exitCode).not.toBe(0);
    expect(JSON.parse(notLoginRes.stdout)).toMatchObject({
      ok: false,
      command: "auth.status",
      errorCode: "AUTH_EXPIRED",
    });

    // 3. 401 未认证
    server.setLoginStatusBehavior({ kind: "unauthorized", status: 401 });
    const unauthRes = await runCli(["auth", "status"], { env });
    expect(unauthRes.exitCode).not.toBe(0);
    expect(JSON.parse(unauthRes.stdout)).toMatchObject({
      ok: false,
      command: "auth.status",
      errorCode: "AUTH_EXPIRED",
      details: {
        httpStatus: 401,
      },
    });
  });

  it("auth logout 安全删除本地会话文件且重复执行保持幂等，注销后 auth status 返回 AUTH_MISSING", async () => {
    const sessionPath = createTempSessionPath();

    await runCli(["auth", "login"], {
      env: { DTDOC_SESSION_PATH: sessionPath },
      loginProvider: {
        async login() {
          return [{ name: "doc_atoken", value: "LOGOUT_TEST_SECRET_TOKEN_001" }];
        },
      },
    });
    expect(fs.existsSync(sessionPath)).toBe(true);

    // 首次注销：文件被删除
    const firstLogout = await runCli(["auth", "logout"], {
      env: { DTDOC_SESSION_PATH: sessionPath },
    });
    expect(firstLogout.exitCode).toBe(0);
    expect(JSON.parse(firstLogout.stdout)).toMatchObject({
      ok: true,
      command: "auth.logout",
      data: {
        removed: true,
        sessionPath,
        envFallbackActive: false,
      },
    });
    expect(fs.existsSync(sessionPath)).toBe(false);

    // 重复注销：幂等成功
    const secondLogout = await runCli(["auth", "logout"], {
      env: { DTDOC_SESSION_PATH: sessionPath },
    });
    expect(secondLogout.exitCode).toBe(0);
    expect(JSON.parse(secondLogout.stdout)).toMatchObject({
      ok: true,
      command: "auth.logout",
      data: {
        removed: false,
        sessionPath,
        envFallbackActive: false,
      },
    });

    // 注销后 status 应返回 AUTH_MISSING
    const afterStatus = await runCli(["auth", "status"], {
      env: { DTDOC_SESSION_PATH: sessionPath },
    });
    expect(afterStatus.exitCode).not.toBe(0);
    expect(JSON.parse(afterStatus.stdout)).toMatchObject({
      ok: false,
      command: "auth.status",
      errorCode: "AUTH_MISSING",
    });
  });

  it("全局脱敏护栏在远端回显错误、长片段截断边界与未捕获异常中绝不泄露 Cookie/XSRF/accessToken/WS token", async () => {
    const secretDocAtoken = "DOC_ATOKEN_ECHO_SECRET_AABBCCDD112233";
    const secretXsrf = "XSRF_ECHO_SECRET_EEFF009988";
    const secretAccessToken = "ACCESS_TOKEN_JSON_SECRET_44332211";
    const secretWsToken = "WS_QUERY_SECRET_TOKEN_77889900";

    // 1. 远端 500 回显包含 JSON accessToken、assignment accessToken、Cookie、XSRF 与 WS token
    const server = await startFakeAlidocsHttpServer({
      kind: "error_echo_cookie",
      status: 500,
      accessToken: secretAccessToken,
      wsToken: secretWsToken,
    });
    activeServers.push(server);

    const sessionPath = createTempSessionPath();
    const rawCookie = `doc_atoken=${secretDocAtoken}; XSRF-TOKEN=${secretXsrf}`;

    const errorRes = await runCli(["auth", "status"], {
      env: {
        DTDOC_SESSION_PATH: sessionPath,
        DTDOC_ALIDOCS_BASE_URL: server.baseUrl,
        DINGTALK_COOKIE: rawCookie,
      },
    });

    expect(errorRes.exitCode).not.toBe(0);
    const errorJson = JSON.parse(errorRes.stdout);
    expect(errorJson).toMatchObject({
      ok: false,
      command: "auth.status",
      errorCode: "PROTOCOL_ERROR",
    });

    const combinedOutput = `${errorRes.stdout}\n${errorRes.stderr}`;
    for (const secret of [
      secretDocAtoken,
      secretXsrf,
      secretAccessToken,
      secretWsToken,
      rawCookie,
    ]) {
      expect(combinedOutput).not.toContain(secret);
    }

    // 2. 当凭据跨越 bodySnippet 200 字符截断边界时，也不允许泄露任何明文前缀
    server.setLoginStatusBehavior({
      kind: "error_echo_cookie",
      status: 500,
      accessToken: secretAccessToken,
      wsToken: secretWsToken,
      padPrefixLength: 170,
    });
    const boundaryRes = await runCli(["auth", "status"], {
      env: {
        DTDOC_SESSION_PATH: sessionPath,
        DTDOC_ALIDOCS_BASE_URL: server.baseUrl,
        DINGTALK_COOKIE: rawCookie,
      },
    });
    const boundaryCombined = `${boundaryRes.stdout}\n${boundaryRes.stderr}`;
    expect(boundaryCombined).not.toContain("ACCESS_TOKEN_JSON");
    expect(boundaryCombined).not.toContain(secretDocAtoken.slice(0, 12));

    // 3. 当 LoginProvider 在 onLog 或未捕获异常中携带凭据明文时，stdout/stderr 均完整脱敏
    const crashRes = await runCli(["auth", "login"], {
      env: {
        DTDOC_SESSION_PATH: sessionPath,
        DINGTALK_COOKIE: rawCookie,
      },
      loginProvider: {
        async login(ctx) {
          ctx.onLog?.(
            `debug Cookie: doc_atoken=${secretDocAtoken}; XSRF-TOKEN=${secretXsrf}`,
          );
          throw new Error(
            `unexpected error {"accessToken":"${secretAccessToken}"} ws=wss://collab-ws.dingtalk.com/ws/editing/v3.2?token=${secretWsToken} doc_atoken=${secretDocAtoken}`,
          );
        },
      },
    });

    expect(crashRes.exitCode).not.toBe(0);
    expect(JSON.parse(crashRes.stdout)).toMatchObject({
      ok: false,
      command: "auth.login",
      errorCode: "PROTOCOL_ERROR",
    });
    const crashCombined = `${crashRes.stdout}\n${crashRes.stderr}`;
    for (const secret of [
      secretDocAtoken,
      secretXsrf,
      secretAccessToken,
      secretWsToken,
    ]) {
      expect(crashCombined).not.toContain(secret);
    }

    // 4. auth logout 在存在 DINGTALK_COOKIE 环境变量时返回 envFallbackActive: true 且不泄露明文
    const logoutWithEnv = await runCli(["auth", "logout"], {
      env: {
        DTDOC_SESSION_PATH: sessionPath,
        DINGTALK_COOKIE: rawCookie,
      },
    });
    expect(logoutWithEnv.exitCode).toBe(0);
    expect(JSON.parse(logoutWithEnv.stdout)).toMatchObject({
      ok: true,
      command: "auth.logout",
      data: {
        removed: false,
        sessionPath,
        envFallbackActive: true,
      },
    });
    expect(`${logoutWithEnv.stdout}\n${logoutWithEnv.stderr}`).not.toContain(
      secretDocAtoken,
    );
    expect(`${logoutWithEnv.stdout}\n${logoutWithEnv.stderr}`).not.toContain(
      secretXsrf,
    );
  });

  it("真实钉钉 Cookie 含布尔/语言标志（如 ding_doc_unified_login=true; locale=zh-CN）时，stdout 仍输出合法 JSON 且敏感凭据零泄露", async () => {
    const server = await startFakeAlidocsHttpServer({ kind: "valid" });
    activeServers.push(server);

    const sessionPath = createTempSessionPath();
    const secretDocAtoken = "secret_token_abc123";
    const secretXsrf = "xsrf_secret_xyz";
    const rawCookie = `ding_doc_unified_login=true; locale=zh-CN; doc_atoken=${secretDocAtoken}; XSRF-TOKEN=${secretXsrf}`;

    // 1. DINGTALK_COOKIE 环境变量路径
    const envStatusRes = await runCli(["auth", "status"], {
      env: {
        DTDOC_SESSION_PATH: sessionPath,
        DTDOC_ALIDOCS_BASE_URL: server.baseUrl,
        DINGTALK_COOKIE: rawCookie,
      },
    });

    expect(envStatusRes.exitCode).toBe(0);
    // 关键回归断言：不得把 {"ok":true} 破坏成 {"ok":<REDACTED>}
    expect(envStatusRes.stdout).toContain('"ok":true');
    const envParsed = JSON.parse(envStatusRes.stdout);
    expect(envParsed).toMatchObject({
      ok: true,
      command: "auth.status",
      data: {
        authenticated: true,
        source: "env",
        hasAuthCookie: true,
        hasXsrfToken: true,
      },
    });
    const envCombined = `${envStatusRes.stdout}\n${envStatusRes.stderr}`;
    expect(envCombined).not.toContain(secretDocAtoken);
    expect(envCombined).not.toContain(secretXsrf);
    expect(envCombined).not.toContain(rawCookie);

    // 2. auth login 落盘会话文件 + auth status 读取会话文件路径
    const loginRes = await runCli(["auth", "login"], {
      env: {
        DTDOC_SESSION_PATH: sessionPath,
        DTDOC_ALIDOCS_BASE_URL: server.baseUrl,
      },
      loginProvider: {
        async login() {
          return [
            { name: "ding_doc_unified_login", value: "true" },
            { name: "locale", value: "zh-CN" },
            { name: "doc_atoken", value: secretDocAtoken },
            { name: "XSRF-TOKEN", value: secretXsrf },
          ];
        },
      },
    });

    expect(loginRes.exitCode).toBe(0);
    expect(loginRes.stdout).toContain('"ok":true');
    expect(JSON.parse(loginRes.stdout)).toMatchObject({
      ok: true,
      command: "auth.login",
      data: {
        authenticated: true,
        cookieCount: 4,
      },
    });

    const fileStatusRes = await runCli(["auth", "status"], {
      env: {
        DTDOC_SESSION_PATH: sessionPath,
        DTDOC_ALIDOCS_BASE_URL: server.baseUrl,
      },
    });
    expect(fileStatusRes.exitCode).toBe(0);
    expect(fileStatusRes.stdout).toContain('"ok":true');
    expect(JSON.parse(fileStatusRes.stdout)).toMatchObject({
      ok: true,
      command: "auth.status",
      data: {
        authenticated: true,
        source: "file",
      },
    });

    // 3. 远端错误回显时，敏感凭据与完整 Cookie 头仍必须 100% 脱敏且 stdout 为合法 JSON
    server.setLoginStatusBehavior({
      kind: "error_echo_cookie",
      status: 500,
    });
    const errRes = await runCli(["auth", "status"], {
      env: {
        DTDOC_SESSION_PATH: sessionPath,
        DTDOC_ALIDOCS_BASE_URL: server.baseUrl,
      },
    });
    expect(errRes.exitCode).toBe(6);
    const errParsed = JSON.parse(errRes.stdout);
    expect(errParsed).toMatchObject({
      ok: false,
      command: "auth.status",
      errorCode: "PROTOCOL_ERROR",
    });
    const errCombined = `${errRes.stdout}\n${errRes.stderr}`;
    expect(errCombined).not.toContain(secretDocAtoken);
    expect(errCombined).not.toContain(secretXsrf);
    expect(errCombined).not.toContain(`doc_atoken=${secretDocAtoken}`);
  });

  it("auth login / auth status / auth logout 传入未知参数时统一返回 INVALID_ARGUMENT（退出码 2）", async () => {
    const sessionPath = createTempSessionPath();
    const env = { DTDOC_SESSION_PATH: sessionPath };

    const loginBadFlag = await runCli(["auth", "login", "--unknown-flag"], {
      env,
      loginProvider: {
        async login() {
          throw new Error("should not be called for invalid flags");
        },
      },
    });
    expect(loginBadFlag.exitCode).toBe(2);
    expect(JSON.parse(loginBadFlag.stdout)).toMatchObject({
      ok: false,
      command: "auth.login",
      errorCode: "INVALID_ARGUMENT",
    });

    const statusBadFlag = await runCli(["auth", "status", "--bogus"], { env });
    expect(statusBadFlag.exitCode).toBe(2);
    expect(JSON.parse(statusBadFlag.stdout)).toMatchObject({
      ok: false,
      command: "auth.status",
      errorCode: "INVALID_ARGUMENT",
    });

    const logoutBadFlag = await runCli(["auth", "logout", "--force"], { env });
    expect(logoutBadFlag.exitCode).toBe(2);
    expect(JSON.parse(logoutBadFlag.stdout)).toMatchObject({
      ok: false,
      command: "auth.logout",
      errorCode: "INVALID_ARGUMENT",
    });
  });
});
