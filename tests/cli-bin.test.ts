import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  startFakeAlidocsHttpServer,
  type FakeAlidocsHttpServer,
} from "./helpers/fake-alidocs-http.js";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");
const BIN_PATH = path.join(REPO_ROOT, "dist", "bin", "dtdoc.js");
const INDEX_PATH = path.join(REPO_ROOT, "dist", "index.js");

const tempDirs: string[] = [];
const activeServers: FakeAlidocsHttpServer[] = [];

function createTempSessionPath(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dtdoc-bin-test-"));
  tempDirs.push(dir);
  return path.join(dir, "session.json");
}

function runBin(
  args: string[],
  env: NodeJS.ProcessEnv,
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [BIN_PATH, ...args], {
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

beforeAll(() => {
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
});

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

describe("dtdoc 编译后 CLI 可执行入口（dist/bin/dtdoc.js）", () => {
  it("以真实子进程运行 dist/bin/dtdoc.js，完成 auth status / logout / 非法命令与零凭据泄露", async () => {
    expect(fs.existsSync(BIN_PATH)).toBe(true);
    expect(fs.existsSync(INDEX_PATH)).toBe(true);

    const binSource = fs.readFileSync(BIN_PATH, "utf8");
    expect(binSource.startsWith("#!/usr/bin/env node\n")).toBe(true);

    const server = await startFakeAlidocsHttpServer({ kind: "valid" });
    activeServers.push(server);

    const sessionPath = createTempSessionPath();
    const secretDocAtoken = "SUBPROCESS_DOC_ATOKEN_SECRET_99887766";
    const secretXsrf = "SUBPROCESS_XSRF_SECRET_55443322";
    const rawCookie = `doc_atoken=${secretDocAtoken}; XSRF-TOKEN=${secretXsrf}`;

    // 1. 有效 DINGTALK_COOKIE 探活
    const okProc = await runBin(["auth", "status"], {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      DTDOC_SESSION_PATH: sessionPath,
      DTDOC_ALIDOCS_BASE_URL: server.baseUrl,
      DINGTALK_COOKIE: rawCookie,
    });
    expect(okProc.status).toBe(0);
    expect(JSON.parse(okProc.stdout)).toMatchObject({
      ok: true,
      command: "auth.status",
      transport: "http",
      data: {
        authenticated: true,
        source: "env",
        hasAuthCookie: true,
        hasXsrfToken: true,
      },
    });
    expect(`${okProc.stdout}\n${okProc.stderr}`).not.toContain(secretDocAtoken);
    expect(`${okProc.stdout}\n${okProc.stderr}`).not.toContain(secretXsrf);

    // 2. 无会话返回 AUTH_MISSING 且退出码为 3
    const missingProc = await runBin(["auth", "status"], {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      DTDOC_SESSION_PATH: sessionPath,
      DTDOC_ALIDOCS_BASE_URL: server.baseUrl,
    });
    expect(missingProc.status).toBe(3);
    expect(JSON.parse(missingProc.stdout)).toMatchObject({
      ok: false,
      command: "auth.status",
      errorCode: "AUTH_MISSING",
    });

    // 3. auth logout 幂等执行返回退出码 0
    const logoutProc = await runBin(["auth", "logout"], {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      DTDOC_SESSION_PATH: sessionPath,
    });
    expect(logoutProc.status).toBe(0);
    expect(JSON.parse(logoutProc.stdout)).toMatchObject({
      ok: true,
      command: "auth.logout",
      data: {
        removed: false,
        sessionPath,
        envFallbackActive: false,
      },
    });

    // 4. --version / -V 输出结构化版本信息且退出码为 0
    for (const flag of ["--version", "-V"]) {
      const verProc = await runBin([flag], {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        DTDOC_SESSION_PATH: sessionPath,
      });
      expect(verProc.status).toBe(0);
      expect(JSON.parse(verProc.stdout)).toMatchObject({
        ok: true,
        command: "version",
        data: {
          name: "dingtalk-docs-skill",
          version: expect.stringMatching(/^\d+\.\d+\.\d+/),
          nodeVersion: process.version,
        },
      });
    }

    // 5. --help / -h / help 与子命令帮助返回结构化 JSON 帮助且退出码为 0
    for (const helpArgs of [
      ["--help"],
      ["-h"],
      ["help"],
      ["doc", "update", "--help"],
      ["whiteboard", "preview", "--help"],
      ["help", "doc", "read"],
    ]) {
      const helpProc = await runBin(helpArgs, {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        DTDOC_SESSION_PATH: sessionPath,
      });
      expect(helpProc.status, helpProc.stdout).toBe(0);
      expect(JSON.parse(helpProc.stdout)).toMatchObject({
        ok: true,
        command: "help",
        data: {
          topic: expect.any(String),
          usage: expect.any(String),
        },
      });
    }

    // 6. 非法命令返回 INVALID_ARGUMENT 且退出码为 2
    const badProc = await runBin(["unknown"], {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      DTDOC_SESSION_PATH: sessionPath,
    });
    expect(badProc.status).toBe(2);
    expect(JSON.parse(badProc.stdout)).toMatchObject({
      ok: false,
      errorCode: "INVALID_ARGUMENT",
    });
  });
});
