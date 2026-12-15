import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { saveWebSession } from "../src/auth/session-store.js";
import { ERROR_EXIT_CODES } from "../src/cli/errors.js";
import { runCli } from "../src/cli/run-cli.js";
import { createDefaultUpdateModeRegistry } from "../src/doc/modes/index.js";
import { SecretRedactor } from "../src/security/redaction.js";
import { runLiveSmoke } from "../src/smoke/live-smoke.js";
import { runLiveWriteSmoke } from "../src/smoke/live-write-smoke.js";
import {
  startFakeAlidocsServer,
  type FakeAlidocsServer,
} from "./helpers/fake-alidocs-server.js";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");
const SMOKE_SCRIPT_PATH = path.join(REPO_ROOT, "scripts", "live-smoke.mjs");
const WRITE_SMOKE_SCRIPT_PATH = path.join(REPO_ROOT, "scripts", "live-smoke-write.mjs");
const PROBE_WEB_RENDER_SCRIPT_PATH = path.join(
  REPO_ROOT,
  "scripts",
  "probe-web-render.mjs",
);

function runNodeScript(
  scriptPath: string,
  args: string[],
  env: NodeJS.ProcessEnv,
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [scriptPath, ...args], {
      cwd: REPO_ROOT,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.once("error", reject);
    child.once("close", (code) => {
      resolve({ status: code, stdout, stderr });
    });
  });
}

function createAdocPackageWithOpaqueBlock() {
  return {
    version: 1,
    type: "application/x-alidocs-package",
    main: "00000000-0000-0000-0000-000000000001",
    parts: {
      "00000000-0000-0000-0000-000000000001": {
        type: "application/x-alidocs-word",
        data: {
          body: [
            "root",
            { sectPr: {} },
            [
              "h1",
              { uuid: "blk-h1-smoke" },
              [
                "span",
                { "data-type": "text" },
                ["span", { "data-type": "leaf" }, "冒烟测试文档标题"],
              ],
            ],
            [
              "p",
              { uuid: "blk-p-smoke" },
              [
                "span",
                { "data-type": "text" },
                ["span", { "data-type": "leaf" }, "正文第一段内容"],
              ],
            ],
            [
              "table",
              { uuid: "blk-table-opaque" },
              [
                "tr",
                {},
                [
                  "td",
                  {},
                  [
                    "p",
                    { uuid: "blk-cell-1" },
                    [
                      "span",
                      { "data-type": "text" },
                      ["span", { "data-type": "leaf" }, "表格单元格"],
                    ],
                  ],
                ],
              ],
            ],
          ],
        },
      },
    },
  };
}

