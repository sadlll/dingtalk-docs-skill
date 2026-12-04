import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import { runCli } from "../src/cli/run-cli.js";
import { buildAdocPackage } from "./helpers/fake-alidocs-http.js";
import {
  startFakeAlidocsServer,
  type FakeAlidocsServer,
} from "./helpers/fake-alidocs-server.js";

const tempDirs: string[] = [];
const activeServers: FakeAlidocsServer[] = [];

function createTempDir(): string {
  const dir = fs.mkdtempSync(
    path.join(os.tmpdir(), "dtdoc-doc-overwrite-test-"),
  );
  tempDirs.push(dir);
  return dir;
}

function createTempSessionPath(): string {
  return path.join(createTempDir(), "session.json");
}

function createEnv(server: FakeAlidocsServer, cookie?: string) {
  return {
    DTDOC_SESSION_PATH: createTempSessionPath(),
    DTDOC_ALIDOCS_BASE_URL: server.baseUrl,
    DTDOC_COLLAB_BASE_URL: server.baseUrl,
    DTDOC_COLLAB_WS_URL: server.wsBaseUrl,
    DINGTALK_COOKIE:
      cookie ??
      "doc_atoken=DOC_ATOKEN_OVERWRITE_SECRET_1122; XSRF-TOKEN=XSRF_OVERWRITE_SECRET_3344",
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

describe("dtdoc doc update --mode overwrite 整篇覆写与保留块防误覆盖护栏", () => {
  it("对不含保留块的非空纯文字文档与空文档执行 --mode overwrite --yes，按从后向前 t=6 删除再 t=1 写入，并通过纯 HTTP 回读校验", async () => {
    const server = await startFakeAlidocsServer();
    activeServers.push(server);

    const nodeId = "nodeOverwritePureText001";
    const oldBlock0 = [
      "h1",
      { uuid: "blk-old-0" },
      ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, "旧标题"]],
    ];
    const oldBlock1 = [
      "p",
      { uuid: "blk-old-1" },
      ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, "旧第一段"]],
    ];
    const oldBlock2 = [
      "p",
      { uuid: "blk-old-2" },
      ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, "旧第二段"]],
    ];

    server.setDocument({
      nodeId,
      docKey: "docKey_overwrite_001",
      title: "纯文字覆写文档",
      baseVersion: 3,
      packageContent: buildAdocPackage([oldBlock0, oldBlock1, oldBlock2]),
    });

    const env = createEnv(server);

    const res = await runCli(
      [
        "doc",
        "update",
        `https://alidocs.dingtalk.com/i/nodes/${nodeId}`,
        "--mode",
        "overwrite",
        "--content",
        "# 全新标题\n\n全新正文段落，包含 **加粗** 与 `code`。\n\n- 要点一\n- 要点二",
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
        mode: "overwrite",
        dryRun: false,
        applied: true,
        baseRevision: 3,
        ackVersion: 4,
        newRevision: 4,
        verified: true,
        overwrittenBlockCount: 3,
        operationCount: 7, // 3 个 t=6 删除 + 4 个 t=1 插入
        riskSummary: {
          affectsOpaqueBlocks: false,
          affectedOpaqueBlocks: [],
        },
      },
    });
    expect(parsed.data.removedBlocks).toHaveLength(3);
    expect(parsed.data.addedBlocks).toHaveLength(4);

    // 验证 WS /s/delta 操作顺序：先从后向前 t=6 删除 [2], [1], [0]（带原节点 n），再 t=1 插入 [0], [1], [2], [3]
    expect(server.wsConnections).toHaveLength(1);
    const inboundDelta = server.wsConnections[0]!.frames
      .filter((f) => f.direction === "inbound")
      .map((f) => f.frame)
      .find((f) => f.path === "/s/delta");
    expect(inboundDelta).toBeDefined();

    const ops = JSON.parse(
      (inboundDelta!.payload as Record<string, unknown>).operations as string,
    ) as Array<{
      targetId: string;
      targetType: string;
      value: { t: number; p: number[]; n: unknown[]; v: number; rt: string };
      version: number;
    }>;

    expect(ops).toHaveLength(7);
    expect(ops.slice(0, 3).map((op) => ({ t: op.value.t, p: op.value.p }))).toEqual([
      { t: 6, p: [2] },
      { t: 6, p: [1] },
      { t: 6, p: [0] },
    ]);
    expect(ops[0]!.value.n).toEqual(oldBlock2);
    expect(ops[1]!.value.n).toEqual(oldBlock1);
    expect(ops[2]!.value.n).toEqual(oldBlock0);

    expect(ops.slice(3).map((op) => ({ t: op.value.t, p: op.value.p }))).toEqual([
      { t: 1, p: [0] },
      { t: 1, p: [1] },
      { t: 1, p: [2] },
      { t: 1, p: [3] },
    ]);

    // 纯 HTTP 回读验证：旧块已全部清除，仅剩全新内容
    const readRes = await runCli(["doc", "read", nodeId, "--format", "json"], {
      env,
    });
    expect(readRes.exitCode).toBe(0);
    const readJson = JSON.parse(readRes.stdout);
    expect(readJson.data.revision).toBe(4);
    expect(readJson.data.blockCount).toBe(4);
    expect(
      readJson.data.blocks.map((b: { blockId: string }) => b.blockId),
    ).not.toContain("blk-old-0");
    expect(readJson.data.markdown).toBe(
      "# 全新标题\n\n全新正文段落，包含 **加粗** 与 `code`。\n\n- 要点一\n- 要点二",
    );

    // 2. 空文档覆写：无需 t=6 删除，直接 t=1 从 p=[0] 写入
    const emptyNodeId = "nodeOverwriteEmpty001";
    server.setDocument({
      nodeId: emptyNodeId,
      docKey: "docKey_overwrite_empty_001",
      title: "空白文字文档",
      baseVersion: 1,
      packageContent: buildAdocPackage([]),
    });
    server.clearWsConnections();

    const emptyRes = await runCli(
      [
        "doc",
        "update",
        emptyNodeId,
        "--mode",
        "overwrite",
        "--content",
        "第一段内容\n\n第二段内容",
        "--yes",
      ],
      { env },
    );
    expect(emptyRes.exitCode).toBe(0);
    const emptyParsed = JSON.parse(emptyRes.stdout);
    expect(emptyParsed.data).toMatchObject({
      mode: "overwrite",
      applied: true,
      baseRevision: 1,
      newRevision: 2,
      verified: true,
      overwrittenBlockCount: 0,
      operationCount: 2,
    });

    const emptyDelta = server.wsConnections[0]!.frames
      .filter((f) => f.direction === "inbound")
      .map((f) => f.frame)
      .find((f) => f.path === "/s/delta");
    const emptyOps = JSON.parse(
      (emptyDelta!.payload as Record<string, unknown>).operations as string,
    ) as Array<{ value: { t: number; p: number[] } }>;
    expect(emptyOps.map((op) => ({ t: op.value.t, p: op.value.p }))).toEqual([
      { t: 1, p: [0] },
      { t: 1, p: [1] },
    ]);

    const emptyRead = await runCli(["doc", "read", emptyNodeId], { env });
    expect(JSON.parse(emptyRead.stdout).data.markdown).toBe(
      "第一段内容\n\n第二段内容",
    );

    // 3. 空白 Markdown 内容拒绝覆写（INVALID_ARGUMENT），零 WS 建连
    server.clearWsConnections();
    const blankContentRes = await runCli(
      [
        "doc",
        "update",
        nodeId,
        "--mode",
        "overwrite",
        "--content",
        "   \n\t  ",
        "--yes",
      ],
      { env },
    );
    expect(blankContentRes.exitCode).toBe(2);
    expect(JSON.parse(blankContentRes.stdout).errorCode).toBe(
      "INVALID_ARGUMENT",
    );
    expect(server.wsConnections).toHaveLength(0);
  });

  it("对含保留块（Opaque Block）的文档未传 --force 时拒绝写入并返回 UNSUPPORTED_OVERWRITE_RISK 及保留块清单（零远端变更）；显式传入 --force --yes 允许覆写并通过回读校验", async () => {
    const server = await startFakeAlidocsServer();
    activeServers.push(server);

    const nodeId = "nodeOverwriteOpaqueGuard001";
    const tableBlock = [
      "table",
      { uuid: "blk-opaque-table", colsWidth: [200, 200] },
      ["tr", { uuid: "tr-1" }],
    ];
    const calloutBlock = [
      "container",
      { uuid: "blk-opaque-callout", subType: "colorBlocks" },
      [
        "p",
        { uuid: "p-inner" },
        ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, "含图片高亮提示"]],
        ["img", { uuid: "callout-img", src: "https://example.com/callout-guard.png" }],
      ],
    ];
    const inlineImgParagraph = [
      "p",
      { uuid: "blk-opaque-img" },
      ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, "配图："]],
      ["img", { src: "https://example.com/a.png" }],
    ];

    server.setDocument({
      nodeId,
      docKey: "docKey_overwrite_opaque_001",
      title: "含保留块的文档",
      baseVersion: 5,
      packageContent: buildAdocPackage([
        [
          "h1",
          { uuid: "blk-heading" },
          ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, "项目复盘"]],
        ],
        tableBlock,
        calloutBlock,
        inlineImgParagraph,
      ]),
    });

    const env = createEnv(server);
    const expectedOpaqueBlocks = [
      {
        blockId: "blk-opaque-table",
        type: "table",
        index: 1,
        reason: "block_table",
      },
      {
        blockId: "blk-opaque-callout",
        type: "callout",
        index: 2,
        reason: "callout_contains_opaque:img",
      },
      {
        blockId: "blk-opaque-img",
        type: "img",
        index: 3,
        reason: "inline_img",
      },
    ];

    // 1. 带 --yes 但未带 --force -> 必须拒绝并返回 UNSUPPORTED_OVERWRITE_RISK，零 WS 建连，远端无变化
    const blockedWithYes = await runCli(
      [
        "doc",
        "update",
        nodeId,
        "--mode",
        "overwrite",
        "--content",
        "# 覆写后纯文本",
        "--yes",
      ],
      { env },
    );
    expect(blockedWithYes.exitCode).toBe(4);
    const blockedWithYesJson = JSON.parse(blockedWithYes.stdout);
    expect(blockedWithYesJson).toMatchObject({
      ok: false,
      command: "doc.update",
      errorCode: "UNSUPPORTED_OVERWRITE_RISK",
      details: {
        nodeId,
        mode: "overwrite",
        opaqueBlockCount: 3,
        overwrittenBlockCount: 4,
        affectedOpaqueBlocks: expectedOpaqueBlocks,
      },
    });
    expect(server.wsConnections).toHaveLength(0);
    expect(server.getCurrentRevision(nodeId)).toBe(5);

    // 2. 既未带 --force 也未带 --yes -> 同样先命中 UNSUPPORTED_OVERWRITE_RISK 护栏，零 WS 建连
    const blockedNoFlags = await runCli(
      [
        "doc",
        "update",
        nodeId,
        "--mode",
        "overwrite",
        "--content",
        "# 覆写后纯文本",
      ],
      { env },
    );
    expect(blockedNoFlags.exitCode).toBe(4);
    expect(JSON.parse(blockedNoFlags.stdout)).toMatchObject({
      ok: false,
      command: "doc.update",
      errorCode: "UNSUPPORTED_OVERWRITE_RISK",
      details: {
        affectedOpaqueBlocks: expectedOpaqueBlocks,
      },
    });
    expect(server.wsConnections).toHaveLength(0);
    expect(server.getCurrentRevision(nodeId)).toBe(5);

    // 验证远端保留块完全完好无损
    const untouchedRead = await runCli(["doc", "read", nodeId], { env });
    const untouchedJson = JSON.parse(untouchedRead.stdout);
    expect(untouchedJson.data.revision).toBe(5);
    expect(untouchedJson.data.hasOpaqueBlocks).toBe(true);
    expect(untouchedJson.data.opaqueBlockCount).toBe(3);

    // 3. 带 --force 但未带 --yes -> 放行保留块护栏，但仍受 --yes 确认门禁阻断，返回 CONFIRMATION_REQUIRED，零 WS 建连
    const forceWithoutYes = await runCli(
      [
        "doc",
        "update",
        nodeId,
        "--mode",
        "overwrite",
        "--content",
        "# 强制覆写后标题\n\n已确认替换全部内容。",
        "--force",
      ],
      { env },
    );
    expect(forceWithoutYes.exitCode).toBe(4);
    expect(JSON.parse(forceWithoutYes.stdout)).toMatchObject({
      ok: false,
      command: "doc.update",
      errorCode: "CONFIRMATION_REQUIRED",
      details: {
        mode: "overwrite",
        riskSummary: {
          level: "high",
          affectsOpaqueBlocks: true,
          affectedOpaqueBlocks: expectedOpaqueBlocks,
        },
      },
    });
    expect(server.wsConnections).toHaveLength(0);
    expect(server.getCurrentRevision(nodeId)).toBe(5);

    // 4. 显式传入 --force --yes -> 允许整篇覆写含保留块的文档并完成回读校验
    const forcedOverwrite = await runCli(
      [
        "doc",
        "update",
        nodeId,
        "--mode",
        "overwrite",
        "--content",
        "# 强制覆写后标题\n\n已确认替换全部内容。",
        "--force",
        "--yes",
      ],
      { env },
    );
    expect(forcedOverwrite.exitCode).toBe(0);
    const forcedJson = JSON.parse(forcedOverwrite.stdout);
    expect(forcedJson).toMatchObject({
      ok: true,
      command: "doc.update",
      nodeId,
      transport: "ws",
      data: {
        mode: "overwrite",
        applied: true,
        forced: true,
        baseRevision: 5,
        ackVersion: 6,
        newRevision: 6,
        verified: true,
        overwrittenBlockCount: 4,
        opaqueBlockCount: 3,
        riskSummary: {
          level: "high",
          affectsOpaqueBlocks: true,
          affectedOpaqueBlocks: expectedOpaqueBlocks,
        },
      },
    });

    // 验证纯 HTTP 回读：原 4 个块（含 3 个保留块）均已清除，文档仅剩 2 个新文本块
    const afterRead = await runCli(["doc", "read", nodeId], { env });
    const afterJson = JSON.parse(afterRead.stdout);
    expect(afterJson.data.revision).toBe(6);
    expect(afterJson.data.hasOpaqueBlocks).toBe(false);
    expect(afterJson.data.opaqueBlockCount).toBe(0);
    expect(afterJson.data.blockCount).toBe(2);
    expect(afterJson.data.markdown).toBe(
      "# 强制覆写后标题\n\n已确认替换全部内容。",
    );
  });

  it("--dry-run 准确预告即将覆盖的块数与保留块风险（即使含保留块且未传 --force 也可预览），且零 WS 建连、远端无变化", async () => {
    const server = await startFakeAlidocsServer();
    activeServers.push(server);

    const env = createEnv(server);

    // 1. 含保留块文档：即使不传 --force，--dry-run 仍成功返回高风险预览与受影响保留块清单
    const opaqueNodeId = "nodeOverwriteDryRunOpaque001";
    server.setDocument({
      nodeId: opaqueNodeId,
      docKey: "docKey_dryrun_opaque",
      title: "预览含保留块文档",
      baseVersion: 7,
      packageContent: buildAdocPackage([
        [
          "p",
          { uuid: "blk-p-1" },
          ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, "段落一"]],
        ],
        [
          "card",
          { uuid: "blk-whiteboard-1", cardType: "whiteboard" },
        ],
        [
          "p",
          { uuid: "blk-comment-1", commentIds: ["c-1"] },
          ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, "带评论段落"]],
        ],
      ]),
    });

    const opaqueDryRun = await runCli(
      [
        "doc",
        "update",
        opaqueNodeId,
        "--mode",
        "overwrite",
        "--content",
        "新内容一\n\n新内容二",
        "--dry-run",
      ],
      { env },
    );
    expect(opaqueDryRun.exitCode).toBe(0);
    const opaqueDryJson = JSON.parse(opaqueDryRun.stdout);
    expect(opaqueDryJson).toMatchObject({
      ok: true,
      command: "doc.update",
      nodeId: opaqueNodeId,
      transport: "http",
      data: {
        mode: "overwrite",
        dryRun: true,
        applied: false,
        baseRevision: 7,
        currentBlockCount: 3,
        overwrittenBlockCount: 3,
        removedBlockCount: 3,
        addedBlockCount: 2,
        opaqueBlockCount: 2,
        requiresForce: true,
        operationCount: 5, // 3 delete + 2 insert
        riskSummary: {
          level: "high",
          affectsOpaqueBlocks: true,
          overwrittenBlockCount: 3,
          addedBlockCount: 2,
          affectedOpaqueBlocks: [
            {
              blockId: "blk-whiteboard-1",
              type: "card",
              index: 1,
              reason: "opaque_block_tag:card",
            },
            {
              blockId: "blk-comment-1",
              type: "comment",
              index: 2,
              reason: "comment_anchor",
            },
          ],
        },
      },
    });
    expect(opaqueDryJson.data.removedBlocks).toHaveLength(3);
    expect(opaqueDryJson.data.addedBlocks).toHaveLength(2);
    expect(server.wsConnections).toHaveLength(0);
    expect(server.getCurrentRevision(opaqueNodeId)).toBe(7);

    // 2. 纯文字文档 --dry-run：准确预告覆写块数，无保留块风险
    const textNodeId = "nodeOverwriteDryRunText001";
    server.setDocument({
      nodeId: textNodeId,
      docKey: "docKey_dryrun_text",
      title: "预览纯文字文档",
      baseVersion: 2,
      packageContent: buildAdocPackage([
        [
          "p",
          { uuid: "blk-t-1" },
          ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, "正文 A"]],
        ],
        [
          "p",
          { uuid: "blk-t-2" },
          ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, "正文 B"]],
        ],
      ]),
    });

    const textDryRun = await runCli(
      [
        "doc",
        "update",
        textNodeId,
        "--mode",
        "overwrite",
        "--content",
        "# 替换后单块标题",
        "--dry-run",
      ],
      { env },
    );
    expect(textDryRun.exitCode).toBe(0);
    expect(JSON.parse(textDryRun.stdout)).toMatchObject({
      ok: true,
      command: "doc.update",
      nodeId: textNodeId,
      transport: "http",
      data: {
        mode: "overwrite",
        dryRun: true,
        applied: false,
        baseRevision: 2,
        currentBlockCount: 2,
        overwrittenBlockCount: 2,
        addedBlockCount: 1,
        opaqueBlockCount: 0,
        requiresForce: false,
        operationCount: 3,
        riskSummary: {
          level: "medium",
          affectsOpaqueBlocks: false,
          overwrittenBlockCount: 2,
          addedBlockCount: 1,
          affectedOpaqueBlocks: [],
        },
      },
    });
    expect(server.wsConnections).toHaveLength(0);
    expect(server.getCurrentRevision(textNodeId)).toBe(2);

    // 3. 空文档 --dry-run：overwrittenBlockCount=0，riskSummary.level="low"
    const emptyNodeId = "nodeOverwriteDryRunEmpty001";
    server.setDocument({
      nodeId: emptyNodeId,
      docKey: "docKey_dryrun_empty",
      title: "预览空白文档",
      baseVersion: 1,
      packageContent: buildAdocPackage([]),
    });

    const emptyDryRun = await runCli(
      [
        "doc",
        "update",
        emptyNodeId,
        "--mode",
        "overwrite",
        "--content",
        "初始段落",
        "--dry-run",
      ],
      { env },
    );
    expect(emptyDryRun.exitCode).toBe(0);
    expect(JSON.parse(emptyDryRun.stdout).data).toMatchObject({
      dryRun: true,
      applied: false,
      overwrittenBlockCount: 0,
      addedBlockCount: 1,
      operationCount: 1,
      riskSummary: {
        level: "low",
        affectsOpaqueBlocks: false,
        overwrittenBlockCount: 0,
        addedBlockCount: 1,
        affectedOpaqueBlocks: [],
      },
    });
    expect(server.wsConnections).toHaveLength(0);
  });

  it("复用 --revision 乐观锁（REVISION_CONFLICT）、--yes 确认门禁（CONFIRMATION_REQUIRED）与写后回读失败校验（WRITE_VERIFICATION_FAILED）", async () => {
    const server = await startFakeAlidocsServer();
    activeServers.push(server);

    const nodeId = "nodeOverwriteSafetyGates001";
    const secretAccessToken = "ACCESS_TOKEN_OVERWRITE_ZERO_LEAK_9911";
    const secretDocAtoken = "DOC_ATOKEN_OVERWRITE_ZERO_LEAK_2233";
    const secretXsrf = "XSRF_OVERWRITE_ZERO_LEAK_4455";

    server.setDocument({
      nodeId,
      docKey: "docKey_overwrite_gates",
      title: "覆写安全门禁测试文档",
      accessToken: secretAccessToken,
      baseVersion: 4,
      packageContent: buildAdocPackage([
        [
          "p",
          { uuid: "blk-gate-old-1" },
          ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, "旧版正文一"]],
        ],
        [
          "p",
          { uuid: "blk-gate-old-2" },
          ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, "旧版正文二"]],
        ],
      ]),
    });

    const env = createEnv(
      server,
      `doc_atoken=${secretDocAtoken}; XSRF-TOKEN=${secretXsrf}`,
    );

    const assertZeroSecretLeak = (stdout: string, stderr: string): void => {
      const combined = `${stdout}\n${stderr}`;
      expect(combined).not.toContain(secretAccessToken);
      expect(combined).not.toContain(secretDocAtoken);
      expect(combined).not.toContain(secretXsrf);
    };

    // 1. --revision 过期 -> REVISION_CONFLICT，零 WS 建连
    const staleRev = await runCli(
      [
        "doc",
        "update",
        nodeId,
        "--mode",
        "overwrite",
        "--content",
        "新版正文",
        "--revision",
        "2",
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
        expectedRevision: 2,
        currentRevision: 4,
      },
    });
    expect(server.wsConnections).toHaveLength(0);
    assertZeroSecretLeak(staleRev.stdout, staleRev.stderr);

    // 2. 纯文字文档未传 --yes（且非 --dry-run）-> CONFIRMATION_REQUIRED，零 WS 建连
    const noConfirm = await runCli(
      [
        "doc",
        "update",
        nodeId,
        "--mode",
        "overwrite",
        "--content",
        "未确认的整篇覆写",
      ],
      { env },
    );
    expect(noConfirm.exitCode).toBe(4);
    expect(JSON.parse(noConfirm.stdout)).toMatchObject({
      ok: false,
      command: "doc.update",
      errorCode: "CONFIRMATION_REQUIRED",
      details: {
        mode: "overwrite",
        nodeId,
        baseRevision: 4,
      },
    });
    expect(server.wsConnections).toHaveLength(0);
    assertZeroSecretLeak(noConfirm.stdout, noConfirm.stderr);

    // 3. 服务端 ack 但仅递增版本、旧块未被替换 -> WRITE_VERIFICATION_FAILED（触发 overwrite verifyReadBack 校验）
    server.setWsBehavior({
      kind: "ack_without_persist",
      ackVersion: 5,
      bumpRevisionOnly: true,
    });
    const verifyFail = await runCli(
      [
        "doc",
        "update",
        nodeId,
        "--mode",
        "overwrite",
        "--content",
        "期望落地的新段落",
        "--revision",
        "4",
        "--yes",
      ],
      { env },
    );
    expect(verifyFail.exitCode).toBe(6);
    const verifyFailJson = JSON.parse(verifyFail.stdout);
    expect(verifyFailJson).toMatchObject({
      ok: false,
      command: "doc.update",
      errorCode: "WRITE_VERIFICATION_FAILED",
      details: {
        mode: "overwrite",
        baseRevision: 4,
        ackVersion: 5,
        readBackRevision: 5,
        matchedBlockCount: 0,
      },
    });
    expect(
      (verifyFailJson.details.reasons as string[]).some((r) =>
        r.includes("blk-gate-old-1"),
      ),
    ).toBe(true);
    assertZeroSecretLeak(verifyFail.stdout, verifyFail.stderr);

    // 4. WS 提交阶段并发修改冲突 -> REVISION_CONFLICT
    server.setWsBehavior({ kind: "concurrent_bump_before_delta", bumpBy: 1 });
    const concurrentConflict = await runCli(
      [
        "doc",
        "update",
        nodeId,
        "--mode",
        "overwrite",
        "--content",
        "并发冲突覆写",
        "--revision",
        "5",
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
        expectedRevision: 5,
        currentRevision: 6,
      },
    });
    assertZeroSecretLeak(concurrentConflict.stdout, concurrentConflict.stderr);

    // 5. 复用 --content-file 与 stdin 输入并携带匹配 --revision 执行整篇覆写
    server.setWsBehavior({ kind: "ok" });
    const mdFile = path.join(createTempDir(), "overwrite.md");
    fs.writeFileSync(mdFile, "## 文件覆写标题\n\n来自文件的新正文。", "utf8");

    const fileRes = await runCli(
      [
        "doc",
        "update",
        nodeId,
        "--mode",
        "overwrite",
        "--content-file",
        mdFile,
        "--revision",
        "6",
        "--yes",
      ],
      { env },
    );
    expect(fileRes.exitCode).toBe(0);
    expect(JSON.parse(fileRes.stdout).data).toMatchObject({
      mode: "overwrite",
      baseRevision: 6,
      newRevision: 7,
      verified: true,
    });
    assertZeroSecretLeak(fileRes.stdout, fileRes.stderr);

    const stdinRes = await runCli(
      ["doc", "update", nodeId, "--mode=overwrite", "--revision", "7", "--yes"],
      {
        env,
        stdin: Readable.from(["# stdin 覆写\n\n", "来自标准输入的最终正文"]),
      },
    );
    expect(stdinRes.exitCode).toBe(0);
    expect(JSON.parse(stdinRes.stdout).data).toMatchObject({
      mode: "overwrite",
      baseRevision: 7,
      newRevision: 8,
      verified: true,
    });
    assertZeroSecretLeak(stdinRes.stdout, stdinRes.stderr);

    const finalRead = await runCli(["doc", "read", nodeId], { env });
    expect(JSON.parse(finalRead.stdout).data.markdown).toBe(
      "# stdin 覆写\n\n来自标准输入的最终正文",
    );
  });
});
