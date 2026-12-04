import { afterEach, describe, expect, it } from "vitest";
import { runCli } from "../src/cli/run-cli.js";
import type { FoldDeltasResult } from "../src/doc/delta-folder.js";
import { buildAdocPackage } from "./helpers/fake-alidocs-http.js";
import { createTestServerHarness } from "./helpers/test-env.js";

const harness = createTestServerHarness({
  tempDirPrefix: "dtdoc-replace-range-test-",
  cookieHeader: "doc_atoken=REPLACE_RANGE_TEST_TOKEN; XSRF-TOKEN=REPLACE_RANGE_TEST_XSRF",
});

const first = ["p", { uuid: "blk-first" }, "起始段落"];
const last = ["p", {}, "无 UUID 的末尾段落"];
const keptPluginId = "part-kept-flowchart";
const keptPluginType = "application/x-alidocs-plugin-flowchart";
const keptPlugin = {
  id: keptPluginId,
  type: keptPluginType,
  version: 1,
  data: { mxGraphModel: { mxCellMap: { "2": { value: "保留节点" } } } },
};
const keptFlowchart = [
  "card",
  { uuid: "blk-kept-flowchart", cardType: "hetu", metadata: { id: keptPluginId, type: keptPluginType } },
];
const targetCard = ["card", { uuid: "blk-target-card", cardType: "whiteboard", title: "旧白板" }];
const targetText = ["p", { uuid: "blk-target-text" }, "旧说明"];

async function setup() {
  const server = await harness.startServer();
  const nodeId = "nodeReplaceMixedRange001";
  server.setDocument({
    nodeId,
    baseVersion: 8,
    packageContent: buildAdocPackage([first, targetCard, targetText, keptFlowchart, last], {
      extraParts: { [keptPluginId]: keptPlugin },
    }),
  });
  const env = harness.createTestEnv(server);
  return {
    server,
    update: (args: string[], mode = "replace") =>
      runCli(["doc", "update", nodeId, "--mode", mode, ...args], { env }),
    read: () => runCli(["doc", "read", nodeId, "--format", "json"], { env }),
  };
}

const mixedRange = ["--start-block-id=blk-target-card", "--end-block-id=blk-target-text"];

function readDeltaOperations(server: Awaited<ReturnType<typeof harness.startServer>>) {
  expect(server.wsConnections).toHaveLength(1);
  const frames = server.wsConnections[0]!.frames.filter(({ direction }) => direction === "inbound");
  expect(frames.map(({ frame }) => frame.path)).toEqual(["/create", "/s/delta"]);
  const payload = frames[1]!.frame.payload as { operations: string };
  return JSON.parse(payload.operations);
}

afterEach(async () => {
  await harness.cleanup();
});

