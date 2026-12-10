import { afterEach, describe, expect, it } from "vitest";
import { runCli, type StdinInput } from "../src/cli/run-cli.js";
import type { FoldDeltasResult } from "../src/doc/delta-folder.js";
import {
  deleteUpdateModeHandler,
  DingTalkHttpClient,
  loadWebSession,
  readDocumentNode,
  resolveRuntimeConfig,
  SecretRedactor,
} from "../src/index.js";
import { buildAdocPackage } from "./helpers/fake-alidocs-http.js";
import { createTestServerHarness } from "./helpers/test-env.js";

const harness = createTestServerHarness({
  tempDirPrefix: "dtdoc-delete-test-",
  cookieHeader: "doc_atoken=DELETE_TEST_TOKEN; XSRF-TOKEN=DELETE_TEST_XSRF",
});

const first = ["p", { uuid: "blk-first" }, "首段"];
const example = ["p", { uuid: "blk-example" }, "待删除的示例"];
const blank = ["p", { uuid: "blk-blank" }];
const targetCard = [
  "card",
  { uuid: "blk-target-card", cardType: "whiteboard", title: "旧白板" },
  "白板内容",
];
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
const last = ["p", {}, "无 UUID 的末尾段落"];

async function setup(blocks: unknown[] = [first, example, keptFlowchart, blank, targetCard, last]) {
  const server = await harness.startServer();
  const nodeId = "nodeDeleteMixedBlocks001";
  server.setDocument({
    nodeId,
    baseVersion: 8,
    packageContent: buildAdocPackage(blocks, { extraParts: { [keptPluginId]: keptPlugin } }),
  });
  const env = harness.createTestEnv(server);
  return {
    server,
    env,
    nodeId,
    update: (args: string[], stdin?: StdinInput) =>
      runCli(["doc", "update", nodeId, "--mode", "delete", ...args], { env, stdin }),
    read: () => runCli(["doc", "read", nodeId, "--format", "json"], { env }),
  };
}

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

