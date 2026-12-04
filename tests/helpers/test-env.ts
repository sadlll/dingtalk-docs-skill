import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { LoginStatusBehavior } from "./fake-alidocs-http.js";
import {
  startFakeAlidocsServer,
  type FakeAlidocsServer,
} from "./fake-alidocs-server.js";

/**
 * 端到端测试共享环境夹具：
 * 统一管理本地 FakeAlidocsServer 生命周期、临时会话文件路径、环境变量构建与测试后清理。
 */

export interface TestServerHarnessOptions {
  tempDirPrefix: string;
  cookieHeader: string;
}

export interface TestServerHarness {
  startServer(initialAuth?: LoginStatusBehavior): Promise<FakeAlidocsServer>;
  createTempSessionPath(): string;
  createTestEnv(server: FakeAlidocsServer): Record<string, string>;
  cleanup(): Promise<void>;
}

export function createTestServerHarness(
  options: TestServerHarnessOptions,
): TestServerHarness {
  const tempDirs: string[] = [];
  const activeServers: FakeAlidocsServer[] = [];

  const createTempSessionPath = (): string => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), options.tempDirPrefix));
    tempDirs.push(dir);
    return path.join(dir, "session.json");
  };

  return {
    async startServer(
      initialAuth?: LoginStatusBehavior,
    ): Promise<FakeAlidocsServer> {
      const server = await startFakeAlidocsServer(initialAuth);
      activeServers.push(server);
      return server;
    },
    createTempSessionPath,
    createTestEnv(server: FakeAlidocsServer): Record<string, string> {
      return {
        DTDOC_SESSION_PATH: createTempSessionPath(),
        DTDOC_ALIDOCS_BASE_URL: server.baseUrl,
        DTDOC_COLLAB_BASE_URL: server.baseUrl,
        DTDOC_COLLAB_WS_URL: server.wsBaseUrl,
        DINGTALK_COOKIE: options.cookieHeader,
      };
    },
    async cleanup(): Promise<void> {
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
    },
  };
}