describe("doc update --mode replace 连续区间", () => {
  it("将连续 7 个块一次原子替换为原生表格，并保留其他顶层内容", async () => {
    const server = await harness.startServer();
    const nodeId = "nodeReplaceSevenBlocks001";
    const opening = ["p", { uuid: "blk-opening" }, "开头"];
    const ending = ["p", {}, "无 UUID 的尾段"];
    const targets = Array.from({ length: 7 }, (_, i) => [
      "p", { uuid: `source-${i + 1}` }, `源码 ${i + 1}`,
    ]);
    server.setDocument({
      nodeId,
      baseVersion: 8,
      packageContent: buildAdocPackage([
        opening, "raw-before", ...targets.slice(0, 3), "raw-inside",
        ...targets.slice(3), ending,
      ]),
    });

    const env = harness.createTestEnv(server);
    const table = "| 仓库 | 地址 |\n| --- | --- |\n| dtdoc | https://example.com/dtdoc |";
    const result = await runCli([
      "doc", "update", nodeId, "--mode", "replace",
      "--start-block-id", "source-1", "--end-block-id=source-7",
      "--content", table, "--revision", "8", "--yes",
    ], { env });

    expect(result.exitCode, result.stdout).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({
      transport: "ws",
      data: {
        locator: "range",
        targetIndex: 2,
        operationCount: 8,
        newRevision: 9,
        verification: { readBackTransport: "http", matchedBlockCount: 3 },
      },
    });
    expect(readDeltaOperations(server)).toEqual([
      ...[9, 8, 7, 6, 4, 3, 2].map((index) =>
        expect.objectContaining({ value: expect.objectContaining({ t: 6, p: [index] }) }),
      ),
      expect.objectContaining({ value: expect.objectContaining({ t: 1, p: [2] }) }),
    ]);

    const read = await runCli(["doc", "read", nodeId, "--format", "json"], { env });
    expect(read.exitCode, read.stdout).toBe(0);
    expect(JSON.parse(read.stdout).data.blocks).toEqual([
      expect.objectContaining({ raw: opening, index: 0 }),
      expect.objectContaining({ markdown: table, type: "table", index: 2 }),
      expect.objectContaining({ raw: ending, index: 4, blockId: "block-4" }),
    ]);
  });

  it("预览包含保留块的区间，确认后一次替换为四类富文本块并保留区间外内容", async () => {
    const { server, update, read } = await setup();
    const content = [
      "| 项目 | 公式 |\n| --- | --- |\n| 用时 | $O(n)$ |",
      "```mermaid\ngraph LR\n  Plan --> Ship\n```",
      "> [!TIP]\n> 检查回读。",
      "$$x^2 + y^2 = z^2$$",
    ].join("\n\n");
    const args = [...mixedRange, "--content", content];
    const affectedOpaqueBlocks = [{
      blockId: "blk-target-card", type: "card", index: 1,
      reason: expect.any(String), subtype: "whiteboard", summary: "旧白板",
    }];
    const removedBlocks = [
      { blockId: "blk-target-card", index: 1 },
      { blockId: "blk-target-text", index: 2 },
    ];
    const addedBlocks = [
      { type: "table", index: 1 }, { type: "text_diagram", index: 2 },
      { type: "callout", index: 3 }, { type: "paragraph", index: 4 },
    ];

    const preview = await update([...args, "--dry-run"]);
    expect(preview.exitCode, preview.stdout).toBe(0);
    expect(JSON.parse(preview.stdout)).toMatchObject({
      transport: "http",
      data: {
        applied: false, targetBlocks: removedBlocks, removedBlocks, addedBlocks,
        removedBlockCount: 2, operationCount: 9,
        riskSummary: { level: "high", affectsOpaqueBlocks: true, affectedOpaqueBlocks },
      },
    });

    const blocked = await update([...args, "--yes"]);
    expect(blocked.exitCode, blocked.stdout).toBe(4);
    expect(JSON.parse(blocked.stdout)).toMatchObject({
      errorCode: "OPAQUE_BLOCK_PROTECTED", details: { affectedOpaqueBlocks },
    });
    const unconfirmed = await update([...args, "--force"]);
    expect(unconfirmed.exitCode, unconfirmed.stdout).toBe(4);
    expect(JSON.parse(unconfirmed.stdout)).toMatchObject({
      errorCode: "CONFIRMATION_REQUIRED", details: { removedBlocks, addedBlocks, removedBlockCount: 2 },
    });
    expect(server.wsConnections).toHaveLength(0);

    const result = await update([...args, "--force", "--yes"]);
    expect(result.exitCode, result.stdout).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({
      transport: "ws",
      data: {
        newRevision: 9, verified: true, removedBlocks, addedBlocks, removedBlockCount: 2,
        verification: { readBackTransport: "http", matchedBlockCount: 7 },
      },
    });
    const operations = readDeltaOperations(server);
    expect(operations.slice(0, 6)).toEqual([
      expect.objectContaining({ value: expect.objectContaining({ t: 6, p: [2], n: targetText }), groupKey: "host" }),
      expect.objectContaining({ value: expect.objectContaining({ t: 6, p: [1], n: targetCard }), groupKey: "host" }),
      ...[1, 2, 3, 4].map((index) => expect.objectContaining({
        value: expect.objectContaining({ t: 1, p: [index] }), groupKey: "host",
      })),
    ]);
    expect(operations.slice(6)).toEqual(["formula", "text-diagram", "formula"].map((type) =>
      expect.objectContaining({
        groupKey: "host",
        targetType: `application/x-alidocs-plugin-${type}`,
        value: expect.objectContaining({ type: "init_we_plugin" }),
      }),
    ));

    const readBack = await read();
    expect(readBack.exitCode, readBack.stdout).toBe(0);
    const { blocks } = JSON.parse(readBack.stdout).data;
    expect(blocks.slice(1, 5).map((block: { markdown: string }) => block.markdown).join("\n\n")).toBe(content);
    expect([blocks[0].raw, blocks[5].raw, blocks[6].raw]).toEqual([first, keptFlowchart, last]);
    expect(blocks[5]).toMatchObject({ opaqueSubtype: "flowchart", opaqueSummary: "保留节点" });
  });

  it("起止块相同时按单块区间替换", async () => {
    const { server, update } = await setup();
    const result = await update([
      "--start-block-id=blk-target-text", "--end-block-id=blk-target-text", "--content=新段落", "--yes",
    ]);
    expect(result.exitCode, result.stdout).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({
      data: {
        removedBlocks: [{ blockId: "blk-target-text", index: 2 }],
        addedBlocks: [{ text: "新段落", index: 2 }], operationCount: 2, verified: true,
      },
    });
    expect(readDeltaOperations(server)).toHaveLength(2);
  });

  it.each([
    ["replace", ["--start-block-id=blk-first"]],
    ["replace", ["--end-block-id=blk-first"]],
    ["replace", ["--start-block-id=", "--end-block-id=blk-first"]],
    ["replace", [...mixedRange, "--block-id=blk-first"]],
    ["replace", [...mixedRange, "--match=起始段落"]],
    ["replace", ["--block-id=blk-first", "--block-id=blk-target-text"]],
    ["replace", ["--block-id=blk-first,blk-target-text"]],
    ...["append", "overwrite"].flatMap((mode) => [
      [mode, mixedRange], [mode, ["--block-id=blk-first"]], [mode, ["--match=起始段落"]],
    ] as const),
    ["insert", [...mixedRange, "--position=before"]],
  ] as const)("%s 拒绝不兼容的定位参数 %j", async (mode, args) => {
    const { server, update } = await setup();
    const result = await update([...args, "--content=不应写入", "--force", "--yes"], mode);
    expect(result.exitCode, result.stdout).toBe(2);
    expect(JSON.parse(result.stdout).errorCode).toBe("INVALID_ARGUMENT");
    expect(server.requests).toHaveLength(0);
    expect(server.wsConnections).toHaveLength(0);
  });

  it.each([
    ["blk-missing", "blk-target-text", "TARGET_NOT_FOUND", 5],
    ["blk-first", "blk-missing", "TARGET_NOT_FOUND", 5],
    ["blk-target-text", "blk-target-card", "INVALID_ARGUMENT", 2],
  ] as const)("区间 %s 到 %s 校验失败时零 WebSocket 建连", async (start, end, errorCode, exitCode) => {
    const { server, update } = await setup();
    const result = await update([
      "--start-block-id", start, "--end-block-id", end, "--content=不应写入", "--force", "--yes",
    ]);
    expect(result.exitCode, result.stdout).toBe(exitCode);
    expect(JSON.parse(result.stdout).errorCode).toBe(errorCode);
    expect(server.wsConnections).toHaveLength(0);
  });

  it("回读发现非目标保留块的插件 part 被改变时报告写入校验失败", async () => {
    const { server, update } = await setup();
    server.setWsBehavior({
      kind: "ack_mutate_persisted_document",
      mutateDocument({ parts }: FoldDeltasResult) {
        parts[keptPluginId]!.data = { mxGraphModel: {} };
      },
    });
    const result = await update([...mixedRange, "--content=新内容", "--force", "--yes"]);
    expect(result.exitCode, result.stdout).toBe(6);
    expect(JSON.parse(result.stdout)).toMatchObject({
      errorCode: "WRITE_VERIFICATION_FAILED",
      details: { reasons: expect.arrayContaining([expect.stringContaining(keptPluginId)]) },
    });
    expect(server.wsConnections).toHaveLength(1);
  });

  it("确认后丢失新增公式 part 时报告写入校验失败", async () => {
    const { server, update } = await setup();
    server.setWsBehavior({ kind: "ack_drop_plugin_parts" });
    const lostPart = await update([...mixedRange, "--content=$$x^2$$", "--force", "--yes"]);
    expect(lostPart.exitCode, lostPart.stdout).toBe(6);
    expect(JSON.parse(lostPart.stdout)).toMatchObject({
      errorCode: "WRITE_VERIFICATION_FAILED",
      details: { reasons: expect.arrayContaining([expect.stringContaining("回读文档缺少插件 part")]) },
    });

  });

  it("回读发现仍存在区间内旧块时报告写入校验失败", async () => {
    const { server, update } = await setup();
    server.setWsBehavior({
      kind: "ack_mutate_persisted_document",
      mutateDocument({ body }: FoldDeltasResult) {
        body.push(targetText);
      },
    });
    const retainedTarget = await update([...mixedRange, "--content=新段落", "--force", "--yes"]);
    expect(retainedTarget.exitCode, retainedTarget.stdout).toBe(6);
    expect(JSON.parse(retainedTarget.stdout)).toMatchObject({
      errorCode: "WRITE_VERIFICATION_FAILED",
      details: { reasons: expect.arrayContaining([expect.stringContaining("旧目标块 uuid=blk-target-text")]) },
    });
    expect(server.wsConnections).toHaveLength(1);
  });
});
