import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runCli } from "../src/cli/run-cli.js";
import { buildAdocPackage } from "./helpers/fake-alidocs-http.js";
import {
  startFakeAlidocsServer,
  type FakeAlidocsServer,
} from "./helpers/fake-alidocs-server.js";

const tempDirs: string[] = [];
const activeServers: FakeAlidocsServer[] = [];

function createTempSessionPath(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dtdoc-doc-rename-test-"));
  tempDirs.push(dir);
  return path.join(dir, "session.json");
}

function createServerEnv(server: FakeAlidocsServer, cookie?: string) {
  return {
    DTDOC_SESSION_PATH: createTempSessionPath(),
    DTDOC_ALIDOCS_BASE_URL: server.baseUrl,
    DTDOC_COLLAB_BASE_URL: server.baseUrl,
    DTDOC_COLLAB_WS_URL: server.wsBaseUrl,
    DINGTALK_COOKIE:
      cookie ??
      "doc_atoken=DOC_ATOKEN_RENAME_SECRET_112233; XSRF-TOKEN=XSRF_RENAME_SECRET_445566",
  };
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

describe("dtdoc doc rename 纯 HTTP 修改文字文档（adoc）标题 (#33)", () => {
  it("支持完整 URL 与裸 nodeId、知识库与个人文档空间、--title <v> 与 --title=<v>（含 - 开头与首尾空白 trim），全程纯 HTTP 且零 WS 建连，不改变正文 revision 与 gmtModified", async () => {
    const server = await startFakeAlidocsServer();
    activeServers.push(server);

    const kbNodeId = "nodeKbRenameSuccess001";
    const personalNodeId = "nodePersonalRenameSuccess002";
    const kbGmtModified = 1796183358000;
    const personalGmtModified = 1796184400000;

    server.setDocument({
      nodeId: kbNodeId,
      dentryKey: "dentry_kb_001",
      docKey: "doc_kb_001",
      title: "知识库旧标题",
      accessToken: "ACCESS_TOKEN_KB_SECRET_111",
      baseVersion: 4,
      gmtModified: kbGmtModified,
      portalWorkSpaceType: 1,
      abilities: { file: 3, share: 0, manage: 3 },
      collabDeltas: [
        {
          version: 5,
          operations: "[]",
        },
      ],
      packageContent: buildAdocPackage([
        [
          "h1",
          { uuid: "blk-kb-h1" },
          ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, "正文一级标题不变"]],
        ],
      ]),
    });

    server.setDocument({
      nodeId: personalNodeId,
      dentryKey: "dentry_personal_002",
      docKey: "doc_personal_002",
      title: "个人文档旧标题",
      accessToken: "ACCESS_TOKEN_PERSONAL_SECRET_222",
      baseVersion: 2,
      gmtModified: personalGmtModified,
      portalWorkSpaceType: 0,
      abilities: { file: 3, share: 0, manage: 3 },
      packageContent: buildAdocPackage([
        [
          "p",
          { uuid: "blk-personal-p1" },
          ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, "个人文档正文"]],
        ],
      ]),
    });

    const env = createServerEnv(server);

    // 1. 知识库完整 URL + --title <v>（带首尾空白与 - 开头）
    const kbRes = await runCli(
      [
        "doc",
        "rename",
        `https://alidocs.dingtalk.com/i/nodes/${kbNodeId}?utm_scene=team_space`,
        "--title",
        "  -知识库新标题（已发布）  ",
        "--yes",
      ],
      { env },
    );

    expect(kbRes.exitCode).toBe(0);
    expect(JSON.parse(kbRes.stdout)).toEqual({
      ok: true,
      command: "doc.rename",
      nodeId: kbNodeId,
      transport: "http",
      data: {
        dryRun: false,
        applied: true,
        unchanged: false,
        oldTitle: "知识库旧标题",
        newTitle: "-知识库新标题（已发布）",
        verified: true,
        verification: {
          readBackTitle: "-知识库新标题（已发布）",
          readBackTransport: "http",
        },
      },
    });
    expect(server.wsConnections).toHaveLength(0);

    // 验证 HTTP 请求序列：read meta (GET + POST) -> PUT /core/api/document/rename -> read-back meta (GET + POST)
    // 不拉取 /api/collab/v2/getDeltasWithVersion
    expect(
      server.requests.map((r) => `${r.method} ${r.url}`),
    ).toEqual([
      `GET /i/nodes/${kbNodeId}`,
      "POST /api/document/data",
      "PUT /core/api/document/rename",
      `GET /i/nodes/${kbNodeId}`,
      "POST /api/document/data",
    ]);

    const putReq = server.requests[2];
    expect(putReq?.headers["a-dentry-key"]).toBe("dentry_kb_001");
    expect(putReq?.headers["a-doc-key"]).toBe("doc_kb_001");
    expect(putReq?.headers["x-xsrf-token"]).toBe("XSRF_RENAME_SECRET_445566");
    expect(putReq?.headers.source_doc_app).toBe("doc");
    expect(putReq?.headers.origin).toBe(server.baseUrl);
    expect(putReq?.headers.referer).toBe(`${server.baseUrl}/i/nodes/${kbNodeId}`);
    expect(putReq?.headers["content-type"]).toBe("application/json");
    expect(JSON.parse(putReq?.body ?? "{}")).toEqual({
      name: "-知识库新标题（已发布）",
    });

    const kbDocAfter = server.getDocument(kbNodeId);
    expect(kbDocAfter?.title).toBe("-知识库新标题（已发布）");
    expect(kbDocAfter?.baseVersion).toBe(4);
    expect(kbDocAfter?.collabDeltas).toHaveLength(1);
    expect(kbDocAfter?.gmtModified).toBe(kbGmtModified);

    // 2. 个人文档空间裸 nodeId + --title=--leading-double-dash，以及 --title -single-dash
    server.clearRequests();
    const personalRes = await runCli(
      [
        "doc",
        "rename",
        personalNodeId,
        "--title=--个人空间新标题",
        "--yes",
      ],
      { env },
    );

    expect(personalRes.exitCode).toBe(0);
    expect(JSON.parse(personalRes.stdout)).toEqual({
      ok: true,
      command: "doc.rename",
      nodeId: personalNodeId,
      transport: "http",
      data: {
        dryRun: false,
        applied: true,
        unchanged: false,
        oldTitle: "个人文档旧标题",
        newTitle: "--个人空间新标题",
        verified: true,
        verification: {
          readBackTitle: "--个人空间新标题",
          readBackTransport: "http",
        },
      },
    });
    expect(server.wsConnections).toHaveLength(0);
    expect(server.getDocument(personalNodeId)?.gmtModified).toBe(personalGmtModified);

    const singleDashRes = await runCli(
      ["doc", "rename", personalNodeId, "--title", "-单短横线开头标题", "--yes"],
      { env },
    );
    expect(singleDashRes.exitCode).toBe(0);
    expect(JSON.parse(singleDashRes.stdout)).toMatchObject({
      ok: true,
      command: "doc.rename",
      data: {
        applied: true,
        oldTitle: "--个人空间新标题",
        newTitle: "-单短横线开头标题",
        verified: true,
      },
    });
  });

  it("本地 Fail-Fast 校验：缺参、非法引用、空串/纯空白、控制字符、超长（256 vs 255）、重复参数、多余位置参数与未声明选项均零网络拦截且不被未登录掩盖", async () => {
    const server = await startFakeAlidocsServer();
    activeServers.push(server);

    const nodeId = "nodeFailFastRename001";
    server.setDocument({
      nodeId,
      title: "原标题",
      packageContent: buildAdocPackage([]),
    });

    // 刻意不配置 DINGTALK_COOKIE，验证本地校验先于 AUTH_MISSING，且零网络请求
    const unauthEnv = {
      DTDOC_SESSION_PATH: createTempSessionPath(),
      DTDOC_ALIDOCS_BASE_URL: server.baseUrl,
      DTDOC_COLLAB_BASE_URL: server.baseUrl,
      DTDOC_COLLAB_WS_URL: server.wsBaseUrl,
    };

    const invalidRefCases: string[][] = [
      ["doc", "rename"],
      ["doc", "rename", "https://example.com/i/nodes/nodeValid123", "--title", "新标题"],
      ["doc", "rename", "https://alidocs.dingtalk.com/i/spaces/space123", "--title", "新标题"],
      ["doc", "rename", "../etc/passwd", "--title", "新标题"],
    ];
    for (const argv of invalidRefCases) {
      const res = await runCli(argv, { env: unauthEnv });
      expect(res.exitCode).toBe(2);
      expect(JSON.parse(res.stdout)).toMatchObject({
        ok: false,
        command: "doc.rename",
        errorCode: "INVALID_NODE_REF",
      });
    }

    const invalidArgCases: string[][] = [
      ["doc", "rename", nodeId],
      ["doc", "rename", nodeId, "--title"],
      ["doc", "rename", nodeId, "--title", "--yes"],
      ["doc", "rename", nodeId, "--title", ""],
      ["doc", "rename", nodeId, "--title="],
      ["doc", "rename", nodeId, "--title", "   "],
      ["doc", "rename", nodeId, "--title", "标题\n换行"],
      ["doc", "rename", nodeId, "--title", "标题\r回车"],
      ["doc", "rename", nodeId, "--title", "标题\t制表"],
      ["doc", "rename", nodeId, "--title", "标题末尾换行\n"],
      ["doc", "rename", nodeId, "--title", "\t标题前导制表"],
      ["doc", "rename", nodeId, "--title", "控制字符\u0000零"],
      ["doc", "rename", nodeId, "--title", "控制字符\u007fDEL"],
      ["doc", "rename", nodeId, "--title", "a".repeat(256)],
      ["doc", "rename", nodeId, "--title", "字".repeat(256)],
      ["doc", "rename", nodeId, "extraPositional", "--title", "新标题"],
      ["doc", "rename", nodeId, "--title", "A", "--title", "B"],
      ["doc", "rename", nodeId, "--title", "A", "--expected-title", "X", "--expected-title", "Y"],
      ["doc", "rename", nodeId, "--title", "A", "--revision", "1"],
      ["doc", "rename", nodeId, "--title", "A", "--force"],
      ["doc", "rename", nodeId, "--title", "A", "--mode", "replace"],
      ["doc", "rename", nodeId, "--title", "A", "--unknown-flag"],
    ];
    for (const argv of invalidArgCases) {
      const res = await runCli(argv, { env: unauthEnv });
      expect(res.exitCode).toBe(2);
      expect(JSON.parse(res.stdout)).toMatchObject({
        ok: false,
        command: "doc.rename",
        errorCode: "INVALID_ARGUMENT",
      });
    }

    expect(server.requests).toHaveLength(0);
    expect(server.wsConnections).toHaveLength(0);

    // 边界：恰好 255 个字符（trim 后为 255）应允许提交并成功
    const authEnv = createServerEnv(server);
    const title255 = "字".repeat(255);
    const maxLenRes = await runCli(
      ["doc", "rename", nodeId, "--title", `  ${title255}  `, "--yes"],
      { env: authEnv },
    );
    expect(maxLenRes.exitCode).toBe(0);
    expect(JSON.parse(maxLenRes.stdout)).toMatchObject({
      ok: true,
      command: "doc.rename",
      data: {
        applied: true,
        newTitle: title255,
        verified: true,
      },
    });
  });

  it("--expected-title CAS 乐观锁优先级、--dry-run 预览、同名幂等 No-op（免 --yes）与 --yes 门禁均严格零远端写请求、零 WS 建连", async () => {
    const server = await startFakeAlidocsServer();
    activeServers.push(server);

    const nodeId = "nodeRenameGatesCas001";
    server.setDocument({
      nodeId,
      title: "-当前标题",
      packageContent: buildAdocPackage([]),
    });
    const env = createServerEnv(server);

    const assertNoWriteAndNoWs = () => {
      expect(
        server.requests.filter((r) => r.method === "PUT"),
      ).toHaveLength(0);
      expect(server.wsConnections).toHaveLength(0);
    };

    // 1. --expected-title 不匹配：即使开启 --dry-run、未传 --yes、且 --title 恰好与当前标题相同，依然优先报 REVISION_CONFLICT
    server.clearRequests();
    const casConflictDryRunSameTitle = await runCli(
      [
        "doc",
        "rename",
        nodeId,
        "--title",
        "-当前标题",
        "--expected-title",
        "已被他人改走的旧标题",
        "--dry-run",
      ],
      { env },
    );
    expect(casConflictDryRunSameTitle.exitCode).toBe(4);
    expect(JSON.parse(casConflictDryRunSameTitle.stdout)).toMatchObject({
      ok: false,
      command: "doc.rename",
      errorCode: "REVISION_CONFLICT",
      details: {
        nodeId,
        expectedTitle: "已被他人改走的旧标题",
        currentTitle: "-当前标题",
      },
    });
    assertNoWriteAndNoWs();

    // 2. --expected-title 不做 trim()，带首尾空白时按原样精确匹配并报 REVISION_CONFLICT
    server.clearRequests();
    const casUntrimmed = await runCli(
      [
        "doc",
        "rename",
        nodeId,
        "--title",
        "新标题",
        "--expected-title",
        "  -当前标题  ",
        "--yes",
      ],
      { env },
    );
    expect(casUntrimmed.exitCode).toBe(4);
    expect(JSON.parse(casUntrimmed.stdout)).toMatchObject({
      ok: false,
      errorCode: "REVISION_CONFLICT",
      details: {
        nodeId,
        expectedTitle: "  -当前标题  ",
        currentTitle: "-当前标题",
      },
    });
    assertNoWriteAndNoWs();

    // 2b. --expected-title="" 允许传入空串并与当前非空标题产生 REVISION_CONFLICT
    server.clearRequests();
    const casEmptyExpected = await runCli(
      ["doc", "rename", nodeId, "--title", "新标题", "--expected-title=", "--yes"],
      { env },
    );
    expect(casEmptyExpected.exitCode).toBe(4);
    expect(JSON.parse(casEmptyExpected.stdout)).toMatchObject({
      ok: false,
      errorCode: "REVISION_CONFLICT",
      details: {
        nodeId,
        expectedTitle: "",
        currentTitle: "-当前标题",
      },
    });
    assertNoWriteAndNoWs();

    // 3. --dry-run 预览（变更场景，含匹配的 --expected-title -当前标题）
    server.clearRequests();
    const dryRunChanged = await runCli(
      [
        "doc",
        "rename",
        nodeId,
        "--title",
        "  预览目标标题  ",
        "--expected-title",
        "-当前标题",
        "--dry-run",
      ],
      { env },
    );
    expect(dryRunChanged.exitCode).toBe(0);
    expect(JSON.parse(dryRunChanged.stdout)).toEqual({
      ok: true,
      command: "doc.rename",
      nodeId,
      transport: "http",
      data: {
        dryRun: true,
        applied: false,
        unchanged: false,
        oldTitle: "-当前标题",
        newTitle: "预览目标标题",
        expectedTitle: "-当前标题",
      },
    });
    assertNoWriteAndNoWs();

    // 4. --dry-run 预览（同名未变更场景）
    server.clearRequests();
    const dryRunUnchanged = await runCli(
      ["doc", "rename", nodeId, "--title", "  -当前标题  ", "--dry-run"],
      { env },
    );
    expect(dryRunUnchanged.exitCode).toBe(0);
    expect(JSON.parse(dryRunUnchanged.stdout)).toEqual({
      ok: true,
      command: "doc.rename",
      nodeId,
      transport: "http",
      data: {
        dryRun: true,
        applied: false,
        unchanged: true,
        oldTitle: "-当前标题",
        newTitle: "-当前标题",
      },
    });
    assertNoWriteAndNoWs();

    // 5. 同名幂等 No-op（不传 --yes，不传 --dry-run）：直接成功返回 applied: false, unchanged: true，不触发 CONFIRMATION_REQUIRED
    server.clearRequests();
    const sameNameNoop = await runCli(
      [
        "doc",
        "rename",
        nodeId,
        "--title",
        "  -当前标题  ",
        "--expected-title=-当前标题",
      ],
      { env },
    );
    expect(sameNameNoop.exitCode).toBe(0);
    expect(JSON.parse(sameNameNoop.stdout)).toEqual({
      ok: true,
      command: "doc.rename",
      nodeId,
      transport: "http",
      data: {
        dryRun: false,
        applied: false,
        unchanged: true,
        oldTitle: "-当前标题",
        newTitle: "-当前标题",
        expectedTitle: "-当前标题",
      },
    });
    assertNoWriteAndNoWs();

    // 6. 标题确有变化但缺失 --yes -> CONFIRMATION_REQUIRED（退出码 4）且零写请求
    server.clearRequests();
    const missingYes = await runCli(
      ["doc", "rename", nodeId, "--title", "  确认门禁新标题  "],
      { env },
    );
    expect(missingYes.exitCode).toBe(4);
    expect(JSON.parse(missingYes.stdout)).toMatchObject({
      ok: false,
      command: "doc.rename",
      errorCode: "CONFIRMATION_REQUIRED",
      details: {
        nodeId,
        oldTitle: "-当前标题",
        newTitle: "确认门禁新标题",
        unchanged: false,
      },
    });
    assertNoWriteAndNoWs();

    // 7. --expected-title 精确匹配 + --yes -> 成功写入并回读核验
    server.clearRequests();
    const casMatchedWrite = await runCli(
      [
        "doc",
        "rename",
        nodeId,
        "--title",
        "CAS 核验通过标题",
        "--expected-title",
        "-当前标题",
        "--yes",
      ],
      { env },
    );
    expect(casMatchedWrite.exitCode).toBe(0);
    expect(JSON.parse(casMatchedWrite.stdout)).toEqual({
      ok: true,
      command: "doc.rename",
      nodeId,
      transport: "http",
      data: {
        dryRun: false,
        applied: true,
        unchanged: false,
        oldTitle: "-当前标题",
        newTitle: "CAS 核验通过标题",
        expectedTitle: "-当前标题",
        verified: true,
        verification: {
          readBackTitle: "CAS 核验通过标题",
          readBackTransport: "http",
        },
      },
    });
    expect(server.wsConnections).toHaveLength(0);
  });

  it("非 adoc 节点返回 UNSUPPORTED_CONTENT_TYPE、404 返回 TARGET_NOT_FOUND、AUTH_MISSING 与 AUTH_EXPIRED 正确映射且零写请求", async () => {
    const server = await startFakeAlidocsServer();
    activeServers.push(server);

    const secretDocAtoken = "DOC_ATOKEN_RENAME_AUTH_SECRET_778899";
    const secretXsrf = "XSRF_RENAME_AUTH_SECRET_445566";
    const secretAccessToken = "ACCESS_TOKEN_RENAME_AUTH_SECRET_112233";

    const nonAdocTypes = [
      { nodeId: "nodeSheetAxls001", htmlContentType: "axls" },
      { nodeId: "nodeBitableAble002", htmlContentType: "able" },
      { nodeId: "nodeMindAmind003", htmlContentType: "amind" },
      { nodeId: "nodeBoardAdraw004", htmlContentType: "adraw" },
      { nodeId: "nodeSlideAppt005", htmlContentType: "appt" },
    ];
    for (const item of nonAdocTypes) {
      server.setDocument({
        nodeId: item.nodeId,
        title: "非文字文档",
        accessToken: secretAccessToken,
        htmlContentType: item.htmlContentType,
        omitCheckpoint: true,
        packageContent: {},
      });
    }

    const sheetPackageNodeId = "nodeSheetPkg006";
    server.setDocument({
      nodeId: sheetPackageNodeId,
      title: "预算表格",
      accessToken: secretAccessToken,
      fileMetaType: 1,
      packageContent: buildAdocPackage([], {
        partType: "application/x-alidocs-sheet",
      }),
    });

    const adocNodeId = "nodeAdocAuthCheck007";
    server.setDocument({
      nodeId: adocNodeId,
      title: "权限检查文档",
      accessToken: secretAccessToken,
      packageContent: buildAdocPackage([]),
    });

    const assertNoSecrets = (res: { stdout: string; stderr: string }) => {
      for (const secret of [secretDocAtoken, secretXsrf, secretAccessToken]) {
        expect(res.stdout).not.toContain(secret);
        expect(res.stderr).not.toContain(secret);
      }
    };

    // 1. 未配置会话 -> AUTH_MISSING（退出码 3，零网络请求）
    const noAuthRes = await runCli(
      ["doc", "rename", adocNodeId, "--title", "新标题", "--yes"],
      {
        env: {
          DTDOC_SESSION_PATH: createTempSessionPath(),
          DTDOC_ALIDOCS_BASE_URL: server.baseUrl,
          DTDOC_COLLAB_BASE_URL: server.baseUrl,
        },
      },
    );
    expect(noAuthRes.exitCode).toBe(3);
    expect(JSON.parse(noAuthRes.stdout)).toMatchObject({
      ok: false,
      command: "doc.rename",
      errorCode: "AUTH_MISSING",
    });
    expect(server.requests).toHaveLength(0);

    const env = createServerEnv(
      server,
      `doc_atoken=${secretDocAtoken}; XSRF-TOKEN=${secretXsrf}`,
    );

    // 2. 非 adoc 节点 -> UNSUPPORTED_CONTENT_TYPE（退出码 5，零写请求）
    for (const nodeId of [...nonAdocTypes.map((t) => t.nodeId), sheetPackageNodeId]) {
      server.clearRequests();
      const res = await runCli(
        ["doc", "rename", nodeId, "--title", "新标题", "--yes"],
        { env },
      );
      expect(res.exitCode).toBe(5);
      expect(JSON.parse(res.stdout)).toMatchObject({
        ok: false,
        command: "doc.rename",
        errorCode: "UNSUPPORTED_CONTENT_TYPE",
      });
      expect(server.requests.filter((r) => r.method === "PUT")).toHaveLength(0);
      expect(server.wsConnections).toHaveLength(0);
      assertNoSecrets(res);
    }

    // 3. 节点不存在 -> TARGET_NOT_FOUND（退出码 5，零写请求）；改名写请求返回 404 亦映射为 TARGET_NOT_FOUND
    server.clearRequests();
    const notFoundRes = await runCli(
      ["doc", "rename", "nodeNotExists404", "--title", "新标题", "--yes"],
      { env },
    );
    expect(notFoundRes.exitCode).toBe(5);
    expect(JSON.parse(notFoundRes.stdout)).toMatchObject({
      ok: false,
      command: "doc.rename",
      errorCode: "TARGET_NOT_FOUND",
    });
    expect(server.requests.filter((r) => r.method === "PUT")).toHaveLength(0);

    const vanishNodeId = "nodeVanishOnPut404";
    server.setDocument({
      nodeId: vanishNodeId,
      title: "即将消失的文档",
      accessToken: secretAccessToken,
      packageContent: buildAdocPackage([]),
      renameBehavior: {
        kind: "http_error",
        status: 404,
        body: "Not Found",
      },
    });
    const putNotFoundRes = await runCli(
      ["doc", "rename", vanishNodeId, "--title", "新标题", "--yes"],
      { env },
    );
    expect(putNotFoundRes.exitCode).toBe(5);
    expect(JSON.parse(putNotFoundRes.stdout)).toMatchObject({
      ok: false,
      command: "doc.rename",
      errorCode: "TARGET_NOT_FOUND",
      details: { httpStatus: 404 },
    });
    assertNoSecrets(putNotFoundRes);

    // 4. 读阶段 302 跳转登录页 -> AUTH_EXPIRED（退出码 3）且跳转 query 参数脱敏
    server.setDocument({
      nodeId: adocNodeId,
      title: "权限检查文档",
      accessToken: secretAccessToken,
      packageContent: buildAdocPackage([]),
      nodePageBehavior: {
        kind: "redirect_login",
        location: "https://login.dingtalk.com/oauth2/auth?token=REDIRECT_SECRET_999",
      },
    });
    const redirectReadRes = await runCli(
      ["doc", "rename", adocNodeId, "--title", "新标题", "--yes"],
      { env },
    );
    expect(redirectReadRes.exitCode).toBe(3);
    expect(JSON.parse(redirectReadRes.stdout)).toMatchObject({
      ok: false,
      command: "doc.rename",
      errorCode: "AUTH_EXPIRED",
      details: {
        httpStatus: 302,
        redirectTarget: "https://login.dingtalk.com/oauth2/auth",
      },
    });
    expect(redirectReadRes.stdout).not.toContain("REDIRECT_SECRET_999");
    assertNoSecrets(redirectReadRes);

    // 5. 写阶段：401/307（含缺失 doc_atoken Cookie）、403 无权限、302 重定向 -> AUTH_EXPIRED
    server.setDocument({
      nodeId: adocNodeId,
      title: "权限检查文档",
      accessToken: secretAccessToken,
      packageContent: buildAdocPackage([]),
    });

    // 5a. Cookie 中缺少 doc_atoken，假服务端返回 401 / errorCode 307
    const missingTokenEnv = createServerEnv(server, `XSRF-TOKEN=${secretXsrf}`);
    const invalidCookieRes = await runCli(
      ["doc", "rename", adocNodeId, "--title", "新标题", "--yes"],
      { env: missingTokenEnv },
    );
    expect(invalidCookieRes.exitCode).toBe(3);
    expect(JSON.parse(invalidCookieRes.stdout)).toMatchObject({
      ok: false,
      command: "doc.rename",
      errorCode: "AUTH_EXPIRED",
      details: { httpStatus: 401 },
    });
    assertNoSecrets(invalidCookieRes);

    // 5b. 无编辑权限（HTTP 403）-> AUTH_EXPIRED
    server.setRenameBehavior({
      kind: "unauthorized",
      status: 403,
      errorCode: "403",
      errorMsg: "P_AUTH_noPermission",
    });
    const forbiddenRes = await runCli(
      ["doc", "rename", adocNodeId, "--title", "新标题", "--yes"],
      { env },
    );
    expect(forbiddenRes.exitCode).toBe(3);
    expect(JSON.parse(forbiddenRes.stdout)).toMatchObject({
      ok: false,
      command: "doc.rename",
      errorCode: "AUTH_EXPIRED",
      details: { httpStatus: 403 },
    });
    assertNoSecrets(forbiddenRes);

    // 5c. 写阶段返回 HTTP 200 但 JSON 业务 payload 报 errorCode: "307" 或 errorMsg: "P_TOKEN_invalidToken" -> AUTH_EXPIRED
    server.setRenameBehavior({
      kind: "business_error",
      status: 200,
      errorCode: "307",
      errorMsg: "P_TOKEN_invalidToken",
    });
    const json307Res = await runCli(
      ["doc", "rename", adocNodeId, "--title", "新标题", "--yes"],
      { env },
    );
    expect(json307Res.exitCode).toBe(3);
    expect(JSON.parse(json307Res.stdout)).toMatchObject({
      ok: false,
      command: "doc.rename",
      errorCode: "AUTH_EXPIRED",
    });
    assertNoSecrets(json307Res);

    server.setRenameBehavior({
      kind: "business_error",
      status: 200,
      errorCode: "999",
      errorMsg: "P_TOKEN_invalidToken",
    });
    const jsonInvalidTokenMsgRes = await runCli(
      ["doc", "rename", adocNodeId, "--title", "新标题", "--yes"],
      { env },
    );
    expect(jsonInvalidTokenMsgRes.exitCode).toBe(3);
    expect(JSON.parse(jsonInvalidTokenMsgRes.stdout)).toMatchObject({
      ok: false,
      command: "doc.rename",
      errorCode: "AUTH_EXPIRED",
    });
    assertNoSecrets(jsonInvalidTokenMsgRes);

    // 5c-2. 写阶段返回 HTTP 200 包装的权限/认证拒绝（errorCode: "403" / P_AUTH_noPermission / 只读无权限提示）-> AUTH_EXPIRED（退出码 3）且零泄露
    const wrappedPermissionErrors = [
      { errorCode: "403", errorMsg: "P_AUTH_noPermission" },
      { errorCode: "401", errorMsg: "UNAUTHORIZED" },
      {
        errorCode: "1001",
        errorMsg: `当前账号没有权限修改文档标题 doc_atoken=${secretDocAtoken}`,
      },
      { errorCode: "1002", errorMsg: "PERMISSION_DENIED" },
    ];
    for (const permErr of wrappedPermissionErrors) {
      server.setRenameBehavior({
        kind: "business_error",
        status: 200,
        errorCode: permErr.errorCode,
        errorMsg: permErr.errorMsg,
      });
      const wrappedPermRes = await runCli(
        ["doc", "rename", adocNodeId, "--title", "新标题", "--yes"],
        { env },
      );
      expect(wrappedPermRes.exitCode).toBe(3);
      expect(JSON.parse(wrappedPermRes.stdout)).toMatchObject({
        ok: false,
        command: "doc.rename",
        errorCode: "AUTH_EXPIRED",
        details: {
          httpStatus: 200,
          serverErrorCode: permErr.errorCode,
        },
      });
      assertNoSecrets(wrappedPermRes);
    }

    // 5e. 写阶段返回登录 HTML 页面 -> AUTH_EXPIRED
    server.setRenameBehavior({
      kind: "http_error",
      status: 200,
      body: "<html><body><script>location.href='https://login.dingtalk.com/oauth2/auth'</script></body></html>",
    });
    const putLoginHtmlRes = await runCli(
      ["doc", "rename", adocNodeId, "--title", "新标题", "--yes"],
      { env },
    );
    expect(putLoginHtmlRes.exitCode).toBe(3);
    expect(JSON.parse(putLoginHtmlRes.stdout)).toMatchObject({
      ok: false,
      command: "doc.rename",
      errorCode: "AUTH_EXPIRED",
    });
    assertNoSecrets(putLoginHtmlRes);

    // 5d. 写阶段 302 重定向到登录页 -> AUTH_EXPIRED 且重定向 query 脱敏
    server.setRenameBehavior({
      kind: "redirect_login",
      location: "https://login.dingtalk.com/oauth2/auth?token=PUT_REDIRECT_SECRET_888",
    });
    const putRedirectRes = await runCli(
      ["doc", "rename", adocNodeId, "--title", "新标题", "--yes"],
      { env },
    );
    expect(putRedirectRes.exitCode).toBe(3);
    expect(JSON.parse(putRedirectRes.stdout)).toMatchObject({
      ok: false,
      command: "doc.rename",
      errorCode: "AUTH_EXPIRED",
      details: {
        httpStatus: 302,
        redirectTarget: "https://login.dingtalk.com/oauth2/auth",
      },
    });
    expect(putRedirectRes.stdout).not.toContain("PUT_REDIRECT_SECRET_888");
    assertNoSecrets(putRedirectRes);
  });

  it("服务端命名校验拒绝映射为 INVALID_ARGUMENT，协议异常与回显凭据 500 映射为 PROTOCOL_ERROR 且 100% 脱敏，写后回读不符返回 WRITE_VERIFICATION_FAILED", async () => {
    const server = await startFakeAlidocsServer();
    activeServers.push(server);

    const secretDocAtoken = "DOC_ATOKEN_ERR_LEAK_GUARD_12345";
    const secretXsrf = "XSRF_ERR_LEAK_GUARD_67890";
    const secretAccessToken = "ACCESS_TOKEN_ERR_LEAK_GUARD_ABCDE";

    const nodeId = "nodeRenameErrorMapping001";
    server.setDocument({
      nodeId,
      title: "初始标题",
      accessToken: secretAccessToken,
      packageContent: buildAdocPackage([]),
    });

    const env = createServerEnv(
      server,
      `doc_atoken=${secretDocAtoken}; XSRF-TOKEN=${secretXsrf}`,
    );

    const assertNoSecrets = (res: { stdout: string; stderr: string }) => {
      for (const secret of [secretDocAtoken, secretXsrf, secretAccessToken]) {
        expect(res.stdout).not.toContain(secret);
        expect(res.stderr).not.toContain(secret);
      }
    };

    // 1. 服务端命名校验拒绝（errorCode 003 / 1311 / B_DOC_NAME_*）-> INVALID_ARGUMENT（退出码 2）
    const namingErrors = [
      { errorCode: "003", errorMsg: "S_ONEPARTY_RemoteServiceError" },
      { errorCode: "1311", errorMsg: "B_DOC_NAME_outOfSizeLimit" },
      { errorCode: "9999", errorMsg: `B_DOC_NAME_illegalChar doc_atoken=${secretDocAtoken}` },
      { errorCode: "4001", errorMsg: "invalid document name: forbidden symbol" },
    ];
    for (const errCase of namingErrors) {
      server.setRenameBehavior({
        kind: "business_error",
        status: 200,
        errorCode: errCase.errorCode,
        errorMsg: errCase.errorMsg,
      });
      const res = await runCli(
        ["doc", "rename", nodeId, "--title", "合法本地标题", "--yes"],
        { env },
      );
      expect(res.exitCode).toBe(2);
      expect(JSON.parse(res.stdout)).toMatchObject({
        ok: false,
        command: "doc.rename",
        errorCode: "INVALID_ARGUMENT",
        details: {
          nodeId,
          serverErrorCode: errCase.errorCode,
        },
      });
      assertNoSecrets(res);
    }

    // 2. 服务端 400 / 300 参数异常 -> PROTOCOL_ERROR（退出码 6）
    server.setRenameBehavior({
      kind: "business_error",
      status: 400,
      errorCode: "300",
      errorMsg: "P_ParamsError",
    });
    const badReqRes = await runCli(
      ["doc", "rename", nodeId, "--title", "新标题A", "--yes"],
      { env },
    );
    expect(badReqRes.exitCode).toBe(6);
    expect(JSON.parse(badReqRes.stdout)).toMatchObject({
      ok: false,
      command: "doc.rename",
      errorCode: "PROTOCOL_ERROR",
      details: {
        httpStatus: 400,
        serverErrorCode: "300",
      },
    });
    assertNoSecrets(badReqRes);

    // 3. 服务端 500 回显 Cookie / XSRF / accessToken -> PROTOCOL_ERROR（退出码 6）且 100% 脱敏
    server.setRenameBehavior({ kind: "echo_error", status: 500 });
    const echo500Res = await runCli(
      ["doc", "rename", nodeId, "--title", "新标题B", "--yes"],
      { env },
    );
    expect(echo500Res.exitCode).toBe(6);
    expect(JSON.parse(echo500Res.stdout)).toMatchObject({
      ok: false,
      command: "doc.rename",
      errorCode: "PROTOCOL_ERROR",
      details: {
        httpStatus: 500,
      },
    });
    assertNoSecrets(echo500Res);

    // 4. 服务端返回 200 isSuccess:true 但写后回读未生效 -> WRITE_VERIFICATION_FAILED（退出码 6）
    server.setRenameBehavior({ kind: "ack_without_persist" });
    const unpersistedRes = await runCli(
      ["doc", "rename", nodeId, "--title", "预期新标题", "--yes"],
      { env },
    );
    expect(unpersistedRes.exitCode).toBe(6);
    expect(JSON.parse(unpersistedRes.stdout)).toMatchObject({
      ok: false,
      command: "doc.rename",
      errorCode: "WRITE_VERIFICATION_FAILED",
      details: {
        nodeId,
        oldTitle: "初始标题",
        expectedNewTitle: "预期新标题",
        readBackTitle: "初始标题",
      },
    });
    assertNoSecrets(unpersistedRes);

    // 5. 服务端返回 200 isSuccess:true 但静默追加 (1) 改写 -> WRITE_VERIFICATION_FAILED（退出码 6）
    server.setRenameBehavior({
      kind: "ack_silent_rewrite",
      rewriteTitle: (name) => `${name} (1)`,
    });
    const silentRewriteRes = await runCli(
      ["doc", "rename", nodeId, "--title", "同目录重名标题", "--yes"],
      { env },
    );
    expect(silentRewriteRes.exitCode).toBe(6);
    expect(JSON.parse(silentRewriteRes.stdout)).toMatchObject({
      ok: false,
      command: "doc.rename",
      errorCode: "WRITE_VERIFICATION_FAILED",
      details: {
        nodeId,
        oldTitle: "初始标题",
        expectedNewTitle: "同目录重名标题",
        readBackTitle: "同目录重名标题 (1)",
      },
    });
    assertNoSecrets(silentRewriteRes);

    // 6. 正常成功场景输出也必须 100% 不泄露凭据
    server.setRenameBehavior({ kind: "ok" });
    const okRes = await runCli(
      ["doc", "rename", nodeId, "--title", "最终安全标题", "--yes"],
      { env },
    );
    expect(okRes.exitCode).toBe(0);
    assertNoSecrets(okRes);
    expect(server.wsConnections).toHaveLength(0);
  });
});
