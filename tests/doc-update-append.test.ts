import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import { adocContentAdapter } from "../src/adapters/adoc/index.js";
import { ContentAdapterRegistry } from "../src/adapters/registry.js";
import type { ContentAdapter } from "../src/adapters/types.js";
import { runCli } from "../src/cli/run-cli.js";
import { buildAdocPackage } from "./helpers/fake-alidocs-http.js";
import {
  startFakeAlidocsServer,
  type FakeAlidocsServer,
} from "./helpers/fake-alidocs-server.js";

const tempDirs: string[] = [];
const activeServers: FakeAlidocsServer[] = [];

function createTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dtdoc-doc-update-test-"));
  tempDirs.push(dir);
  return dir;
}

function createTempSessionPath(): string {
  return path.join(createTempDir(), "session.json");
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

describe("dtdoc doc update --mode append 原生 WebSocket 末尾追加、乐观锁与写后回读", () => {
  it("通过 --content 走完纯 HTTP 读取 -> 原生 WS /create + /limit/edit + /s/delta(t=1) -> ack -> 纯 HTTP 回读校验全链路", async () => {
    const server = await startFakeAlidocsServer();
    activeServers.push(server);

    const nodeId = "nodeAppendHappy001";
    const docKey = "docKey_append_001";
    const accessToken = "ACCESS_TOKEN_APPEND_HAPPY_SECRET_112233";

    server.setDocument({
      nodeId,
      docKey,
      title: "追加测试文档",
      accessToken,
      baseVersion: 2,
      packageContent: buildAdocPackage([
        [
          "h1",
          { uuid: "blk-existing-1" },
          ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, "原有标题"]],
        ],
        [
          "p",
          { uuid: "blk-existing-2" },
          ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, "原有第一段"]],
        ],
      ]),
    });

    const env = {
      DTDOC_SESSION_PATH: createTempSessionPath(),
      DTDOC_ALIDOCS_BASE_URL: server.baseUrl,
      DTDOC_COLLAB_BASE_URL: server.baseUrl,
      DTDOC_COLLAB_WS_URL: server.wsBaseUrl,
      DINGTALK_COOKIE:
        "doc_atoken=DOC_ATOKEN_APPEND_SECRET_445566; XSRF-TOKEN=XSRF_APPEND_SECRET_778899",
    };

    const res = await runCli(
      [
        "doc",
        "update",
        `https://alidocs.dingtalk.com/i/nodes/${nodeId}`,
        "--mode",
        "append",
        "--content",
        "## 新增章节\n\n这是末尾追加的一段正文。",
        "--yes",
      ],
      { env },
    );

    expect(res.exitCode).toBe(0);
    const parsed = JSON.parse(res.stdout);
    expect(parsed).toMatchObject({
      ok: true,
      command: "doc.update",
      nodeId,
      transport: "ws",
      data: {
        mode: "append",
        dryRun: false,
        applied: true,
        baseRevision: 2,
        ackVersion: 3,
        newRevision: 3,
        verified: true,
      },
    });
    expect(parsed.data.addedBlocks).toHaveLength(2);
    expect(parsed.data.addedBlocks[0]).toMatchObject({
      type: "heading",
      text: "新增章节",
    });
    expect(parsed.data.addedBlocks[1]).toMatchObject({
      type: "paragraph",
      text: "这是末尾追加的一段正文。",
    });
    // 每个新块都有唯一 uuid
    expect(parsed.data.addedBlocks[0].blockId).toBeTruthy();
    expect(parsed.data.addedBlocks[1].blockId).toBeTruthy();
    expect(parsed.data.addedBlocks[0].blockId).not.toBe(
      parsed.data.addedBlocks[1].blockId,
    );

    // 验证 WS 线协议结构：1 次建连，/create -> /s/delta（otAlg: aggregation:1.0, stringified operations, t=1, p=[2],[3]）
    expect(server.wsConnections).toHaveLength(1);
    const conn = server.wsConnections[0]!;
    expect(conn.token).toBe(accessToken);
    expect(conn.awpConnectId).toBeTruthy();

    const inboundFrames = conn.frames
      .filter((f) => f.direction === "inbound")
      .map((f) => f.frame);
    expect(inboundFrames.map((f) => f.path)).toEqual(["/create", "/s/delta"]);

    const deltaFrame = inboundFrames[1]!;
    const deltaPayload = deltaFrame.payload as Record<string, unknown>;
    expect(deltaPayload).toMatchObject({
      contextVersion: 2,
      protocolVersion: 1,
      otAlg: "aggregation:1.0",
      type: "normal",
    });
    expect(typeof deltaPayload.operations).toBe("string");
    const ops = JSON.parse(deltaPayload.operations as string) as Array<{
      targetId: string;
      targetType: string;
      value: { t: number; p: number[]; n: unknown[]; v: number; rt: string };
      version: number;
    }>;
    expect(ops).toHaveLength(2);
    expect(ops[0]).toMatchObject({
      targetId: "00000000-0000-0000-0000-000000000001",
      targetType: "application/x-alidocs-word",
      version: 1,
      value: { t: 1, p: [2], v: 1, rt: "body" },
    });
    expect(ops[1]).toMatchObject({
      targetId: "00000000-0000-0000-0000-000000000001",
      targetType: "application/x-alidocs-word",
      version: 1,
      value: { t: 1, p: [3], v: 1, rt: "body" },
    });

    // 验证远端状态真实更新：再执行一次纯 HTTP doc read，应包含原有两块与新增两块且 revision=3
    const readRes = await runCli(["doc", "read", nodeId], { env });
    expect(readRes.exitCode).toBe(0);
    const readJson = JSON.parse(readRes.stdout);
    expect(readJson.data.revision).toBe(3);
    expect(readJson.data.markdown).toBe(
      "# 原有标题\n\n原有第一段\n\n## 新增章节\n\n这是末尾追加的一段正文。",
    );
  });

  it("支持 --content-file 与 stdin（字符串及流）输入，完整转换 Markdown 富文本块（标题/段落/列表/引用/代码块/行内格式）并无损保留既有保留块", async () => {
    const server = await startFakeAlidocsServer();
    activeServers.push(server);

    const nodeId = "nodeAppendRichMd001";
    server.setDocument({
      nodeId,
      title: "富文本追加测试文档",
      baseVersion: 1,
      packageContent: buildAdocPackage([
        [
          "table",
          { uuid: "blk-opaque-table", colsWidth: [200, 200] },
          ["tr", { uuid: "tr-1" }],
        ],
      ]),
    });

    const env = {
      DTDOC_SESSION_PATH: createTempSessionPath(),
      DTDOC_ALIDOCS_BASE_URL: server.baseUrl,
      DTDOC_COLLAB_BASE_URL: server.baseUrl,
      DTDOC_COLLAB_WS_URL: server.wsBaseUrl,
      DINGTALK_COOKIE: "doc_atoken=RICH_APPEND_SECRET_1111; XSRF-TOKEN=XSRF_1111",
    };

    const richMarkdown = [
      "### 三级标题",
      "",
      "含 **加粗**、*斜体*、~~删除线~~、`const a = 1` 和 [钉钉文档](https://alidocs.dingtalk.com) 以及 snake_case_var",
      "",
      "- 无序一",
      "  - 无序嵌套",
      "1. 有序一",
      "2. 有序二",
      "- [ ] 待办事项",
      "- [x] 完成事项",
      "",
      "> 引用第一行",
      "> 引用第二行",
      "",
      "```ts",
      "export function add(a: number, b: number) {",
      "  return a + b;",
      "}",
      "```",
      "",
      "---",
    ].join("\n");

    const mdFile = path.join(createTempDir(), "append.md");
    fs.writeFileSync(mdFile, richMarkdown, "utf8");

    // 1. 通过 --content-file 追加
    const fileRes = await runCli(
      [
        "doc",
        "update",
        nodeId,
        "--mode",
        "append",
        "--content-file",
        mdFile,
        "--yes",
      ],
      { env },
    );
    expect(fileRes.exitCode).toBe(0);
    const fileParsed = JSON.parse(fileRes.stdout);
    expect(fileParsed.data.baseRevision).toBe(1);
    expect(fileParsed.data.newRevision).toBe(2);
    expect(fileParsed.data.verified).toBe(true);
    expect(fileParsed.data.addedBlocks).toHaveLength(11);
    const uniqueIds = new Set(
      fileParsed.data.addedBlocks.map((b: { blockId: string }) => b.blockId),
    );
    expect(uniqueIds.size).toBe(11);

    // 2. 通过 stdin（Readable 流）再次追加
    const stdinStream = Readable.from(["###### 六级小节\n\n", "来自 stdin 的追加段落"]);
    const stdinRes = await runCli(
      ["doc", "update", nodeId, "--mode=append", "--yes"],
      { env, stdin: stdinStream },
    );
    expect(stdinRes.exitCode).toBe(0);
    const stdinParsed = JSON.parse(stdinRes.stdout);
    expect(stdinParsed.data.baseRevision).toBe(2);
    expect(stdinParsed.data.newRevision).toBe(3);
    expect(stdinParsed.data.verified).toBe(true);
    expect(stdinParsed.data.addedBlocks).toHaveLength(2);

    // 3. 回读整篇文档：既有保留块 table 仍在第 0 位，所有追加内容按规范 Markdown 完整还原
    const readRes = await runCli(["doc", "read", nodeId], { env });
    expect(readRes.exitCode).toBe(0);
    const readJson = JSON.parse(readRes.stdout);
    expect(readJson.data.revision).toBe(3);
    expect(readJson.data.hasOpaqueBlocks).toBe(true);
    expect(readJson.data.opaqueBlockCount).toBe(1);
    expect(readJson.data.markdown).toBe(
      [
        '<!-- block:blk-opaque-table type:table subtype:complex_table summary:"含复杂样式、结构或内容" -->',
        "",
        richMarkdown,
        "",
        "###### 六级小节",
        "",
        "来自 stdin 的追加段落",
      ].join("\n"),
    );
  });

  it("对非法参数、缺失内容、互斥内容来源、无效节点引用与缺失会话返回稳定错误码", async () => {
    const sessionPath = createTempSessionPath();
    const envWithCookie = {
      DTDOC_SESSION_PATH: sessionPath,
      DINGTALK_COOKIE: "doc_atoken=VALID_TOKEN_2222; XSRF-TOKEN=XSRF_2222",
    };

    // 1. 缺少 --mode
    const noMode = await runCli(
      ["doc", "update", "nodeValid12345", "--content", "hello", "--yes"],
      { env: envWithCookie },
    );
    expect(noMode.exitCode).toBe(2);
    expect(JSON.parse(noMode.stdout).errorCode).toBe("INVALID_ARGUMENT");

    // 2. 不支持的 --mode
    const badMode = await runCli(
      ["doc", "update", "nodeValid12345", "--mode", "unknown", "--content", "hello"],
      { env: envWithCookie },
    );
    expect(badMode.exitCode).toBe(2);
    expect(JSON.parse(badMode.stdout).errorCode).toBe("INVALID_ARGUMENT");

    // 3. --content 与 --content-file 互斥
    const bothContent = await runCli(
      [
        "doc",
        "update",
        "nodeValid12345",
        "--mode",
        "append",
        "--content",
        "a",
        "--content-file",
        "/tmp/x.md",
      ],
      { env: envWithCookie },
    );
    expect(bothContent.exitCode).toBe(2);
    expect(JSON.parse(bothContent.stdout).errorCode).toBe("INVALID_ARGUMENT");

    // 4. 既未传 --content / --content-file 也无 stdin
    const noContent = await runCli(
      ["doc", "update", "nodeValid12345", "--mode", "append", "--yes"],
      { env: envWithCookie },
    );
    expect(noContent.exitCode).toBe(2);
    expect(JSON.parse(noContent.stdout).errorCode).toBe("INVALID_ARGUMENT");

    // 5. 不存在的 --content-file
    const missingFile = await runCli(
      [
        "doc",
        "update",
        "nodeValid12345",
        "--mode",
        "append",
        "--content-file",
        path.join(createTempDir(), "not-exists.md"),
        "--yes",
      ],
      { env: envWithCookie },
    );
    expect(missingFile.exitCode).toBe(2);
    expect(JSON.parse(missingFile.stdout).errorCode).toBe("INVALID_ARGUMENT");

    // 6. 非法 --revision
    const badRevision = await runCli(
      [
        "doc",
        "update",
        "nodeValid12345",
        "--mode",
        "append",
        "--content",
        "hi",
        "--revision",
        "-3",
      ],
      { env: envWithCookie },
    );
    expect(badRevision.exitCode).toBe(2);
    expect(JSON.parse(badRevision.stdout).errorCode).toBe("INVALID_ARGUMENT");

    // 7. 非法文档节点引用
    const badRef = await runCli(
      [
        "doc",
        "update",
        "https://example.com/i/nodes/abc",
        "--mode",
        "append",
        "--content",
        "hi",
      ],
      { env: envWithCookie },
    );
    expect(badRef.exitCode).toBe(2);
    expect(JSON.parse(badRef.stdout).errorCode).toBe("INVALID_NODE_REF");

    // 8. 未登录返回 AUTH_MISSING
    const noAuth = await runCli(
      ["doc", "update", "nodeValid12345", "--mode", "append", "--content", "hi"],
      { env: { DTDOC_SESSION_PATH: sessionPath } },
    );
    expect(noAuth.exitCode).toBe(3);
    expect(JSON.parse(noAuth.stdout).errorCode).toBe("AUTH_MISSING");
  });

  it("未传 --yes 且非 --dry-run 返回 CONFIRMATION_REQUIRED；--dry-run 返回变更计划且零 WS 建连、Fake Server 状态无变化", async () => {
    const server = await startFakeAlidocsServer();
    activeServers.push(server);

    const nodeId = "nodeAppendSafety001";
    server.setDocument({
      nodeId,
      title: "写前门禁测试文档",
      baseVersion: 4,
      packageContent: buildAdocPackage([
        [
          "p",
          { uuid: "blk-orig" },
          ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, "原始内容"]],
        ],
      ]),
    });

    const env = {
      DTDOC_SESSION_PATH: createTempSessionPath(),
      DTDOC_ALIDOCS_BASE_URL: server.baseUrl,
      DTDOC_COLLAB_BASE_URL: server.baseUrl,
      DTDOC_COLLAB_WS_URL: server.wsBaseUrl,
      DINGTALK_COOKIE: "doc_atoken=SAFETY_SECRET_3333; XSRF-TOKEN=XSRF_3333",
    };

    // 1. 既不传 --dry-run 也不传 --yes -> CONFIRMATION_REQUIRED，零 WS 建连
    const noConfirm = await runCli(
      [
        "doc",
        "update",
        nodeId,
        "--mode",
        "append",
        "--content",
        "未确认的追加内容",
      ],
      { env },
    );
    expect(noConfirm.exitCode).toBe(4);
    const noConfirmJson = JSON.parse(noConfirm.stdout);
    expect(noConfirmJson).toMatchObject({
      ok: false,
      command: "doc.update",
      errorCode: "CONFIRMATION_REQUIRED",
      details: {
        mode: "append",
        nodeId,
        baseRevision: 4,
        addedBlockCount: 1,
      },
    });
    expect(server.wsConnections).toHaveLength(0);
    expect(server.getCurrentRevision(nodeId)).toBe(4);

    // 2. --dry-run 返回结构化变更计划（含新增块预览、baseRevision、风险评估），零 WS 建连，服务端状态无变化
    const dryRunRes = await runCli(
      [
        "doc",
        "update",
        nodeId,
        "--mode",
        "append",
        "--content",
        "## 预览标题\n\n预览正文",
        "--dry-run",
      ],
      { env },
    );
    expect(dryRunRes.exitCode).toBe(0);
    const dryRunJson = JSON.parse(dryRunRes.stdout);
    expect(dryRunJson).toMatchObject({
      ok: true,
      command: "doc.update",
      nodeId,
      transport: "http",
      data: {
        mode: "append",
        dryRun: true,
        applied: false,
        baseRevision: 4,
        currentBlockCount: 1,
        operationCount: 2,
        riskSummary: {
          level: "low",
          affectsOpaqueBlocks: false,
          affectedOpaqueBlocks: [],
        },
      },
    });
    expect(dryRunJson.data.addedBlocks).toHaveLength(2);
    expect(dryRunJson.data.addedBlocks[0]).toMatchObject({
      index: 1,
      type: "heading",
      text: "预览标题",
    });
    expect(dryRunJson.data.addedBlocks[1]).toMatchObject({
      index: 2,
      type: "paragraph",
      text: "预览正文",
    });
    expect(server.wsConnections).toHaveLength(0);
    expect(server.getCurrentRevision(nodeId)).toBe(4);

    // 验证纯 HTTP 回读仍是原始单段内容
    const readRes = await runCli(["doc", "read", nodeId], { env });
    expect(JSON.parse(readRes.stdout).data.markdown).toBe("原始内容");
  });

  it("乐观锁校验：--revision 过期返回 REVISION_CONFLICT，--force 可跳过前置校验，WS 提交期间并发修改亦返回 REVISION_CONFLICT", async () => {
    const server = await startFakeAlidocsServer();
    activeServers.push(server);

    const nodeId = "nodeAppendOptimistic001";
    server.setDocument({
      nodeId,
      title: "乐观锁测试文档",
      baseVersion: 5,
      packageContent: buildAdocPackage([
        [
          "p",
          { uuid: "blk-v5" },
          ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, "第 5 版正文"]],
        ],
      ]),
    });

    const env = {
      DTDOC_SESSION_PATH: createTempSessionPath(),
      DTDOC_ALIDOCS_BASE_URL: server.baseUrl,
      DTDOC_COLLAB_BASE_URL: server.baseUrl,
      DTDOC_COLLAB_WS_URL: server.wsBaseUrl,
      DINGTALK_COOKIE: "doc_atoken=OPT_LOCK_SECRET_4444; XSRF-TOKEN=XSRF_4444",
    };

    // 1. 传入过期 --revision 3（服务端为 5）-> REVISION_CONFLICT，零 WS 建连
    const staleRev = await runCli(
      [
        "doc",
        "update",
        nodeId,
        "--mode",
        "append",
        "--content",
        "过期的追加",
        "--revision",
        "3",
        "--yes",
      ],
      { env },
    );
    expect(staleRev.exitCode).toBe(4);
    expect(JSON.parse(staleRev.stdout)).toMatchObject({
      ok: false,
      command: "doc.update",
      errorCode: "REVISION_CONFLICT",
      details: {
        stage: "pre_check",
        expectedRevision: 3,
        currentRevision: 5,
      },
    });
    expect(server.wsConnections).toHaveLength(0);
    expect(server.getCurrentRevision(nodeId)).toBe(5);

    // 2. 传入 --revision 3 --force --yes -> 跳过前置校验，基于最新 revision=5 提交并升级至 6
    const forcedRes = await runCli(
      [
        "doc",
        "update",
        nodeId,
        "--mode",
        "append",
        "--content",
        "带 --force 跳过前置校验的追加",
        "--revision",
        "3",
        "--force",
        "--yes",
      ],
      { env },
    );
    expect(forcedRes.exitCode).toBe(0);
    expect(JSON.parse(forcedRes.stdout)).toMatchObject({
      ok: true,
      command: "doc.update",
      transport: "ws",
      data: {
        baseRevision: 5,
        expectedRevision: 3,
        forced: true,
        newRevision: 6,
        verified: true,
      },
    });
    expect(server.getCurrentRevision(nodeId)).toBe(6);

    // 3. 传入精确匹配的 --revision 6 --yes -> 正常通过并升级至 7
    const exactRev = await runCli(
      [
        "doc",
        "update",
        nodeId,
        "--mode",
        "append",
        "--content",
        "精确版本追加",
        "--revision",
        "6",
        "--yes",
      ],
      { env },
    );
    expect(exactRev.exitCode).toBe(0);
    expect(JSON.parse(exactRev.stdout).data.newRevision).toBe(7);

    // 4. 模拟提交期间发生并发修改（客户端读到 7，但 /s/delta 到达时服务端已被并发升到 8）-> REVISION_CONFLICT
    server.setWsBehavior({ kind: "concurrent_bump_before_delta", bumpBy: 1 });
    const concurrentConflict = await runCli(
      [
        "doc",
        "update",
        nodeId,
        "--mode",
        "append",
        "--content",
        "并发冲突的追加",
        "--revision",
        "7",
        "--yes",
      ],
      { env },
    );
    expect(concurrentConflict.exitCode).toBe(4);
    expect(JSON.parse(concurrentConflict.stdout)).toMatchObject({
      ok: false,
      command: "doc.update",
      errorCode: "REVISION_CONFLICT",
      details: {
        stage: "ws_submit",
        expectedRevision: 7,
        currentRevision: 8,
      },
    });
  });

  it("写后回读不匹配时返回 WRITE_VERIFICATION_FAILED，且 WS 错误/正常全链路绝不泄露 accessToken、Cookie、XSRF-TOKEN 与 WS token", async () => {
    const server = await startFakeAlidocsServer();
    activeServers.push(server);

    const nodeId = "nodeAppendVerifyAndRedact001";
    const secretAccessToken = "ACCESS_TOKEN_WS_ZERO_LEAK_99887766";
    const secretDocAtoken = "DOC_ATOKEN_WS_ZERO_LEAK_11223344";
    const secretXsrf = "XSRF_WS_ZERO_LEAK_55667788";

    server.setDocument({
      nodeId,
      title: "回读校验与脱敏测试文档",
      accessToken: secretAccessToken,
      baseVersion: 2,
      packageContent: buildAdocPackage([
        [
          "p",
          { uuid: "blk-base" },
          ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, "基准段落"]],
        ],
      ]),
    });

    const env = {
      DTDOC_SESSION_PATH: createTempSessionPath(),
      DTDOC_ALIDOCS_BASE_URL: server.baseUrl,
      DTDOC_COLLAB_BASE_URL: server.baseUrl,
      DTDOC_COLLAB_WS_URL: server.wsBaseUrl,
      DINGTALK_COOKIE: `doc_atoken=${secretDocAtoken}; XSRF-TOKEN=${secretXsrf}`,
    };

    const assertZeroSecretLeak = (stdout: string, stderr: string): void => {
      const combined = `${stdout}\n${stderr}`;
      expect(combined).not.toContain(secretAccessToken);
      expect(combined).not.toContain(secretDocAtoken);
      expect(combined).not.toContain(secretXsrf);
      expect(combined).not.toContain(`token=${secretAccessToken}`);
    };

    // 1. 服务端返回 ack 但未持久化（revision 未递增且新增块缺失）-> WRITE_VERIFICATION_FAILED
    server.setWsBehavior({ kind: "ack_without_persist", ackVersion: 3 });
    const verifyFailNoBump = await runCli(
      [
        "doc",
        "update",
        nodeId,
        "--mode",
        "append",
        "--content",
        "未被持久化的追加",
        "--yes",
      ],
      { env },
    );
    expect(verifyFailNoBump.exitCode).toBe(6);
    expect(JSON.parse(verifyFailNoBump.stdout)).toMatchObject({
      ok: false,
      command: "doc.update",
      errorCode: "WRITE_VERIFICATION_FAILED",
      details: {
        baseRevision: 2,
        ackVersion: 3,
        readBackRevision: 2,
      },
    });
    assertZeroSecretLeak(verifyFailNoBump.stdout, verifyFailNoBump.stderr);

    // 2. 服务端仅递增 revision 但未写入新增块 -> 同样触发 WRITE_VERIFICATION_FAILED
    server.setWsBehavior({
      kind: "ack_without_persist",
      ackVersion: 3,
      bumpRevisionOnly: true,
    });
    const verifyFailMissingBlock = await runCli(
      [
        "doc",
        "update",
        nodeId,
        "--mode",
        "append",
        "--content",
        "修订版本涨了但块丢了",
        "--yes",
      ],
      { env },
    );
    expect(verifyFailMissingBlock.exitCode).toBe(6);
    expect(JSON.parse(verifyFailMissingBlock.stdout)).toMatchObject({
      ok: false,
      command: "doc.update",
      errorCode: "WRITE_VERIFICATION_FAILED",
      details: {
        baseRevision: 2,
        ackVersion: 3,
        readBackRevision: 3,
        matchedBlockCount: 0,
      },
    });
    assertZeroSecretLeak(
      verifyFailMissingBlock.stdout,
      verifyFailMissingBlock.stderr,
    );

    // 3. WS /create 返回 500 并在错误消息中回显 accessToken 与 WS URL token -> PROTOCOL_ERROR 且零泄露
    server.setWsBehavior({ kind: "create_error", status: 500 });
    const createErr = await runCli(
      [
        "doc",
        "update",
        nodeId,
        "--mode",
        "append",
        "--content",
        "触发 create 错误",
        "--yes",
      ],
      { env },
    );
    expect(createErr.exitCode).toBe(6);
    expect(JSON.parse(createErr.stdout)).toMatchObject({
      ok: false,
      command: "doc.update",
      errorCode: "PROTOCOL_ERROR",
    });
    assertZeroSecretLeak(createErr.stdout, createErr.stderr);

    // 4. WS /limit/edit 返回 readonly -> PROTOCOL_ERROR
    server.setWsBehavior({ kind: "limit_edit_denied", editStatus: "readonly" });
    const readonlyErr = await runCli(
      [
        "doc",
        "update",
        nodeId,
        "--mode",
        "append",
        "--content",
        "只读文档写入",
        "--yes",
      ],
      { env },
    );
    expect(readonlyErr.exitCode).toBe(6);
    expect(JSON.parse(readonlyErr.stdout)).toMatchObject({
      ok: false,
      command: "doc.update",
      errorCode: "PROTOCOL_ERROR",
      details: {
        editStatus: "readonly",
      },
    });
    assertZeroSecretLeak(readonlyErr.stdout, readonlyErr.stderr);

    // 5. WS 建连被 4401 关闭 -> AUTH_EXPIRED
    server.setWsBehavior({
      kind: "close_on_connect",
      code: 4401,
      reason: `expired token=${secretAccessToken}`,
    });
    const wsAuthErr = await runCli(
      [
        "doc",
        "update",
        nodeId,
        "--mode",
        "append",
        "--content",
        "鉴权失效写入",
        "--yes",
      ],
      { env },
    );
    expect(wsAuthErr.exitCode).toBe(3);
    expect(JSON.parse(wsAuthErr.stdout)).toMatchObject({
      ok: false,
      command: "doc.update",
      errorCode: "AUTH_EXPIRED",
    });
    assertZeroSecretLeak(wsAuthErr.stdout, wsAuthErr.stderr);

    // 6. 恢复正常后执行成功追加，校验正常 stdout/stderr 亦零凭据泄露
    server.setWsBehavior({ kind: "ok" });
    const okRes = await runCli(
      [
        "doc",
        "update",
        nodeId,
        "--mode",
        "append",
        "--content",
        "恢复后的正常追加",
        "--yes",
      ],
      { env },
    );
    expect(okRes.exitCode).toBe(0);
    expect(JSON.parse(okRes.stdout).data.verified).toBe(true);
    assertZeroSecretLeak(okRes.stdout, okRes.stderr);
  });

  it("对空文档与含未合并 collabDeltas 的文档均按折叠后的最新块数与 revision 精准追加，并拦截空白输入", async () => {
    const server = await startFakeAlidocsServer();
    activeServers.push(server);

    const env = {
      DTDOC_SESSION_PATH: createTempSessionPath(),
      DTDOC_ALIDOCS_BASE_URL: server.baseUrl,
      DTDOC_COLLAB_BASE_URL: server.baseUrl,
      DTDOC_COLLAB_WS_URL: server.wsBaseUrl,
      DINGTALK_COOKIE: "doc_atoken=EDGE_APPEND_SECRET_5555; XSRF-TOKEN=XSRF_5555",
    };

    // 1. 空文档追加 -> 插入索引为 p: [0]
    const emptyNodeId = "nodeAppendEmpty001";
    server.setDocument({
      nodeId: emptyNodeId,
      title: "空白文字文档",
      baseVersion: 1,
      packageContent: buildAdocPackage([]),
    });

    const emptyAppend = await runCli(
      [
        "doc",
        "update",
        emptyNodeId,
        "--mode",
        "append",
        "--content",
        "第一段内容",
        "--yes",
      ],
      { env },
    );
    expect(emptyAppend.exitCode).toBe(0);
    expect(JSON.parse(emptyAppend.stdout).data).toMatchObject({
      baseRevision: 1,
      newRevision: 2,
      insertStartIndex: 0,
      verified: true,
    });

    // 2. 含未合并 collabDeltas 的文档（checkpoint 1 块 v1 + collabDelta 插入 1 块 v2 -> 当前 2 块 v2）
    const deltaNodeId = "nodeAppendWithDeltas001";
    server.setDocument({
      nodeId: deltaNodeId,
      title: "含未合并增量的文档",
      baseVersion: 1,
      packageContent: buildAdocPackage([
        [
          "p",
          { uuid: "blk-cp-1" },
          ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, "初始首段"]],
        ],
      ]),
      collabDeltas: [
        {
          version: 2,
          operations: [
            {
              targetId: "00000000-0000-0000-0000-000000000001",
              targetType: "application/x-alidocs-word",
              value: {
                t: 1,
                p: [1],
                n: [
                  "p",
                  { uuid: "blk-delta-2" },
                  [
                    "span",
                    { "data-type": "text" },
                    ["span", { "data-type": "leaf" }, "未合并增量段落"],
                  ],
                ],
                v: 1,
                rt: "body",
              },
              version: 1,
            },
          ],
        },
      ],
    });

    const deltaAppend = await runCli(
      [
        "doc",
        "update",
        deltaNodeId,
        "--mode",
        "append",
        "--revision",
        "2",
        "--yes",
      ],
      { env, stdin: "第三段（折叠后追加）" },
    );
    expect(deltaAppend.exitCode).toBe(0);
    expect(JSON.parse(deltaAppend.stdout).data).toMatchObject({
      baseRevision: 2,
      newRevision: 3,
      insertStartIndex: 2,
      verified: true,
    });

    const readAfter = await runCli(["doc", "read", deltaNodeId], { env });
    expect(JSON.parse(readAfter.stdout).data.markdown).toBe(
      "初始首段\n\n未合并增量段落\n\n第三段（折叠后追加）",
    );

    // 3. 空白内容被拒绝，返回 INVALID_ARGUMENT 且零 WS 建连
    server.clearWsConnections();
    const blankRes = await runCli(
      [
        "doc",
        "update",
        deltaNodeId,
        "--mode",
        "append",
        "--content",
        "   \n\t  ",
        "--yes",
      ],
      { env },
    );
    expect(blankRes.exitCode).toBe(2);
    expect(JSON.parse(blankRes.stdout).errorCode).toBe("INVALID_ARGUMENT");
    expect(server.wsConnections).toHaveLength(0);
  });

  it("在收到自身 ack 前遇到其他协作者推送的 /s/delta 广播帧（无 mid、不同 mid 或不同 guid）时自动忽略并成功完成写入", async () => {
    const server = await startFakeAlidocsServer();
    activeServers.push(server);

    const nodeId = "nodeAppendCollabPush001";
    server.setDocument({
      nodeId,
      docKey: "docKey_collab_push_001",
      title: "协作者广播干扰测试文档",
      baseVersion: 4,
      packageContent: buildAdocPackage([
        [
          "p",
          { uuid: "blk-base-1" },
          ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, "已有正文"]],
        ],
      ]),
    });
    server.setWsBehavior({ kind: "collaborator_delta_push" });

    const env = {
      DTDOC_SESSION_PATH: createTempSessionPath(),
      DTDOC_ALIDOCS_BASE_URL: server.baseUrl,
      DTDOC_COLLAB_BASE_URL: server.baseUrl,
      DTDOC_COLLAB_WS_URL: server.wsBaseUrl,
      DINGTALK_COOKIE: "doc_atoken=COLLAB_PUSH_SECRET_1234; XSRF-TOKEN=XSRF_COLLAB_1234",
    };

    const res = await runCli(
      [
        "doc",
        "update",
        nodeId,
        "--mode",
        "append",
        "--revision",
        "4",
        "--content",
        "抗协作者广播干扰追加内容",
        "--yes",
      ],
      { env },
    );

    expect(res.exitCode).toBe(0);
    const parsed = JSON.parse(res.stdout);
    expect(parsed).toMatchObject({
      ok: true,
      command: "doc.update",
      nodeId,
      transport: "ws",
      data: {
        mode: "append",
        applied: true,
        baseRevision: 4,
        ackVersion: 5,
        newRevision: 5,
        verified: true,
      },
    });
  });

  it("写侧更新语义通过 ContentAdapter.planUpdate 隔离调度，支持自定义 ContentAdapter 扩展与只读适配器拦截", async () => {
    const server = await startFakeAlidocsServer();
    activeServers.push(server);

    const nodeId = "nodeAdapterWriteIsolation01";
    server.setDocument({
      nodeId,
      docKey: "docKey_adapter_iso_01",
      title: "内容适配器写侧隔离测试",
      baseVersion: 2,
      packageContent: buildAdocPackage([
        [
          "p",
          { uuid: "blk-iso-1" },
          ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, "原文内容"]],
        ],
      ]),
    });

    const env = {
      DTDOC_SESSION_PATH: createTempSessionPath(),
      DTDOC_ALIDOCS_BASE_URL: server.baseUrl,
      DTDOC_COLLAB_BASE_URL: server.baseUrl,
      DTDOC_COLLAB_WS_URL: server.wsBaseUrl,
      DINGTALK_COOKIE: "doc_atoken=ADAPTER_ISO_SECRET_1234; XSRF-TOKEN=XSRF_ISO_1234",
    };

    // 1. adocContentAdapter 暴露标准 planUpdate 与 supportedUpdateModes
    expect(typeof adocContentAdapter.planUpdate).toBe("function");
    expect(adocContentAdapter.supportedUpdateModes).toEqual([
      "append",
      "insert",
      "replace",
      "delete",
      "overwrite",
      "inline",
      "table-style",
      "table-merge",
    ]);

    // 2. 自定义 ContentAdapter 包装 adocContentAdapter 时，doc update 通过其 planUpdate 调度
    let planUpdateCalls = 0;
    const wrappedAdapter: ContentAdapter = {
      ...adocContentAdapter,
      planUpdate(input) {
        planUpdateCalls += 1;
        return adocContentAdapter.planUpdate!(input);
      },
    };
    const customRegistry = new ContentAdapterRegistry();
    customRegistry.register(wrappedAdapter);

    const dryRunRes = await runCli(
      [
        "doc",
        "update",
        nodeId,
        "--mode",
        "append",
        "--content",
        "通过自定义适配器规划追加",
        "--dry-run",
      ],
      { env, adapterRegistry: customRegistry },
    );

    expect(dryRunRes.exitCode).toBe(0);
    expect(planUpdateCalls).toBe(1);
    expect(JSON.parse(dryRunRes.stdout)).toMatchObject({
      ok: true,
      command: "doc.update",
      transport: "http",
      data: {
        mode: "append",
        dryRun: true,
        applied: false,
      },
    });

    // 3. 若注册的 ContentAdapter 未实现 planUpdate（只读适配器），doc update 拒绝写入并返回 UNSUPPORTED_CONTENT_TYPE
    const readOnlyAdapter: ContentAdapter = {
      id: "adoc",
      displayName: "只读测试适配器",
      supportedRawContentTypes: adocContentAdapter.supportedRawContentTypes,
      canHandle: adocContentAdapter.canHandle.bind(adocContentAdapter),
      parse: adocContentAdapter.parse.bind(adocContentAdapter),
    };
    const readOnlyRegistry = new ContentAdapterRegistry();
    readOnlyRegistry.register(readOnlyAdapter);

    const readOnlyRes = await runCli(
      [
        "doc",
        "update",
        nodeId,
        "--mode",
        "append",
        "--content",
        "尝试写入只读适配器",
        "--dry-run",
      ],
      { env, adapterRegistry: readOnlyRegistry },
    );

    expect(readOnlyRes.exitCode).toBe(5);
    expect(JSON.parse(readOnlyRes.stdout)).toMatchObject({
      ok: false,
      command: "doc.update",
      errorCode: "UNSUPPORTED_CONTENT_TYPE",
    });
  });
});