describe("doc update --mode delete", () => {
  it("预览并确认后一次删除分散目标，保留其他普通块与保留块，且不读取 stdin", async () => {
    const { server, update, read } = await setup();
    const args = ["--block-id", "blk-target-card, blk-blank", "--block-id=blk-example", "--revision=8"];
    const stdin = {
      [Symbol.asyncIterator](): never {
        throw new Error("delete 不应读取 stdin");
      },
    };
    const removedBlocks = [
      { blockId: "blk-example", index: 1 },
      { blockId: "blk-blank", index: 3 },
      { blockId: "blk-target-card", index: 4 },
    ];
    const affectedOpaqueBlocks = [{
      blockId: "blk-target-card", type: "card", index: 4,
      reason: expect.any(String), subtype: "whiteboard", summary: "旧白板",
    }];

    const preview = await update([...args, "--dry-run"], stdin);
    expect(preview.exitCode, preview.stdout).toBe(0);
    expect(JSON.parse(preview.stdout)).toMatchObject({
      transport: "http",
      data: {
        mode: "delete",
        applied: false,
        baseRevision: 8,
        targetBlocks: removedBlocks,
        removedBlocks,
        removedBlockCount: 3,
        addedBlocks: [],
        operationCount: 3,
        riskSummary: { level: "high", affectsOpaqueBlocks: true, affectedOpaqueBlocks },
      },
    });

    const blocked = await update([...args, "--yes"], stdin);
    expect(blocked.exitCode, blocked.stdout).toBe(4);
    expect(JSON.parse(blocked.stdout)).toMatchObject({
      errorCode: "OPAQUE_BLOCK_PROTECTED", details: { affectedOpaqueBlocks },
    });

    const unconfirmed = await update([...args, "--force"], stdin);
    expect(unconfirmed.exitCode, unconfirmed.stdout).toBe(4);
    expect(JSON.parse(unconfirmed.stdout)).toMatchObject({
      errorCode: "CONFIRMATION_REQUIRED",
      details: { removedBlocks, addedBlocks: [], removedBlockCount: 3, operationCount: 3 },
    });
    expect(server.wsConnections).toHaveLength(0);
    server.clearRequests();

    const result = await update([...args, "--force", "--yes"], stdin);
    expect(result.exitCode, result.stdout).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({
      transport: "ws",
      data: {
        newRevision: 9, verified: true, removedBlocks, addedBlocks: [], removedBlockCount: 3,
        verification: { readBackTransport: "http", matchedBlockCount: 3 },
      },
    });
    expect(server.requests.filter(({ url }) => url === "/api/document/data")).toHaveLength(2);
    expect(readDeltaOperations(server)).toEqual([
      expect.objectContaining({ value: expect.objectContaining({ t: 6, p: [4], n: targetCard }) }),
      expect.objectContaining({ value: expect.objectContaining({ t: 6, p: [3], n: blank }) }),
      expect.objectContaining({ value: expect.objectContaining({ t: 6, p: [1], n: example }) }),
    ]);

    const readBack = await read();
    expect(readBack.exitCode, readBack.stdout).toBe(0);
    expect(JSON.parse(readBack.stdout).data.blocks).toEqual([
      expect.objectContaining({ raw: first }),
      expect.objectContaining({ raw: keptFlowchart, opaqueSubtype: "flowchart", opaqueSummary: "保留节点" }),
      expect.objectContaining({ raw: last }),
    ]);
  });

  it("阻断删除只有压缩形态脚注锚点的保留块", async () => {
    const footnote = [
      "p", { uuid: "blk-footnote" },
      ["span", { "data-type": "text" }, ["span", { "data-type": "leaf", refs: { value: ["sample-footnote"] } }, "[1]"]],
    ];
    const { server, update, read } = await setup([first, footnote]);

    const blocked = await update(["--block-id", "blk-footnote", "--yes"]);
    expect(blocked.response, blocked.stdout).toMatchObject({
      ok: false,
      errorCode: "OPAQUE_BLOCK_PROTECTED",
      details: { affectedOpaqueBlocks: [{ blockId: "blk-footnote", type: "footnote" }] },
    });
    expect((await read()).response).toMatchObject({
      ok: true,
      data: { revision: 8, blocks: [{ raw: first }, { opaque: true, raw: footnote }] },
    });
    expect(server.wsConnections).toHaveLength(0);
  });

  it.each([
    { args: [] },
    { args: ["--block-id", "--yes"] },
    { args: ["--block-id="] },
    { args: ["--block-id=,blk-example"] },
    { args: ["--block-id=blk-example,"] },
    { args: ["--block-id=blk-example, ,blk-blank"] },
    { args: ["--block-id=blk-example,blk-example"] },
    { args: ["--block-id=blk-example,blk-blank", "--block-id= blk-blank "] },
    { args: ["--block-id=blk-example", "--match=示例"] },
    { args: ["--block-id=blk-example", "--start-block-id=blk-example", "--end-block-id=blk-blank"] },
    { args: ["--match=示例", "--start-block-id=blk-example", "--end-block-id=blk-blank"] },
    { args: ["--start-block-id=blk-example"] },
    { args: ["--end-block-id=blk-blank"] },
    { args: ["--match= "] },
    { args: ["--block-id=blk-example", "--position=before"] },
  ])("在读取文档前拒绝无效目标参数 $args", async ({ args }) => {
    const { server, update } = await setup();
    const result = await update([...args, "--yes"]);
    expect(result.exitCode, result.stdout).toBe(2);
    expect(JSON.parse(result.stdout).errorCode).toBe("INVALID_ARGUMENT");
    expect(server.requests).toHaveLength(0);
    expect(server.wsConnections).toHaveLength(0);
  });

  it.each(["--content=新内容", "--content=", "--content-file=/不存在"])("立即拒绝内容参数 %s", async (option) => {
    const { server, update } = await setup();
    const result = await update(["--block-id=blk-example", option, "--yes"]);
    expect(result.exitCode, result.stdout).toBe(2);
    expect(JSON.parse(result.stdout)).toMatchObject({
      errorCode: "INVALID_ARGUMENT", message: expect.stringContaining("delete 模式不接受"),
    });
    expect(server.requests).toHaveLength(0);
    expect(server.wsConnections).toHaveLength(0);
  });

  it.each([
    { markdownContent: "误传内容" },
    { position: "before" as const },
  ])("直接调用 delete 处理程序也拒绝无关参数 %j", async (overrides) => {
    const { server, env, nodeId } = await setup();
    const config = resolveRuntimeConfig(env);
    const redactor = new SecretRedactor();
    const session = loadWebSession(config.sessionPath, config.cookieEnv, redactor)!;
    const httpClient = new DingTalkHttpClient({ config, session, redactor });
    const current = await readDocumentNode({ nodeId, httpClient });

    expect(() => deleteUpdateModeHandler.plan({
      nodeId,
      current,
      markdownContent: "",
      dryRun: true,
      force: false,
      blockId: "blk-example",
      ...overrides,
    })).toThrow(expect.objectContaining({ errorCode: "INVALID_ARGUMENT" }));
    expect(server.wsConnections).toHaveLength(0);
  });

  it("一次报告批量定位中全部缺失的块，且零 WebSocket 建连", async () => {
    const { server, update, read } = await setup();
    const result = await update(["--block-id=blk-example,missing-one", "--block-id=missing-two", "--yes"]);
    expect(result.exitCode, result.stdout).toBe(5);
    expect(JSON.parse(result.stdout)).toMatchObject({
      errorCode: "TARGET_NOT_FOUND", details: { missingBlockIds: ["missing-one", "missing-two"] },
    });
    expect(server.wsConnections).toHaveLength(0);
    const current = await read();
    expect(JSON.parse(current.stdout).data).toMatchObject({
      revision: 8,
      blocks: expect.arrayContaining([expect.objectContaining({ raw: example })]),
    });
  });

  it("已存在的文档块标识发生冲突时拒绝连带删除", async () => {
    const duplicate = ["p", { uuid: "blk-example" }, "另一个文档块"];
    const { server, update } = await setup([first, example, duplicate, last]);
    const result = await update(["--block-id=blk-example", "--yes"]);
    expect(result.exitCode, result.stdout).toBe(2);
    expect(JSON.parse(result.stdout)).toMatchObject({
      errorCode: "INVALID_ARGUMENT",
      details: { ambiguousBlockIds: ["blk-example"] },
    });
    expect(server.wsConnections).toHaveLength(0);
  });

  it.each([
    ["dup", "end"],
    ["keep", "dup"],
  ])("拒绝指向重复块标识的区间 %s 到 %s，且不建立 WebSocket", async (start, end) => {
    const { server, update } = await setup([
      ["p", { uuid: "dup" }, "较早的重复块"],
      ["p", { uuid: "keep" }, "应保留"],
      ["p", { uuid: "dup" }, "较晚的重复块"],
      ["p", { uuid: "end" }, "终点"],
      last,
    ]);
    const result = await update(["--start-block-id", start, "--end-block-id", end, "--yes"]);
    expect(server.wsConnections).toHaveLength(0);
    expect(result.exitCode, result.stdout).toBe(2);
    expect(JSON.parse(result.stdout)).toMatchObject({
      errorCode: "INVALID_ARGUMENT", details: { ambiguousBlockIds: ["dup"] },
    });
  });

  it("拒绝将 --dry-run 当成缺省的 --match，允许等号形式的字面值", async () => {
    const { server, update } = await setup([first, ["p", { uuid: "flag" }, "--dry-run"], last]);
    const rejected = await update(["--match", "--dry-run", "--yes"]);
    expect(server.wsConnections).toHaveLength(0);
    expect(server.requests).toHaveLength(0);
    expect(rejected.exitCode, rejected.stdout).toBe(2);
    expect(JSON.parse(rejected.stdout)).toMatchObject({
      errorCode: "INVALID_ARGUMENT", message: expect.stringContaining("--match"),
    });

    const preview = await update(["--match=--dry-run", "--dry-run"]);
    expect(preview.exitCode, preview.stdout).toBe(0);
    expect(JSON.parse(preview.stdout).data).toMatchObject({
      applied: false, removedBlocks: [{ blockId: "flag" }],
    });
    expect(server.wsConnections).toHaveLength(0);
  });

  it("删除闭区间内两个端点及其间的文档块", async () => {
    const { server, update, read } = await setup([first, example, blank, targetCard, last]);
    const result = await update([
      "--start-block-id", "blk-example", "--end-block-id=blk-target-card", "--force", "--yes",
    ]);
    expect(result.exitCode, result.stdout).toBe(0);
    expect(JSON.parse(result.stdout).data).toMatchObject({
      locator: "range",
      removedBlocks: [
        { blockId: "blk-example" }, { blockId: "blk-blank" }, { blockId: "blk-target-card" },
      ],
      verified: true,
    });
    expect(readDeltaOperations(server)).toEqual([3, 2, 1].map((index) =>
      expect.objectContaining({ value: expect.objectContaining({ t: 6, p: [index] }) }),
    ));
    const readBack = await read();
    expect(JSON.parse(readBack.stdout).data.blocks).toEqual([
      expect.objectContaining({ raw: first }), expect.objectContaining({ raw: last }),
    ]);
  });

  it.each([
    ["missing", "blk-blank", "TARGET_NOT_FOUND", 5],
    ["blk-example", "missing", "TARGET_NOT_FOUND", 5],
    ["blk-blank", "blk-example", "INVALID_ARGUMENT", 2],
  ] as const)("拒绝无效区间 %s 到 %s，且零 WebSocket 建连", async (start, end, errorCode, exitCode) => {
    const { server, update } = await setup();
    const result = await update(["--start-block-id", start, "--end-block-id", end, "--yes"]);
    expect(result.exitCode, result.stdout).toBe(exitCode);
    expect(JSON.parse(result.stdout).errorCode).toBe(errorCode);
    expect(server.wsConnections).toHaveLength(0);
  });

  it("通过 --match 只删除唯一匹配的可编辑块", async () => {
    const opaqueMatch = ["card", { uuid: "blk-opaque-match", cardType: "whiteboard" }, "另一个待删除的示例"];
    const { server, update } = await setup([first, example, opaqueMatch, last]);
    const result = await update(["--match=待删除的示例", "--yes"]);
    expect(result.exitCode, result.stdout).toBe(0);
    expect(JSON.parse(result.stdout).data).toMatchObject({
      locator: "match",
      removedBlocks: [{ blockId: "blk-example" }],
      riskSummary: { level: "low", affectsOpaqueBlocks: false },
      verified: true,
    });
    expect(readDeltaOperations(server)).toEqual([
      expect.objectContaining({ value: expect.objectContaining({ t: 6, p: [1], n: example }) }),
    ]);
  });

  it("报告 --match 的多个可编辑候选或被跳过的保留块，且零 WebSocket 建连", async () => {
    const duplicate = ["p", { uuid: "blk-duplicate" }, "另一个待删除的示例"];
    const { server, update } = await setup([first, example, duplicate, targetCard]);
    const ambiguous = await update(["--match=示例", "--yes"]);
    expect(ambiguous.exitCode, ambiguous.stdout).toBe(5);
    expect(JSON.parse(ambiguous.stdout)).toMatchObject({
      errorCode: "AMBIGUOUS_MATCH",
      details: { candidates: [{ blockId: "blk-example" }, { blockId: "blk-duplicate" }] },
    });
    const skipped = await update(["--match=白板内容", "--force", "--yes"]);
    expect(skipped.exitCode, skipped.stdout).toBe(5);
    expect(JSON.parse(skipped.stdout)).toMatchObject({
      errorCode: "TARGET_NOT_FOUND",
      details: { skippedOpaqueCandidates: [{ blockId: "blk-target-card", index: 3, type: "card" }] },
    });
    expect(server.wsConnections).toHaveLength(0);
  });

  it.each([
    ["--block-id=blk-target-card,blk-example,blk-first"],
    ["--start-block-id=blk-first", "--end-block-id=blk-target-card"],
  ].map((args) => ({ args })))("拒绝删空整篇文档 $args", async ({ args }) => {
    const { server, update } = await setup([first, example, targetCard]);
    const result = await update([...args, "--force", "--yes"]);
    expect(result.exitCode, result.stdout).toBe(2);
    expect(JSON.parse(result.stdout)).toMatchObject({
      errorCode: "INVALID_ARGUMENT",
      message: expect.stringMatching(/至少保留 1 个顶层文档块.*--mode overwrite/),
    });
    expect(server.wsConnections).toHaveLength(0);
  });

  it("不限制批量数量，一次删除 55 个空段落", async () => {
    const ids = Array.from({ length: 55 }, (_, index) => `empty-${index + 1}`);
    const { server, update, read } = await setup([
      first, ...ids.map((uuid) => ["p", { uuid }]), keptFlowchart,
    ]);
    const result = await update(["--block-id", ids.join(","), "--yes"]);
    expect(result.exitCode, result.stdout).toBe(0);
    expect(JSON.parse(result.stdout).data).toMatchObject({
      removedBlockCount: 55, operationCount: 55, verified: true,
      verification: { matchedBlockCount: 2 },
    });
    expect(readDeltaOperations(server)).toEqual(Array.from({ length: 55 }, (_, i) =>
      expect.objectContaining({ value: expect.objectContaining({ t: 6, p: [55 - i] }) }),
    ));
    const readBack = await read();
    expect(JSON.parse(readBack.stdout).data.blocks).toEqual([
      expect.objectContaining({ raw: first }), expect.objectContaining({ raw: keptFlowchart }),
    ]);
  });

  it("在提交前检查修订版本", async () => {
    const { server, update } = await setup();
    const result = await update(["--block-id=blk-example", "--revision=7", "--yes"]);
    expect(result.exitCode, result.stdout).toBe(4);
    expect(JSON.parse(result.stdout)).toMatchObject({
      errorCode: "REVISION_CONFLICT",
      details: { stage: "pre_check", expectedRevision: 7, currentRevision: 8 },
    });
    expect(server.wsConnections).toHaveLength(0);
  });

  it("在回读修订版本未递增时报告写入校验失败", async () => {
    const { server, update } = await setup();
    server.setWsBehavior({ kind: "ack_without_persist", ackVersion: 9 });
    const result = await update(["--block-id=blk-example", "--yes"]);
    expect(result.exitCode, result.stdout).toBe(6);
    expect(JSON.parse(result.stdout)).toMatchObject({
      errorCode: "WRITE_VERIFICATION_FAILED",
      details: {
        baseRevision: 8, readBackRevision: 8, ackVersion: 9,
        reasons: expect.arrayContaining([expect.stringContaining("回读修订版本未递增")]),
      },
    });
  });

  it.each([
    {
      label: "目标块未消失",
      reason: "旧目标块 uuid=blk-example",
      mutateDocument({ body }: FoldDeltasResult) { body.push(example); },
    },
    {
      label: "非目标块数量变化",
      reason: "回读文档顶层节点数量不匹配",
      mutateDocument({ body }: FoldDeltasResult) { body.pop(); },
    },
    {
      label: "非目标块原始 JSONML 被改动",
      reason: "非目标文档块 uuid=blk-first",
      mutateDocument({ body }: FoldDeltasResult) {
        body[2] = ["p", { uuid: "blk-first", unexpected: true }, "首段"];
      },
    },
    {
      label: "非目标块顺序变化",
      reason: "原始 JSONML 或位置发生变更",
      mutateDocument({ body }: FoldDeltasResult) { body.push(...body.splice(2, 1)); },
    },
    {
      label: "非目标保留块的插件 part 被改动",
      reason: keptPluginId,
      mutateDocument({ parts }: FoldDeltasResult) {
        parts[keptPluginId]!.data = { mxGraphModel: {} };
      },
    },
  ])("回读发现$label时报告写入校验失败", async ({ mutateDocument, reason }) => {
    const { server, update } = await setup();
    server.setWsBehavior({ kind: "ack_mutate_persisted_document", mutateDocument });
    const result = await update(["--block-id=blk-example", "--yes"]);
    expect(result.exitCode, result.stdout).toBe(6);
    expect(JSON.parse(result.stdout)).toMatchObject({
      errorCode: "WRITE_VERIFICATION_FAILED",
      details: {
        readBackRevision: 9,
        reasons: expect.arrayContaining([expect.stringContaining(reason)]),
      },
    });
    expect(server.wsConnections).toHaveLength(1);
  });
});