describe("manual live smoke runner (against local FakeAlidocsServer, zero live network)", () => {
  const tempDirs: string[] = [];
  const servers: FakeAlidocsServer[] = [];

  function createTempSessionPath(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dtdoc-smoke-test-"));
    tempDirs.push(dir);
    return path.join(dir, "session.json");
  }

  afterEach(async () => {
    while (servers.length > 0) {
      const server = servers.pop();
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

  it("fails fast with exitCode 2 and zero HTTP requests when no document ref is supplied", async () => {
    const server = await startFakeAlidocsServer({ kind: "valid" });
    servers.push(server);

    const sessionPath = createTempSessionPath();
    const result = await runLiveSmoke([], {
      env: {
        DTDOC_ALIDOCS_BASE_URL: server.baseUrl,
        DTDOC_COLLAB_BASE_URL: server.baseUrl,
        DTDOC_COLLAB_WS_URL: server.wsBaseUrl,
        DTDOC_SESSION_PATH: sessionPath,
      },
    });

    expect(result.exitCode).toBe(2);
    expect(result.report.ok).toBe(false);
    expect(result.report.mutated).toBe(false);
    expect(result.report.errorCode).toBe("INVALID_NODE_REF");
    expect(server.requests).toHaveLength(0);
    expect(server.wsConnections).toHaveLength(0);
  });

  it("prints usage and exits cleanly with code 0 when --help or -h is passed", async () => {
    const server = await startFakeAlidocsServer({ kind: "valid" });
    servers.push(server);

    const sessionPath = createTempSessionPath();
    const env = {
      DTDOC_ALIDOCS_BASE_URL: server.baseUrl,
      DTDOC_COLLAB_BASE_URL: server.baseUrl,
      DTDOC_COLLAB_WS_URL: server.wsBaseUrl,
      DTDOC_SESSION_PATH: sessionPath,
    };

    for (const flag of ["--help", "-h"]) {
      const result = await runLiveSmoke([flag], { env });
      expect(result.exitCode).toBe(0);
      expect(result.report.ok).toBe(true);
      expect(result.report.mutated).toBe(false);
      expect(result.stdout).toContain("smoke:live");
      expect(result.stdout).toContain("DTDOC_SMOKE_DOC");
      expect(server.requests).toHaveLength(0);
      expect(server.wsConnections).toHaveLength(0);
    }
  });

  it("executes full non-mutating checks against FakeAlidocsServer with zero WS traffic and zero secret leakage", async () => {
    const server = await startFakeAlidocsServer({ kind: "valid" });
    servers.push(server);

    const nodeId = "smokeNodeAbc1234";
    const docSecretToken = "SECRET_DOC_ATOKEN_VALUE_9876543210";
    const xsrfSecret = "SECRET_XSRF_TOKEN_VALUE_1122334455";
    const accessSecret = "SECRET_ACCESS_TOKEN_LIVE_SMOKE_55667788";

    server.setDocument({
      nodeId,
      title: "冒烟测试文字文档",
      baseVersion: 5,
      accessToken: accessSecret,
      packageContent: createAdocPackageWithOpaqueBlock(),
    });

    const sessionPath = createTempSessionPath();
    saveWebSession(
      sessionPath,
      [
        {
          name: "doc_atoken",
          value: docSecretToken,
          domain: ".dingtalk.com",
          path: "/",
          httpOnly: true,
          secure: true,
        },
        {
          name: "XSRF-TOKEN",
          value: xsrfSecret,
          domain: "alidocs.dingtalk.com",
          path: "/",
          httpOnly: false,
          secure: true,
        },
      ],
      server.baseUrl,
      new SecretRedactor(),
    );

    const docUrl = `https://alidocs.dingtalk.com/i/nodes/${nodeId}?utm_source=smoke`;
    const result = await runLiveSmoke([docUrl], {
      env: {
        DTDOC_ALIDOCS_BASE_URL: server.baseUrl,
        DTDOC_COLLAB_BASE_URL: server.baseUrl,
        DTDOC_COLLAB_WS_URL: server.wsBaseUrl,
        DTDOC_SESSION_PATH: sessionPath,
      },
    });

    expect(result.exitCode).toBe(0);
    expect(result.report.ok).toBe(true);
    expect(result.report.mutated).toBe(false);
    expect(result.report.secretLeakDetected).toBe(false);
    expect(result.report.nodeId).toBe(nodeId);
    expect(result.report.title).toBe("冒烟测试文字文档");
    expect(result.report.revision).toBe(5);
    expect(result.report.blockCount).toBe(3);
    expect(result.report.opaqueBlockCount).toBe(1);
    expect(result.report.hasOpaqueBlocks).toBe(true);

    expect(result.report.steps.map((s) => s.name)).toEqual([
      "auth.status",
      "doc.read.withIds",
      "doc.read.json",
      "doc.update.append.dryRun",
      "doc.update.overwrite.dryRun",
    ]);
    for (const step of result.report.steps) {
      expect(step.ok).toBe(true);
      expect(step.transport).toBe("http");
    }

    // 严格只读与 dry-run：零 WebSocket 建连，文档修订版本未变更
    expect(server.wsConnections).toHaveLength(0);
    expect(server.getCurrentRevision(nodeId)).toBe(5);

    // 零凭据泄露校验
    const combinedOutput = `${result.stdout}\n${result.stderr}`;
    expect(combinedOutput).not.toContain(docSecretToken);
    expect(combinedOutput).not.toContain(xsrfSecret);
    expect(combinedOutput).not.toContain(accessSecret);
  });

  it("fails fast at auth.status when session is expired (AUTH_EXPIRED)", async () => {
    const server = await startFakeAlidocsServer({ kind: "not_logged_in" });
    servers.push(server);

    const sessionPath = createTempSessionPath();
    const result = await runLiveSmoke(["smokeNodeExpired1"], {
      env: {
        DTDOC_ALIDOCS_BASE_URL: server.baseUrl,
        DTDOC_COLLAB_BASE_URL: server.baseUrl,
        DTDOC_COLLAB_WS_URL: server.wsBaseUrl,
        DTDOC_SESSION_PATH: sessionPath,
        DINGTALK_COOKIE:
          "doc_atoken=EXPIRED_TOKEN_SECRET_XYZ; XSRF-TOKEN=XSRF_EXPIRED_999",
      },
    });

    expect(result.exitCode).toBe(3);
    expect(result.report.ok).toBe(false);
    expect(result.report.mutated).toBe(false);
    expect(result.report.errorCode).toBe("AUTH_EXPIRED");
    expect(result.report.steps).toHaveLength(1);
    expect(result.report.steps[0]?.name).toBe("auth.status");
    expect(result.report.steps[0]?.ok).toBe(false);
    expect(server.wsConnections).toHaveLength(0);
    expect(`${result.stdout}\n${result.stderr}`).not.toContain(
      "EXPIRED_TOKEN_SECRET_XYZ",
    );
  });

  it("fails fast at doc.read.withIds for non-adoc document nodes (UNSUPPORTED_CONTENT_TYPE)", async () => {
    const server = await startFakeAlidocsServer({ kind: "valid" });
    servers.push(server);

    const nodeId = "sheetNodeAxls99";
    server.setDocument({
      nodeId,
      title: "预算表",
      fileMetaType: 1,
      packageContent: {
        version: 1,
        type: "application/x-alidocs-package",
        main: "sheet-1",
        parts: {
          "sheet-1": {
            type: "application/x-alidocs-sheet",
            data: {},
          },
        },
      },
    });

    const sessionPath = createTempSessionPath();
    const result = await runLiveSmoke([nodeId], {
      env: {
        DTDOC_ALIDOCS_BASE_URL: server.baseUrl,
        DTDOC_COLLAB_BASE_URL: server.baseUrl,
        DTDOC_COLLAB_WS_URL: server.wsBaseUrl,
        DTDOC_SESSION_PATH: sessionPath,
        DINGTALK_COOKIE: "doc_atoken=VALID_SHEET_TOKEN_888; XSRF-TOKEN=XSRF_SHEET_777",
      },
    });

    expect(result.exitCode).toBe(5);
    expect(result.report.ok).toBe(false);
    expect(result.report.mutated).toBe(false);
    expect(result.report.errorCode).toBe("UNSUPPORTED_CONTENT_TYPE");
    expect(result.report.steps.map((s) => s.name)).toEqual([
      "auth.status",
      "doc.read.withIds",
    ]);
    expect(result.report.steps[0]?.ok).toBe(true);
    expect(result.report.steps[1]?.ok).toBe(false);
    expect(server.wsConnections).toHaveLength(0);
  });

  it("supports DTDOC_SMOKE_DOC + DINGTALK_COOKIE env fallback and --skip-overwrite-dry-run", async () => {
    const server = await startFakeAlidocsServer({ kind: "valid" });
    servers.push(server);

    const nodeId = "envFallbackDoc77";
    const envCookieSecret = "ENV_DOC_ATOKEN_SECRET_445566";
    server.setDocument({
      nodeId,
      title: "环境变量冒烟文档",
      baseVersion: 2,
      packageContent: createAdocPackageWithOpaqueBlock(),
    });

    const sessionPath = createTempSessionPath();
    const result = await runLiveSmoke(["--skip-overwrite-dry-run"], {
      env: {
        DTDOC_ALIDOCS_BASE_URL: server.baseUrl,
        DTDOC_COLLAB_BASE_URL: server.baseUrl,
        DTDOC_COLLAB_WS_URL: server.wsBaseUrl,
        DTDOC_SESSION_PATH: sessionPath,
        DTDOC_SMOKE_DOC: nodeId,
        DINGTALK_COOKIE: `doc_atoken=${envCookieSecret}; XSRF-TOKEN=ENV_XSRF_445566`,
      },
    });

    expect(result.exitCode).toBe(0);
    expect(result.report.ok).toBe(true);
    expect(result.report.mutated).toBe(false);
    expect(result.report.steps.map((s) => s.name)).toEqual([
      "auth.status",
      "doc.read.withIds",
      "doc.read.json",
      "doc.update.append.dryRun",
    ]);
    expect(server.wsConnections).toHaveLength(0);
    expect(`${result.stdout}\n${result.stderr}`).not.toContain(envCookieSecret);
  });

  it("handles boolean/locale cookies (ding_doc_unified_login=true; locale=zh-CN) without corrupting JSON stdout or false-positive leak detection", async () => {
    const server = await startFakeAlidocsServer({ kind: "valid" });
    servers.push(server);

    const nodeId = "smokeBoolCookie01";
    const secretDocAtoken = "secret_token_abc123";
    const secretXsrf = "xsrf_secret_xyz";
    const rawCookie = `ding_doc_unified_login=true; locale=zh-CN; doc_atoken=${secretDocAtoken}; XSRF-TOKEN=${secretXsrf}`;

    server.setDocument({
      nodeId,
      title: "国际化文档 zh-CN 验证",
      baseVersion: 4,
      packageContent: createAdocPackageWithOpaqueBlock(),
    });

    const sessionPath = createTempSessionPath();
    const result = await runLiveSmoke([nodeId], {
      env: {
        DTDOC_ALIDOCS_BASE_URL: server.baseUrl,
        DTDOC_COLLAB_BASE_URL: server.baseUrl,
        DTDOC_COLLAB_WS_URL: server.wsBaseUrl,
        DTDOC_SESSION_PATH: sessionPath,
        DINGTALK_COOKIE: rawCookie,
      },
    });

    expect(result.exitCode).toBe(0);
    const parsed = JSON.parse(result.stdout) as {
      ok: boolean;
      mutated: boolean;
      secretLeakDetected: boolean;
      title: string;
    };
    expect(parsed.ok).toBe(true);
    expect(parsed.mutated).toBe(false);
    expect(parsed.secretLeakDetected).toBe(false);
    expect(parsed.title).toBe("国际化文档 zh-CN 验证");

    const combined = `${result.stdout}\n${result.stderr}`;
    expect(combined).not.toContain(secretDocAtoken);
    expect(combined).not.toContain(secretXsrf);
    expect(combined).not.toContain(rawCookie);
  });

  it("standalone scripts/live-smoke.mjs runs end-to-end as a subprocess and package.json isolates smoke:live from npm test", async () => {
    expect(fs.existsSync(SMOKE_SCRIPT_PATH)).toBe(true);

    const pkgJson = JSON.parse(
      fs.readFileSync(path.join(REPO_ROOT, "package.json"), "utf8"),
    ) as { scripts?: Record<string, string> };
    expect(pkgJson.scripts?.["smoke:live"]).toContain("scripts/live-smoke.mjs");
    expect(pkgJson.scripts?.test).not.toContain("smoke");

    const tscPath = path.join(
      REPO_ROOT,
      "node_modules",
      "typescript",
      "bin",
      "tsc",
    );
    execFileSync(process.execPath, [tscPath, "-p", "tsconfig.json"], {
      cwd: REPO_ROOT,
      stdio: "pipe",
    });

    const server = await startFakeAlidocsServer({ kind: "valid" });
    servers.push(server);

    const nodeId = "subprocessSmokeNode1";
    const subSecret = "SUBPROCESS_SMOKE_TOKEN_123456";
    server.setDocument({
      nodeId,
      title: "子进程冒烟测试文档",
      baseVersion: 3,
      packageContent: createAdocPackageWithOpaqueBlock(),
    });

    const sessionPath = createTempSessionPath();
    const proc = await runNodeScript(SMOKE_SCRIPT_PATH, [nodeId], {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      DTDOC_ALIDOCS_BASE_URL: server.baseUrl,
      DTDOC_COLLAB_BASE_URL: server.baseUrl,
      DTDOC_COLLAB_WS_URL: server.wsBaseUrl,
      DTDOC_SESSION_PATH: sessionPath,
      DINGTALK_COOKIE: `doc_atoken=${subSecret}; XSRF-TOKEN=SUB_XSRF_123456`,
    });

    expect(proc.status).toBe(0);
    const parsed = JSON.parse(proc.stdout) as {
      ok: boolean;
      mutated: boolean;
      nodeId: string;
      revision: number;
      steps: Array<{ name: string; ok: boolean; transport: string }>;
    };
    expect(parsed.ok).toBe(true);
    expect(parsed.mutated).toBe(false);
    expect(parsed.nodeId).toBe(nodeId);
    expect(parsed.revision).toBe(3);
    expect(parsed.steps).toHaveLength(5);
    expect(server.wsConnections).toHaveLength(0);
    expect(`${proc.stdout}\n${proc.stderr}`).not.toContain(subSecret);
  });
});

function createSimpleAdocPackageWithoutOpaqueBlocks() {
  return {
    version: 1,
    type: "application/x-alidocs-package",
    main: "00000000-0000-0000-0000-000000000001",
    parts: {
      "00000000-0000-0000-0000-000000000001": {
        type: "application/x-alidocs-word",
        data: {
          body: [
            "root",
            { sectPr: {} },
            [
              "h1",
              { uuid: "blk-h1-write-smoke" },
              [
                "span",
                { "data-type": "text" },
                ["span", { "data-type": "leaf" }, "沙盒原始一级标题"],
              ],
            ],
            [
              "p",
              { uuid: "blk-p-write-smoke" },
              [
                "span",
                { "data-type": "text" },
                ["span", { "data-type": "leaf" }, "沙盒原始正文段落"],
              ],
            ],
          ],
        },
      },
    },
  };
}

describe("manual live write smoke runner (doc rename roundtrip + body compaction against FakeAlidocsServer)", () => {
  const tempDirs: string[] = [];
  const servers: FakeAlidocsServer[] = [];

  function createTempSessionPath(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dtdoc-write-smoke-test-"));
    tempDirs.push(dir);
    return path.join(dir, "session.json");
  }

  afterEach(async () => {
    while (servers.length > 0) {
      const server = servers.pop();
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

  it("completes doc rename roundtrip (dry-run -> rename -> body compaction -> restore body & original title) with zero secret leaks", async () => {
    const server = await startFakeAlidocsServer({ kind: "valid" });
    servers.push(server);

    const nodeId = "nodeWriteSmokeRoundtrip01";
    const originalTitle = "沙盒回归原文档标题";
    const docSecretToken = "SECRET_WRITE_SMOKE_ATOKEN_123456";
    const xsrfSecret = "SECRET_WRITE_SMOKE_XSRF_654321";
    const accessSecret = "SECRET_WRITE_SMOKE_ACCESS_999888";

    server.setDocument({
      nodeId,
      title: originalTitle,
      baseVersion: 10,
      accessToken: accessSecret,
      packageContent: createSimpleAdocPackageWithoutOpaqueBlocks(),
    });

    const sessionPath = createTempSessionPath();
    const result = await runLiveWriteSmoke([nodeId, "--allow-write"], {
      env: {
        DTDOC_ALIDOCS_BASE_URL: server.baseUrl,
        DTDOC_COLLAB_BASE_URL: server.baseUrl,
        DTDOC_COLLAB_WS_URL: server.wsBaseUrl,
        DTDOC_SESSION_PATH: sessionPath,
        DINGTALK_COOKIE: `doc_atoken=${docSecretToken}; XSRF-TOKEN=${xsrfSecret}`,
      },
      pollIntervalMs: 0,
    });

    expect(result.exitCode).toBe(0);
    expect(result.report.ok).toBe(true);
    expect(result.report.secretLeakDetected).toBe(false);
    expect(result.report.compacted).toBe(true);
    expect(result.report.restored).toBe(true);

    // 验证 doc rename 闭环摘要
    expect(result.report.rename).toBeDefined();
    expect(result.report.rename?.originalTitle).toBe(originalTitle);
    expect(result.report.rename?.tempTitle).not.toBe(originalTitle);
    expect(result.report.rename?.tempTitle.length).toBeLessThanOrEqual(255);
    expect(result.report.rename?.dryRunOk).toBe(true);
    expect(result.report.rename?.applied).toBe(true);
    expect(result.report.rename?.verified).toBe(true);
    expect(result.report.rename?.restored).toBe(true);
    expect(result.report.rename?.restoreVerified).toBe(true);

    // 确认服务端确实收到两次 PUT /core/api/document/rename（改临时名 + 恢复原名）且最终还原为原标题
    const renameRequests = server.requests.filter(
      (r) => r.method === "PUT" && r.url === "/core/api/document/rename",
    );
    expect(renameRequests).toHaveLength(2);
    expect(JSON.parse(renameRequests[0]?.body ?? "{}")).toEqual({
      name: result.report.rename?.tempTitle,
    });
    expect(JSON.parse(renameRequests[1]?.body ?? "{}")).toEqual({
      name: originalTitle,
    });
    expect(server.getDocument(nodeId)?.title).toBe(originalTitle);

    // 零凭据泄露校验
    const combinedOutput = `${result.stdout}\n${result.stderr}`;
    expect(combinedOutput).not.toContain(docSecretToken);
    expect(combinedOutput).not.toContain(xsrfSecret);
    expect(combinedOutput).not.toContain(accessSecret);
  });

  it("automatically restores original title in finally when body overwrite fails mid-way after doc rename succeeds", async () => {
    const server = await startFakeAlidocsServer({ kind: "valid" });
    servers.push(server);

    const nodeId = "nodeWriteSmokeMidFail02";
    const originalTitle = "沙盒中途异常还原验证标题";
    server.setDocument({
      nodeId,
      title: originalTitle,
      baseVersion: 12,
      packageContent: createSimpleAdocPackageWithoutOpaqueBlocks(),
    });
    // 注入正文覆写阶段 WS delta 失败，验证改名成功后的 finally 无条件还原
    server.setWsBehavior({
      kind: "delta_error",
      status: 500,
      message: "simulated overwrite ws failure",
    });

    const sessionPath = createTempSessionPath();
    const result = await runLiveWriteSmoke([nodeId, "--allow-write"], {
      env: {
        DTDOC_ALIDOCS_BASE_URL: server.baseUrl,
        DTDOC_COLLAB_BASE_URL: server.baseUrl,
        DTDOC_COLLAB_WS_URL: server.wsBaseUrl,
        DTDOC_SESSION_PATH: sessionPath,
        DINGTALK_COOKIE: "doc_atoken=MID_FAIL_SECRET_123456; XSRF-TOKEN=MID_XSRF_654321",
      },
      pollIntervalMs: 0,
    });

    expect(result.exitCode).not.toBe(0);
    expect(result.report.ok).toBe(false);
    expect(result.report.secretLeakDetected).toBe(false);
    expect(result.report.rename?.dryRunOk).toBe(true);
    expect(result.report.rename?.applied).toBe(true);
    expect(result.report.rename?.verified).toBe(true);
    expect(result.report.rename?.restored).toBe(true);
    expect(result.report.rename?.restoreVerified).toBe(true);
    expect(server.getDocument(nodeId)?.title).toBe(originalTitle);

    const renameRequests = server.requests.filter(
      (r) => r.method === "PUT" && r.url === "/core/api/document/rename",
    );
    expect(renameRequests).toHaveLength(2);
    expect(JSON.parse(renameRequests[1]?.body ?? "{}")).toEqual({
      name: originalTitle,
    });
    expect(`${result.stdout}\n${result.stderr}`).not.toContain(
      "MID_FAIL_SECRET_123456",
    );
  });

  it("handles near-255-char original titles safely and restores original title even with --no-restore and .env.local fallback", async () => {
    const server = await startFakeAlidocsServer({ kind: "valid" });
    servers.push(server);

    const nodeId = "nodeWriteSmokeMaxLen03";
    const originalTitle = "标".repeat(255);
    server.setDocument({
      nodeId,
      title: originalTitle,
      baseVersion: 3,
      packageContent: createSimpleAdocPackageWithoutOpaqueBlocks(),
    });

    const sessionPath = createTempSessionPath();
    const fakeRepoRoot = fs.mkdtempSync(
      path.join(os.tmpdir(), "dtdoc-write-smoke-env-"),
    );
    tempDirs.push(fakeRepoRoot);
    fs.writeFileSync(
      path.join(fakeRepoRoot, ".env.local"),
      `# local sandbox config\nDTDOC_SMOKE_DOC="${nodeId}"\n`,
      "utf8",
    );

    const result = await runLiveWriteSmoke(["--allow-write", "--no-restore"], {
      env: {
        DTDOC_ALIDOCS_BASE_URL: server.baseUrl,
        DTDOC_COLLAB_BASE_URL: server.baseUrl,
        DTDOC_COLLAB_WS_URL: server.wsBaseUrl,
        DTDOC_SESSION_PATH: sessionPath,
        DINGTALK_COOKIE: "doc_atoken=MAXLEN_SECRET_987654; XSRF-TOKEN=MAXLEN_XSRF_123456",
      },
      repoRoot: fakeRepoRoot,
      pollIntervalMs: 0,
    });

    expect(result.exitCode).toBe(0);
    expect(result.report.ok).toBe(true);
    expect(result.report.restored).toBe(false);
    expect(result.report.rename?.tempTitle.length).toBeLessThanOrEqual(255);
    expect(result.report.rename?.tempTitle).not.toBe(originalTitle);
    expect(result.report.rename?.restored).toBe(true);
    expect(result.report.rename?.restoreVerified).toBe(true);
    expect(server.getDocument(nodeId)?.title).toBe(originalTitle);
  });

  it("handles --prefixed originalTitle through dry-run, temp rename, body compaction, and finally restoration", async () => {
    const server = await startFakeAlidocsServer({ kind: "valid" });
    servers.push(server);

    const nodeId = "nodeWriteSmokeDoubleDash04";
    const originalTitle = "--draft 沙盒文档";
    const docSecretToken = "SECRET_DOUBLE_DASH_ATOKEN_123456";
    const xsrfSecret = "SECRET_DOUBLE_DASH_XSRF_654321";

    server.setDocument({
      nodeId,
      title: originalTitle,
      baseVersion: 5,
      packageContent: createSimpleAdocPackageWithoutOpaqueBlocks(),
    });

    const sessionPath = createTempSessionPath();
    const result = await runLiveWriteSmoke([nodeId, "--allow-write"], {
      env: {
        DTDOC_ALIDOCS_BASE_URL: server.baseUrl,
        DTDOC_COLLAB_BASE_URL: server.baseUrl,
        DTDOC_COLLAB_WS_URL: server.wsBaseUrl,
        DTDOC_SESSION_PATH: sessionPath,
        DINGTALK_COOKIE: `doc_atoken=${docSecretToken}; XSRF-TOKEN=${xsrfSecret}`,
      },
      pollIntervalMs: 0,
    });

    expect(result.exitCode).toBe(0);
    expect(result.report.ok).toBe(true);
    expect(result.report.secretLeakDetected).toBe(false);
    expect(result.report.compacted).toBe(true);
    expect(result.report.restored).toBe(true);
    expect(result.report.rename?.originalTitle).toBe(originalTitle);
    expect(result.report.rename?.tempTitle.startsWith("--draft 沙盒文档")).toBe(
      true,
    );
    expect(result.report.rename?.tempTitle).not.toBe(originalTitle);
    expect(result.report.rename?.dryRunOk).toBe(true);
    expect(result.report.rename?.applied).toBe(true);
    expect(result.report.rename?.verified).toBe(true);
    expect(result.report.rename?.restored).toBe(true);
    expect(result.report.rename?.restoreVerified).toBe(true);
    expect(server.getDocument(nodeId)?.title).toBe(originalTitle);

    const renameRequests = server.requests.filter(
      (r) => r.method === "PUT" && r.url === "/core/api/document/rename",
    );
    expect(renameRequests).toHaveLength(2);
    expect(JSON.parse(renameRequests[0]?.body ?? "{}")).toEqual({
      name: result.report.rename?.tempTitle,
    });
    expect(JSON.parse(renameRequests[1]?.body ?? "{}")).toEqual({
      name: originalTitle,
    });
    expect(`${result.stdout}\n${result.stderr}`).not.toContain(docSecretToken);
    expect(`${result.stdout}\n${result.stderr}`).not.toContain(xsrfSecret);
  });

  it("fails fast with exitCode 2 and zero HTTP requests when --allow-write is omitted", async () => {
    const server = await startFakeAlidocsServer({ kind: "valid" });
    servers.push(server);

    const sessionPath = createTempSessionPath();
    const result = await runLiveWriteSmoke(["nodeNoAllowWrite01"], {
      env: {
        DTDOC_ALIDOCS_BASE_URL: server.baseUrl,
        DTDOC_COLLAB_BASE_URL: server.baseUrl,
        DTDOC_COLLAB_WS_URL: server.wsBaseUrl,
        DTDOC_SESSION_PATH: sessionPath,
      },
    });

    expect(result.exitCode).toBe(2);
    expect(result.report.ok).toBe(false);
    expect(server.requests).toHaveLength(0);
    expect(server.wsConnections).toHaveLength(0);
  });

  it("records mismatch and exits non-zero when finally title restoration fails", async () => {
    const server = await startFakeAlidocsServer({ kind: "valid" });
    servers.push(server);

    const nodeId = "nodeWriteSmokeRestoreFail04";
    const originalTitle = "沙盒还原失败检测标题";
    server.setDocument({
      nodeId,
      title: originalTitle,
      baseVersion: 4,
      packageContent: createSimpleAdocPackageWithoutOpaqueBlocks(),
    });

    let renamePutCount = 0;
    const wrappedFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const method = (init?.method ?? "GET").toUpperCase();
      if (method === "PUT" && url.endsWith("/core/api/document/rename")) {
        renamePutCount += 1;
        if (renamePutCount === 2) {
          return new Response(
            JSON.stringify({
              isSuccess: false,
              status: 500,
              errorCode: "500",
              errorMsg: "simulated restore rename failure",
            }),
            { status: 500, headers: { "content-type": "application/json" } },
          );
        }
      }
      return fetch(input, init);
    };

    const sessionPath = createTempSessionPath();
    const result = await runLiveWriteSmoke([nodeId, "--allow-write"], {
      env: {
        DTDOC_ALIDOCS_BASE_URL: server.baseUrl,
        DTDOC_COLLAB_BASE_URL: server.baseUrl,
        DTDOC_COLLAB_WS_URL: server.wsBaseUrl,
        DTDOC_SESSION_PATH: sessionPath,
        DINGTALK_COOKIE: "doc_atoken=RESTORE_FAIL_SECRET_111; XSRF-TOKEN=RESTORE_FAIL_XSRF_222",
      },
      fetchImpl: wrappedFetch,
      pollIntervalMs: 0,
    });

    expect(result.exitCode).not.toBe(0);
    expect(result.report.ok).toBe(false);
    expect(result.report.rename?.applied).toBe(true);
    expect(result.report.rename?.verified).toBe(true);
    expect(result.report.rename?.restored).toBe(false);
    expect(result.report.rename?.restoreVerified).toBe(false);
    expect(result.report.rename?.restoreError).toBeTruthy();
    expect(result.report.mismatches?.some((m) => m.includes("恢复原文档标题"))).toBe(true);
  });

  it("standalone scripts/live-smoke-write.mjs runs end-to-end as a subprocess and package.json isolates smoke:live:write from npm test", async () => {
    expect(fs.existsSync(WRITE_SMOKE_SCRIPT_PATH)).toBe(true);

    const pkgJson = JSON.parse(
      fs.readFileSync(path.join(REPO_ROOT, "package.json"), "utf8"),
    ) as { scripts?: Record<string, string> };
    expect(pkgJson.scripts?.["smoke:live:write"]).toContain(
      "scripts/live-smoke-write.mjs",
    );
    expect(pkgJson.scripts?.test).not.toContain("smoke");

    const tscPath = path.join(
      REPO_ROOT,
      "node_modules",
      "typescript",
      "bin",
      "tsc",
    );
    execFileSync(process.execPath, [tscPath, "-p", "tsconfig.json"], {
      cwd: REPO_ROOT,
      stdio: "pipe",
    });

    const server = await startFakeAlidocsServer({ kind: "valid" });
    servers.push(server);

    const nodeId = "nodeWriteSubproc05";
    const originalTitle = "子进程写冒烟原标题";
    const subSecret = "SUBPROCESS_WRITE_SMOKE_TOKEN_987654";
    server.setDocument({
      nodeId,
      title: originalTitle,
      baseVersion: 6,
      packageContent: createSimpleAdocPackageWithoutOpaqueBlocks(),
    });

    const sessionPath = createTempSessionPath();
    const proc = await runNodeScript(
      WRITE_SMOKE_SCRIPT_PATH,
      [nodeId, "--allow-write"],
      {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        DTDOC_ALIDOCS_BASE_URL: server.baseUrl,
        DTDOC_COLLAB_BASE_URL: server.baseUrl,
        DTDOC_COLLAB_WS_URL: server.wsBaseUrl,
        DTDOC_SESSION_PATH: sessionPath,
        DINGTALK_COOKIE: `doc_atoken=${subSecret}; XSRF-TOKEN=SUB_WRITE_XSRF_123456`,
      },
    );

    expect(proc.status).toBe(0);
    const parsed = JSON.parse(proc.stdout) as {
      ok: boolean;
      compacted: boolean;
      restored: boolean;
      rename: {
        originalTitle: string;
        tempTitle: string;
        dryRunOk: boolean;
        applied: boolean;
        verified: boolean;
        restored: boolean;
        restoreVerified: boolean;
      };
    };
    expect(parsed.ok).toBe(true);
    expect(parsed.compacted).toBe(true);
    expect(parsed.restored).toBe(true);
    expect(parsed.rename.originalTitle).toBe(originalTitle);
    expect(parsed.rename.dryRunOk).toBe(true);
    expect(parsed.rename.applied).toBe(true);
    expect(parsed.rename.verified).toBe(true);
    expect(parsed.rename.restored).toBe(true);
    expect(parsed.rename.restoreVerified).toBe(true);
    expect(server.getDocument(nodeId)?.title).toBe(originalTitle);
    expect(`${proc.stdout}\n${proc.stderr}`).not.toContain(subSecret);
  });

  it("rejects unknown --suite values fast with exitCode 2 and zero HTTP/WS calls, and documents --suite in --help", async () => {
    const server = await startFakeAlidocsServer({ kind: "valid" });
    servers.push(server);

    const sessionPath = createTempSessionPath();
    const env = {
      DTDOC_ALIDOCS_BASE_URL: server.baseUrl,
      DTDOC_COLLAB_BASE_URL: server.baseUrl,
      DTDOC_COLLAB_WS_URL: server.wsBaseUrl,
      DTDOC_SESSION_PATH: sessionPath,
    };

    const helpRes = await runLiveWriteSmoke(["--help"], { env });
    expect(helpRes.exitCode).toBe(0);
    expect(helpRes.stdout).toContain("--suite");
    expect(helpRes.stdout).toContain("table-style");
    expect(helpRes.stdout).toContain("table-merge");
    expect(helpRes.stdout).toContain("inline");

    const invalidRes = await runLiveWriteSmoke(
      ["nodeInvalidSuite01", "--allow-write", "--suite", "core,bogus"],
      { env },
    );
    expect(invalidRes.exitCode).toBe(2);
    expect(invalidRes.report.ok).toBe(false);
    expect(invalidRes.report.errorCode).toBe("INVALID_ARGUMENT");
    expect(server.requests).toHaveLength(0);
    expect(server.wsConnections).toHaveLength(0);
  });

  it("runs --suite table-style compaction regression (set + clear + finally cleanup) without overwriting existing opaque blocks", async () => {
    const server = await startFakeAlidocsServer({ kind: "valid" });
    servers.push(server);

    const nodeId = "nodeWriteSmokeTableStyle06";
    const originalTitle = "含保留块的表格着色沙盒";
    server.setDocument({
      nodeId,
      title: originalTitle,
      baseVersion: 8,
      packageContent: createAdocPackageWithOpaqueBlock(),
    });

    const sessionPath = createTempSessionPath();
    const result = await runLiveWriteSmoke(
      [nodeId, "--allow-write", "--suite", "table-style"],
      {
        env: {
          DTDOC_ALIDOCS_BASE_URL: server.baseUrl,
          DTDOC_COLLAB_BASE_URL: server.baseUrl,
          DTDOC_COLLAB_WS_URL: server.wsBaseUrl,
          DTDOC_SESSION_PATH: sessionPath,
          DINGTALK_COOKIE:
            "doc_atoken=TABLE_STYLE_SMOKE_SECRET_123; XSRF-TOKEN=TABLE_STYLE_SMOKE_XSRF_456",
        },
        pollIntervalMs: 0,
      },
    );

    expect(result.exitCode, result.stdout).toBe(0);
    expect(result.report.ok).toBe(true);
    expect(result.report.secretLeakDetected).toBe(false);
    expect(result.report.suites).toEqual(["table-style"]);
    expect(result.report.suiteResults?.["table-style"]).toMatchObject({
      ok: true,
      compacted: true,
      cleanedUp: true,
      appliedDeltaCount: 0,
    });
    expect(result.report.rename).toBeUndefined();

    // 不触发 doc rename，不破坏原有 3 个块（含保留块）
    const renameRequests = server.requests.filter(
      (r) => r.method === "PUT" && r.url === "/core/api/document/rename",
    );
    expect(renameRequests).toHaveLength(0);
    const docAfter = server.getDocument(nodeId);
    expect(docAfter?.title).toBe(originalTitle);
    const bodyAfter = (
      docAfter!.packageContent as {
        parts: Record<string, { data: { body: unknown[] } }>;
      }
    ).parts["00000000-0000-0000-0000-000000000001"]!.data.body;
    // root + attrs + 原有 3 个块，临时探针表格已在 finally 中清理干净
    expect(bodyAfter.slice(2)).toHaveLength(3);
    expect(`${result.stdout}\n${result.stderr}`).not.toContain(
      "TABLE_STYLE_SMOKE_SECRET_123",
    );
  });

  it("runs --suite table-merge compaction regression (batch merge, concat, keep-top-left, split->merge reorg, full split to simple table & finally cleanup) without overwriting existing opaque blocks", async () => {
    const server = await startFakeAlidocsServer({ kind: "valid" });
    servers.push(server);

    const nodeId = "nodeWriteSmokeTableMerge07";
    const originalTitle = "含保留块的表格合并沙盒";
    const initialPkg = createAdocPackageWithOpaqueBlock();
    const initialBodyBlocks = structuredClone(
      (
        initialPkg as {
          parts: Record<string, { data: { body: unknown[] } }>;
        }
      ).parts["00000000-0000-0000-0000-000000000001"]!.data.body.slice(2),
    );
    server.setDocument({
      nodeId,
      title: originalTitle,
      baseVersion: 12,
      packageContent: initialPkg,
    });

    const sessionPath = createTempSessionPath();
    const result = await runLiveWriteSmoke(
      [nodeId, "--allow-write", "--suite", "table-merge"],
      {
        env: {
          DTDOC_ALIDOCS_BASE_URL: server.baseUrl,
          DTDOC_COLLAB_BASE_URL: server.baseUrl,
          DTDOC_COLLAB_WS_URL: server.wsBaseUrl,
          DTDOC_SESSION_PATH: sessionPath,
          DINGTALK_COOKIE:
            "doc_atoken=TABLE_MERGE_SMOKE_SECRET_123; XSRF-TOKEN=TABLE_MERGE_SMOKE_XSRF_456",
        },
        pollIntervalMs: 0,
      },
    );

    expect(result.exitCode, result.stdout).toBe(0);
    expect(result.report.ok).toBe(true);
    expect(result.report.secretLeakDetected).toBe(false);
    expect(result.report.suites).toEqual(["table-merge"]);
    const mergeSuite = result.report.suiteResults?.["table-merge"];
    expect(mergeSuite).toMatchObject({
      ok: true,
      compacted: true,
      cleanedUp: true,
      appliedDeltaCount: 0,
    });
    expect(mergeSuite?.baseVersion).toBe(mergeSuite?.revision);
    expect(result.report.rename).toBeUndefined();

    // 不触发 doc rename，原有 3 个块（含保留块）完整保真，临时探针表格已清理干净
    const renameRequests = server.requests.filter(
      (r) => r.method === "PUT" && r.url === "/core/api/document/rename",
    );
    expect(renameRequests).toHaveLength(0);
    const docAfter = server.getDocument(nodeId);
    expect(docAfter?.title).toBe(originalTitle);
    const bodyAfter = (
      docAfter!.packageContent as {
        parts: Record<string, { data: { body: unknown[] } }>;
      }
    ).parts["00000000-0000-0000-0000-000000000001"]!.data.body;
    expect(bodyAfter.slice(2)).toEqual(initialBodyBlocks);
    expect(`${result.stdout}\n${result.stderr}`).not.toContain(
      "TABLE_MERGE_SMOKE_SECRET_123",
    );
  });

  it("runs --suite inline,table-style,table-merge and --suite all with complete cleanup and zero secret leaks", async () => {
    const server = await startFakeAlidocsServer({ kind: "valid" });
    servers.push(server);

    const nodeId = "nodeWriteSmokeAllSuites07";
    const originalTitle = "全套件沙盒回归文档";
    server.setDocument({
      nodeId,
      title: originalTitle,
      baseVersion: 15,
      packageContent: createSimpleAdocPackageWithoutOpaqueBlocks(),
    });

    const sessionPath = createTempSessionPath();
    const result = await runLiveWriteSmoke(
      [nodeId, "--allow-write", "--suite=all"],
      {
        env: {
          DTDOC_ALIDOCS_BASE_URL: server.baseUrl,
          DTDOC_COLLAB_BASE_URL: server.baseUrl,
          DTDOC_COLLAB_WS_URL: server.wsBaseUrl,
          DTDOC_SESSION_PATH: sessionPath,
          DINGTALK_COOKIE:
            "doc_atoken=ALL_SUITES_SMOKE_SECRET_789; XSRF-TOKEN=ALL_SUITES_SMOKE_XSRF_012",
        },
        pollIntervalMs: 0,
      },
    );

    expect(result.exitCode, result.stdout).toBe(0);
    expect(result.report.ok).toBe(true);
    expect(result.report.secretLeakDetected).toBe(false);
    expect(result.report.suites).toEqual([
      "core",
      "inline",
      "table-style",
      "table-merge",
    ]);
    expect(result.report.suiteResults?.core).toMatchObject({
      ok: true,
      compacted: true,
    });
    expect(result.report.suiteResults?.inline).toMatchObject({
      ok: true,
      compacted: true,
      cleanedUp: true,
      appliedDeltaCount: 0,
    });
    expect(result.report.suiteResults?.["table-style"]).toMatchObject({
      ok: true,
      compacted: true,
      cleanedUp: true,
      appliedDeltaCount: 0,
    });
    expect(result.report.suiteResults?.["table-merge"]).toMatchObject({
      ok: true,
      compacted: true,
      cleanedUp: true,
      appliedDeltaCount: 0,
    });
    const docAfterAll = server.getDocument(nodeId);
    expect(docAfterAll?.title).toBe(originalTitle);
    const bodyAfter = (
      docAfterAll!.packageContent as {
        parts: Record<string, { data: { body: unknown[] } }>;
      }
    ).parts["00000000-0000-0000-0000-000000000001"]!.data.body;
    expect(bodyAfter.slice(2)).toHaveLength(2);
    expect(`${result.stdout}\n${result.stderr}`).not.toContain(
      "ALL_SUITES_SMOKE_SECRET_789",
    );
  });

  it("keeps suiteResults.core.ok true when core passes and a later suite fails under --suite all, and accurately reports cleanedUp and cleanupError", async () => {
    const server = await startFakeAlidocsServer({ kind: "valid" });
    servers.push(server);

    const nodeId = "nodeWriteSmokeCoreIsolation08";
    const originalTitle = "核心套件隔离与清理状态验证文档";
    server.setDocument({
      nodeId,
      title: originalTitle,
      baseVersion: 20,
      packageContent: createSimpleAdocPackageWithoutOpaqueBlocks(),
    });

    // core 使用 2 次 WS（overwrite + restore），inline 追加探针块使用第 3 次 WS；
    // 在第 3 次 WS 完成后注入 WS delta 错误，使 inline 更新与 finally 删除临时块均失败，
    // 而 core（含 finally 恢复原标题）完整通过。
    let wsFailureInjected = false;
    const wrappedFetch: typeof fetch = async (input, init) => {
      if (!wsFailureInjected && server.wsConnections.length >= 3) {
        wsFailureInjected = true;
        server.setWsBehavior({
          kind: "delta_error",
          status: 500,
          message: "simulated inline update and cleanup ws failure",
        });
      }
      return fetch(input, init);
    };

    const sessionPath = createTempSessionPath();
    const result = await runLiveWriteSmoke(
      [nodeId, "--allow-write", "--suite=all"],
      {
        env: {
          DTDOC_ALIDOCS_BASE_URL: server.baseUrl,
          DTDOC_COLLAB_BASE_URL: server.baseUrl,
          DTDOC_COLLAB_WS_URL: server.wsBaseUrl,
          DTDOC_SESSION_PATH: sessionPath,
          DINGTALK_COOKIE:
            "doc_atoken=CORE_ISO_SMOKE_SECRET_123; XSRF-TOKEN=CORE_ISO_XSRF_456",
        },
        fetchImpl: wrappedFetch,
        pollIntervalMs: 0,
      },
    );

    expect(result.exitCode).not.toBe(0);
    expect(result.report.ok).toBe(false);
    expect(result.report.secretLeakDetected).toBe(false);
    // core 自身完全通过（含原标题还原），不得被后续套件失败污染为 false
    expect(result.report.suiteResults?.core).toMatchObject({
      ok: true,
      compacted: true,
      cleanedUp: true,
    });
    expect(result.report.suiteResults?.core?.mismatches).toBeUndefined();
    expect(result.report.suiteResults?.core?.cleanupError).toBeUndefined();
    expect(server.getDocument(nodeId)?.title).toBe(originalTitle);

    // inline 套件失败且 finally 清理失败，必须精确透出 cleanedUp=false 与 cleanupError
    expect(result.report.suiteResults?.inline).toMatchObject({
      ok: false,
      cleanedUp: false,
    });
    expect(result.report.suiteResults?.inline?.cleanupError).toBeTruthy();

    // 若 inline 阶段中途失败但 finally 清理成功，cleanedUp 必须为 true 且无 cleanupError
    const server2 = await startFakeAlidocsServer({ kind: "valid" });
    servers.push(server2);
    const nodeId2 = "nodeWriteSmokeCleanupSuccess09";
    server2.setDocument({
      nodeId: nodeId2,
      title: "清理成功状态验证文档",
      baseVersion: 5,
      packageContent: createSimpleAdocPackageWithoutOpaqueBlocks(),
    });
    let injectedOnce = false;
    let clearedAfterFail = false;
    const wrappedFetch2: typeof fetch = async (input, init) => {
      if (!injectedOnce && server2.wsConnections.length >= 1) {
        injectedOnce = true;
        server2.setWsBehavior({
          kind: "delta_error",
          status: 500,
          message: "simulated transient inline ws failure",
        });
      } else if (injectedOnce && !clearedAfterFail && server2.wsConnections.length >= 2) {
        clearedAfterFail = true;
        server2.setWsBehavior({ kind: "normal" });
      }
      return fetch(input, init);
    };

    const result2 = await runLiveWriteSmoke(
      [nodeId2, "--allow-write", "--suite=inline"],
      {
        env: {
          DTDOC_ALIDOCS_BASE_URL: server2.baseUrl,
          DTDOC_COLLAB_BASE_URL: server2.baseUrl,
          DTDOC_COLLAB_WS_URL: server2.wsBaseUrl,
          DTDOC_SESSION_PATH: sessionPath,
          DINGTALK_COOKIE:
            "doc_atoken=CLEANUP_OK_SECRET_123; XSRF-TOKEN=CLEANUP_OK_XSRF_456",
        },
        fetchImpl: wrappedFetch2,
        pollIntervalMs: 0,
      },
    );

    expect(result2.exitCode).not.toBe(0);
    expect(result2.report.ok).toBe(false);
    expect(result2.report.suiteResults?.inline).toMatchObject({
      ok: false,
      cleanedUp: true,
    });
    expect(result2.report.suiteResults?.inline?.cleanupError).toBeUndefined();
  });

  it("scripts/probe-web-render.mjs supports --help and fails fast with exitCode 2 when doc ref is missing", async () => {
    expect(fs.existsSync(PROBE_WEB_RENDER_SCRIPT_PATH)).toBe(true);

    const helpProc = await runNodeScript(
      PROBE_WEB_RENDER_SCRIPT_PATH,
      ["--help"],
      {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
      },
    );
    expect(helpProc.status, helpProc.stderr).toBe(0);
    expect(helpProc.stdout).toContain("probe-web-render.mjs");
    expect(helpProc.stdout).toContain("--block-id");
    expect(helpProc.stdout).toContain("--edit");
    expect(helpProc.stdout).toContain("DTDOC_SMOKE_DOC");

    const emptyRepoDir = fs.mkdtempSync(
      path.join(os.tmpdir(), "dtdoc-probe-web-env-"),
    );
    tempDirs.push(emptyRepoDir);
    const missingDocProc = await runNodeScript(
      PROBE_WEB_RENDER_SCRIPT_PATH,
      ["--env-dir", emptyRepoDir],
      {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
      },
    );
    expect(missingDocProc.status).toBe(2);
    const parsed = JSON.parse(missingDocProc.stdout) as {
      ok: boolean;
      errorCode: string;
    };
    expect(parsed.ok).toBe(false);
    expect(parsed.errorCode).toBe("INVALID_NODE_REF");

    if (!fs.existsSync(path.join(REPO_ROOT, "dist", "cli", "run-cli.js"))) {
      const tscPath = path.join(
        REPO_ROOT,
        "node_modules",
        "typescript",
        "bin",
        "tsc",
      );
      execFileSync(process.execPath, [tscPath, "-p", "tsconfig.json"], {
        cwd: REPO_ROOT,
        stdio: "pipe",
      });
    }

    const fakeNodeId = "SENSITIVE_NODE_ID_999";
    const fakeQueryToken = "LEAK_QUERY_TOKEN_XYZ_777";
    const fakeCookieToken = "PROBE_COOKIE_SECRET_888";
    const invalidRefProc = await runNodeScript(
      PROBE_WEB_RENDER_SCRIPT_PATH,
      [
        `https://alidocs.dingtalk.com/i/nodes/${fakeNodeId}/extra?token=${fakeQueryToken}`,
      ],
      {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        DTDOC_SESSION_PATH: createTempSessionPath(),
        DINGTALK_COOKIE: `doc_atoken=${fakeCookieToken}; XSRF-TOKEN=PROBE_XSRF_999`,
      },
    );
    expect(invalidRefProc.status, invalidRefProc.stderr).toBe(2);
    const invalidParsed = JSON.parse(invalidRefProc.stdout) as {
      ok: boolean;
      errorCode: string;
      message: string;
    };
    expect(invalidParsed.ok).toBe(false);
    expect(invalidParsed.errorCode).toBe("INVALID_NODE_REF");
    expect(invalidParsed.message).toBeTruthy();

    const combinedInvalidOutput = `${invalidRefProc.stdout}\n${invalidRefProc.stderr}`;
    expect(combinedInvalidOutput).not.toContain(fakeNodeId);
    expect(combinedInvalidOutput).not.toContain(fakeQueryToken);
    expect(combinedInvalidOutput).not.toContain(fakeCookieToken);
    expect(combinedInvalidOutput).not.toContain("PROBE_XSRF_999");

    const invalidShortRefProc = await runNodeScript(
      PROBE_WEB_RENDER_SCRIPT_PATH,
      ["bad!id"],
      {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        DTDOC_SESSION_PATH: createTempSessionPath(),
        DINGTALK_COOKIE: `doc_atoken=${fakeCookieToken}; XSRF-TOKEN=PROBE_XSRF_999`,
      },
    );
    expect(invalidShortRefProc.status, invalidShortRefProc.stderr).toBe(2);
    expect(JSON.parse(invalidShortRefProc.stdout)).toMatchObject({
      ok: false,
      errorCode: "INVALID_NODE_REF",
    });
  });
});

function readSkillBundleContent(): string {
  const skillContent = fs.readFileSync(path.join(REPO_ROOT, "SKILL.md"), "utf8");
  const refFiles = [
    "references/visual-blocks.md",
    "references/doc-rename.md",
    "references/error-recovery.md",
  ];
  const refContents = refFiles.map((relPath) =>
    fs.readFileSync(path.join(REPO_ROOT, relPath), "utf8"),
  );
  return [skillContent, ...refContents].join("\n\n");
}

describe("SKILL.md 与 README.md 契约一致性", () => {
  it("SKILL.md 具备有效 Agent Skill frontmatter、控制核心体积并指向完整 references 包，覆盖全部 dtdoc 命令、参数、更新模式与标准错误码", () => {
    const skillPath = path.join(REPO_ROOT, "SKILL.md");
    expect(fs.existsSync(skillPath)).toBe(true);

    const skillContent = fs.readFileSync(skillPath, "utf8");
    expect(Buffer.byteLength(skillContent, "utf8")).toBeLessThanOrEqual(8500);

    for (const refPath of [
      "references/visual-blocks.md",
      "references/doc-rename.md",
      "references/error-recovery.md",
    ]) {
      expect(fs.existsSync(path.join(REPO_ROOT, refPath)), `缺少按需参考文件: ${refPath}`).toBe(true);
      expect(skillContent).toContain(refPath);
    }

    const frontmatterMatch = /^---\n([\s\S]*?)\n---\n/.exec(skillContent);
    expect(frontmatterMatch).not.toBeNull();

    const frontmatter = frontmatterMatch?.[1] ?? "";
    expect(frontmatter).toMatch(/^name:\s*\S+/m);
    expect(frontmatter).toMatch(/^description:\s*\S+/m);

    const bundleContent = readSkillBundleContent();

    for (const cmd of [
      "dtdoc auth login",
      "dtdoc auth status",
      "dtdoc auth logout",
      "dtdoc doc read",
      "dtdoc doc rename",
      "dtdoc doc update",
      "dtdoc whiteboard preview",
      "dtdoc --help",
    ]) {
      expect(bundleContent).toContain(cmd);
    }

    for (const mode of createDefaultUpdateModeRegistry().listModes()) {
      expect(skillContent).toContain(mode);
    }

    for (const flag of [
      "--format",
      "--with-ids",
      "--summary",
      "--title",
      "--expected-title",
      "--block-id",
      "--match",
      "--content",
      "--content-file",
      "--revision",
      "--dry-run",
      "--yes",
      "--force",
      "--svg-out",
    ]) {
      expect(bundleContent).toContain(flag);
    }

    for (const errorCode of Object.keys(ERROR_EXIT_CODES)) {
      expect(bundleContent).toContain(errorCode);
    }
  });

  it("SKILL 包包含防魔改硬性契约、四类无损富文本块推荐语法及块级修订规范", () => {
    const skillContent = fs.readFileSync(path.join(REPO_ROOT, "SKILL.md"), "utf8");
    const bundleContent = readSkillBundleContent();

    // 硬性防魔改契约：保留在主 SKILL.md 顶层
    expect(skillContent).toMatch(/严禁.*(?:复制|魔改).*dtdoc/);
    expect(skillContent).toMatch(/JSONML/);
    expect(skillContent).toMatch(/(?:说明能力边界|说明限制|告知用户)/);

    // 四类无损富文本块推荐 Markdown 语法
    expect(bundleContent).toMatch(/\\?\| --- \\?\|/);
    expect(bundleContent).toContain("```mermaid");
    for (const alertType of ["NOTE", "TIP", "IMPORTANT", "WARNING", "CAUTION"]) {
      expect(bundleContent).toContain(alertType);
    }
    expect(bundleContent).toContain("[!NOTE");
    expect(bundleContent).toContain("$...$");
    expect(bundleContent).toContain("$$...$$");

    // 块级修订工作流：先 read --with-ids 再整块 replace --block-id
    expect(bundleContent).toContain("read");
    expect(bundleContent).toContain("--with-ids");
    expect(bundleContent).toContain("replace");
    expect(bundleContent).toContain("--block-id");
    expect(bundleContent).toMatch(/整块.*replace|replace.*--block-id/);
  });

  it("README.md 包含完整的安装、认证、CLI 用法、手工冒烟与 Agent Skill 挂载说明", () => {
    const readmePath = path.join(REPO_ROOT, "README.md");
    const content = fs.readFileSync(readmePath, "utf8");

    for (const expected of [
      "dtdoc auth login",
      "dtdoc auth status",
      "dtdoc auth logout",
      "DINGTALK_COOKIE",
      "dtdoc doc read",
      "dtdoc doc update",
      "npm run smoke:live",
      "SKILL.md",
      "ADR",
      "GLOSSARY.md",
    ]) {
      expect(content).toContain(expected);
    }
  });

  it("README.md 与 GLOSSARY.md、ADR-0003 及四类富文本块白名单/保留块边界保持一致", () => {
    const readmePath = path.join(REPO_ROOT, "README.md");
    const content = fs.readFileSync(readmePath, "utf8");

    // 引用 ADR-0003 与四类双向无损富文本块语法
    expect(content).toContain("ADR-0003");
    expect(content).toContain("0003-lossless-rich-blocks-and-text-diagram-first.md");
    expect(content).toContain("简单表格");
    expect(content).toContain("文本绘图");
    expect(content).toContain("```mermaid");
    expect(content).toContain("简单高亮块");
    for (const alertType of ["NOTE", "TIP", "IMPORTANT", "WARNING", "CAUTION"]) {
      expect(content).toContain(alertType);
    }
    expect(content).toContain("$...$");
    expect(content).toContain("$$...$$");

    // 区分无损简单块与复杂保留块白名单，避免过时的一刀切表述
    expect(content).toContain("合并单元格");
    expect(content).toContain("画布型流程图");
    expect(content).toContain("UNSUPPORTED_OVERWRITE_RISK");
    expect(content).not.toContain(
      "表格、高亮块、白板/群聊卡片、附件、内嵌图片、@提及、公式、脚注及评论挂载块等无法无损转纯 Markdown 的复杂块",
    );

    // 手工线上冒烟校验（Live Smoke）章节需同步说明四类无损富文本块与最新 overwrite/保留块风险语义
    const liveSmokeSectionMatch =
      /### 手工线上冒烟校验（Live Smoke）([\s\S]*?)(?:\n---\n|\n## |$)/.exec(
        content,
      );
    expect(liveSmokeSectionMatch).not.toBeNull();
    const liveSmokeSection = liveSmokeSectionMatch?.[1] ?? "";
    expect(liveSmokeSection).toContain("简单表格");
    expect(liveSmokeSection).toContain("文本绘图");
    expect(liveSmokeSection).toContain("简单高亮块");
    expect(liveSmokeSection).toContain("数学公式");
    expect(liveSmokeSection).toContain("affectsOpaqueBlocks");
    expect(liveSmokeSection).toContain("requiresForce");
    expect(liveSmokeSection).toContain("UNSUPPORTED_OVERWRITE_RISK");
  });

  it("SKILL 包与 README.md 同步覆盖本地 PNG（/tp）与声明式内嵌白板（/bb）契约、限制边界与保留块门禁 (#29)", () => {
    const skillContent = fs.readFileSync(path.join(REPO_ROOT, "SKILL.md"), "utf8");
    const bundleContent = readSkillBundleContent();
    const readmeContent = fs.readFileSync(path.join(REPO_ROOT, "README.md"), "utf8");

    // SKILL 包：本地 PNG 与白板（含 subtitle / footer / edges[].style / edges[].color / whiteboard preview）契约
    for (const token of [
      "![",
      ".png",
      "--content-file",
      "20 MiB",
      "http://",
      "https://",
      "零上传",
      "```dingtalk-whiteboard",
      "```whiteboard",
      "swimlane",
      "flow",
      "subtitle",
      "footer",
      'style?: "solid" | "dashed"',
      "whiteboard preview",
      "--svg-out",
      "recommendedHeight",
      'opaqueSubtype: "whiteboard"',
      "opaqueSummary",
      "OPAQUE_BLOCK_PROTECTED",
      "UNSUPPORTED_OVERWRITE_RISK",
      "ADR-0005",
    ]) {
      expect(bundleContent, `SKILL 包缺少关键契约项: ${token}`).toContain(token);
    }
    // SKILL.md 不再把图片或内嵌白板笼统归为“不支持写入”
    expect(skillContent).not.toContain("评论/图片与附件上传");
    expect(skillContent).not.toContain("尚未支持的块类型（如图片、画布型流程图 `/lct`、复杂合并/着色表格、白板、脑图等）");

    // README.md：引用 ADR-0005，覆盖本地 PNG 与声明式白板完整示例、限制边界、写后回读校验与保留块保护
    for (const token of [
      "ADR-0005",
      "0005-structured-writable-opaque-blocks-and-pure-protocol-boundary.md",
      "![",
      ".png",
      "20 MiB",
      "resourceId",
      "sts_access_info",
      "```dingtalk-whiteboard",
      "```whiteboard",
      "swimlane",
      "flow",
      "application/x-alidocs-plugin-draw",
      "ArrowMarker",
      "opaqueSubtype",
      "opaqueSummary",
      "snapshotCompacted",
      "OPAQUE_BLOCK_PROTECTED",
      "UNSUPPORTED_OVERWRITE_RISK",
    ]) {
      expect(readmeContent, `README.md 缺少关键说明项: ${token}`).toContain(token);
    }
  });

  it("SKILL 包与 README.md 同步覆盖 dtdoc doc rename 纯 HTTP 改名契约、ADR-0006、错误码与产品边界 (#34)", () => {
    const bundleContent = readSkillBundleContent();
    const readmeContent = fs.readFileSync(path.join(REPO_ROOT, "README.md"), "utf8");

    for (const token of [
      "dtdoc doc rename",
      "--title",
      "--expected-title",
      "ADR-0006",
      "文档标题（Document Title）",
      "unchanged: true",
      "CONFIRMATION_REQUIRED",
      "REVISION_CONFLICT",
      "WRITE_VERIFICATION_FAILED",
      "UNSUPPORTED_CONTENT_TYPE",
      "INVALID_ARGUMENT",
    ]) {
      expect(bundleContent, `SKILL 包缺少 doc rename 关键契约项: ${token}`).toContain(token);
    }

    for (const token of [
      "dtdoc doc rename",
      "--title",
      "--title=",
      "--expected-title",
      "ADR-0006",
      "0006-document-node-rename-command-and-metadata-boundary.md",
      "文档标题（Document Title）",
      "unchanged",
      "CONFIRMATION_REQUIRED",
      "REVISION_CONFLICT",
      "WRITE_VERIFICATION_FAILED",
      "smoke:live:write",
    ]) {
      expect(readmeContent, `README.md 缺少 doc rename 关键说明项: ${token}`).toContain(token);
    }

    const liveSmokeSectionMatch =
      /### 手工线上冒烟校验（Live Smoke）([\s\S]*?)(?:\n---\n|\n## |$)/.exec(
        readmeContent,
      );
    expect(liveSmokeSectionMatch).not.toBeNull();
    const liveSmokeSection = liveSmokeSectionMatch?.[1] ?? "";
    expect(liveSmokeSection).toContain("doc rename");
    expect(liveSmokeSection).toContain("finally");
  });

  it("SKILL 包与 README.md 同步覆盖 table-style 表格着色路由、双色规则、三态核验与 ADR-0008 边界 (#53)", () => {
    const skillContent = fs.readFileSync(path.join(REPO_ROOT, "SKILL.md"), "utf8");
    const bundleContent = readSkillBundleContent();
    const readmeContent = fs.readFileSync(path.join(REPO_ROOT, "README.md"), "utf8");

    expect(skillContent).not.toContain("改写合并关系或单元格样式");
    for (const token of [
      "table-style",
      "doc read --format json --omit-raw",
      "background",
      "textColor",
      "置灰",
      "ADR-0008",
      "tableStyleChange",
      "pending",
      "WRITE_VERIFICATION_FAILED",
      "noOp: true",
    ]) {
      expect(bundleContent, `SKILL 包缺少 table-style 关键契约项: ${token}`).toContain(token);
    }

    for (const token of [
      "ADR-0008",
      "0008-in-place-table-styling.md",
      "--mode table-style",
      "--format json --omit-raw",
      "textColor",
      "background",
      "noOp: true",
    ]) {
      expect(readmeContent, `README.md 缺少 table-style 关键说明项: ${token}`).toContain(token);
    }
  });

  it("SKILL 包、README.md 与 CLI 帮助同步覆盖 table-merge 契约、ADR-0009 及能力受限禁私自降级硬护栏 (#60)", async () => {
    const skillContent = fs.readFileSync(path.join(REPO_ROOT, "SKILL.md"), "utf8");
    const bundleContent = readSkillBundleContent();
    const readmeContent = fs.readFileSync(path.join(REPO_ROOT, "README.md"), "utf8");

    // 1. SKILL.md 体积硬预算 <= 8500 字节
    expect(Buffer.byteLength(skillContent, "utf8")).toBeLessThanOrEqual(8500);

    // 2. SKILL.md 顶层最小执行契约：能力受限立即暂停询问用户、严禁私自改写文档或表格结构作降级替代
    expect(skillContent).not.toContain("改写合并结构");
    expect(skillContent).toMatch(/立即暂停/);
    expect(skillContent).toMatch(/严禁[^。\n]*(?:私自|擅自)改写[^。\n]*(?:文档|表格)结构/);
    expect(skillContent).toContain("边框");
    expect(skillContent).toContain("列宽");
    expect(skillContent).toContain("增删行列");

    // 3. SKILL 包覆盖 table-merge 闭环、contentPolicy、--force 边界与三态核验
    for (const token of [
      "table-merge",
      "ADR-0009",
      "doc read --format json --omit-raw",
      "tableMergeChange",
      "contentPolicy",
      "fail",
      "concat",
      "keep-top-left",
      "split",
      "OPAQUE_BLOCK_PROTECTED",
      "expectedContentFingerprint",
      "noOp: true",
    ]) {
      expect(bundleContent, `SKILL 包缺少 table-merge 关键契约项: ${token}`).toContain(token);
    }

    // 4. README.md 同步覆盖 ADR-0009 与 table-merge 用法及冒烟套件
    for (const token of [
      "ADR-0009",
      "0009-in-place-table-merge-and-split.md",
      "--mode table-merge",
      "contentPolicy",
      "keep-top-left",
      "concat",
      "split",
      "table-merge",
    ]) {
      expect(readmeContent, `README.md 缺少 table-merge 关键说明项: ${token}`).toContain(token);
    }

    // 5. CLI help 清晰说明 table-merge 闭环、contentPolicy（含默认 fail）与 --force 边界
    const helpRes = await runCli(["doc", "update", "--help"]);
    expect(helpRes.exitCode).toBe(0);
    expect(helpRes.response.ok).toBe(true);
    const helpText = JSON.stringify(helpRes.response);
    for (const token of [
      "table-merge",
      "doc read --format json --omit-raw",
      "contentPolicy",
      "默认 fail",
      "concat",
      "keep-top-left",
      "--force",
    ]) {
      expect(helpText, `doc update --help 缺少 table-merge 关键说明: ${token}`).toContain(token);
    }
  });
});
