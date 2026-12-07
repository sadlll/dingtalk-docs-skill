import { afterEach, describe, expect, it } from "vitest";
import { runCli } from "../src/cli/run-cli.js";
import type { FoldDeltasResult } from "../src/doc/delta-folder.js";
import { buildAdocPackage } from "./helpers/fake-alidocs-http.js";
import { createTestServerHarness } from "./helpers/test-env.js";

const nodeId = "nodeInsertRichBlocks001";
const mainPartId = "00000000-0000-0000-0000-000000000001";
const pluginPartId = "part-existing-flowchart";
const pluginPartType = "application/x-alidocs-plugin-flowchart";
const existingPluginPart = {
  id: pluginPartId,
  type: pluginPartType,
  version: 1,
  data: { mxGraphModel: { mxCellMap: { "2": { value: "审批节点" } } } },
};

function paragraph(blockId: string | undefined, text: string): unknown[] {
  return [
    "p",
    blockId === undefined ? {} : { uuid: blockId },
    ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, text]],
  ];
}

const opening = paragraph("blk-opening", "首段");
const anchor = [
  "card",
  {
    uuid: "blk-flowchart",
    cardType: "hetu",
    metadata: { id: pluginPartId, type: pluginPartType },
  },
  ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, "画布锚点"]],
];
const closing = paragraph(undefined, "没有 uuid 的尾段");

const harness = createTestServerHarness({
  tempDirPrefix: "dtdoc-insert-test-",
  cookieHeader: "doc_atoken=INSERT_TEST_TOKEN; XSRF-TOKEN=INSERT_TEST_XSRF",
});

async function setup(blocks: unknown[] = [opening, anchor, closing]) {
  const server = await harness.startServer();
  server.setDocument({
    nodeId,
    baseVersion: 5,
    packageContent: buildAdocPackage(blocks, {
      extraParts: { [pluginPartId]: existingPluginPart },
    }),
  });
  const env = harness.createTestEnv(server);
  return {
    server,
    update: (args: string[], mode = "insert") =>
      runCli(["doc", "update", nodeId, "--mode", mode, ...args], { env }),
    read: () => runCli(["doc", "read", nodeId, "--format", "json"], { env }),
  };
}

afterEach(async () => {
  await harness.cleanup();
});

describe("doc update --mode insert (#19)", () => {
  it("检测与后备标识冲突的锚点，拒绝插入且不建立 WebSocket", async () => {
    const { server, update } = await setup([
      paragraph("block-2", "显式 UUID"),
      opening,
      closing,
    ]);
    const result = await update([
      "--block-id=block-2", "--position=before", "--content=补充", "--yes",
    ]);
    expect(server.wsConnections).toHaveLength(0);
    expect(result.exitCode, result.stdout).toBe(2);
    expect(JSON.parse(result.stdout)).toMatchObject({
      errorCode: "INVALID_ARGUMENT", details: { ambiguousBlockIds: ["block-2"] },
    });
  });

  it("拒绝将 --dry-run 当成缺省的 --content", async () => {
    const { server, update } = await setup();
    const result = await update([
      "--block-id=blk-opening", "--position=after", "--content", "--dry-run", "--yes",
    ]);
    expect(server.wsConnections).toHaveLength(0);
    expect(server.requests).toHaveLength(0);
    expect(result.exitCode, result.stdout).toBe(2);
    expect(JSON.parse(result.stdout)).toMatchObject({
      errorCode: "INVALID_ARGUMENT", message: expect.stringContaining("--content"),
    });
  });

  it("允许等号形式传入以 -- 开头的 Markdown 内容", async () => {
    const { server, update } = await setup();
    const result = await update([
      "--block-id=blk-opening", "--position=after", "--content=--dry-run", "--dry-run",
    ]);
    expect(result.exitCode, result.stdout).toBe(0);
    expect(JSON.parse(result.stdout).data).toMatchObject({
      applied: false, addedBlocks: [{ text: "--dry-run" }],
    });
    expect(server.wsConnections).toHaveLength(0);
  });

  it("在保留块前预览并原子插入普通块及四类富文本块，保留全部既有文档块", async () => {
    const { server, update, read } = await setup();
    const content = [
      "补充说明",
      "| 阶段 | 复杂度 |\n| --- | --- |\n| 实现 | $O(n)$ |",
      "```mermaid\ngraph LR\n  Plan --> Ship\n```",
      "> [!TIP]\n> 检查回读结果。",
      "$$x^2 + y^2 = z^2$$",
    ].join("\n\n");
    const args = [
      "--block-id", "blk-flowchart", "--position", "before",
      "--revision", "5", "--content", content,
    ];

    const preview = await update([...args, "--dry-run"]);
    expect(preview.exitCode, preview.stdout).toBe(0);
    expect(JSON.parse(preview.stdout)).toMatchObject({
      transport: "http",
      data: {
        mode: "insert",
        applied: false,
        targetBlocks: [{ blockId: "blk-flowchart", opaque: true, index: 1 }],
        addedBlocks: [
          { type: "paragraph", index: 1 },
          { type: "table", index: 2 },
          { type: "text_diagram", index: 3 },
          { type: "callout", index: 4 },
          { type: "paragraph", index: 5 },
        ],
        removedBlocks: [],
        operationCount: 8,
        riskSummary: { level: "low", affectsOpaqueBlocks: false },
      },
    });
    expect(server.wsConnections).toHaveLength(0);

    const submitted = await update([...args, "--yes"]);
    expect(submitted.exitCode, submitted.stdout).toBe(0);
    const { data } = JSON.parse(submitted.stdout);
    expect(data).toMatchObject({
      newRevision: 6,
      verified: true,
      forced: false,
      verification: { readBackTransport: "http", matchedBlockCount: 8 },
    });
    expect(server.wsConnections).toHaveLength(1);
    const deltas = server.wsConnections[0]!.frames.filter(
      ({ direction, frame }) => direction === "inbound" && frame.path === "/s/delta",
    );
    expect(deltas).toHaveLength(1);
    const payload = deltas[0]!.frame.payload as { operations: string };
    const operations = JSON.parse(payload.operations);
    expect(operations.slice(0, 5)).toEqual(
      [1, 2, 3, 4, 5].map((index) => expect.objectContaining({
        targetId: mainPartId,
        groupKey: "host",
        value: expect.objectContaining({ t: 1, p: [index] }),
      })),
    );
    expect(operations.slice(5)).toEqual(
      [0, 1, 2].map(() => expect.objectContaining({
        groupKey: "host",
        value: expect.objectContaining({ type: "init_we_plugin" }),
      })),
    );

    const result = await read();
    expect(result.exitCode, result.stdout).toBe(0);
    const { blocks } = JSON.parse(result.stdout).data;
    expect(blocks.slice(1, 6).map((block: { markdown: string }) => block.markdown).join("\n\n"))
      .toBe(content);
    expect([blocks[0].raw, blocks[6].raw, blocks[7].raw]).toEqual([opening, anchor, closing]);
    expect(server.wsConnections).toHaveLength(1);
  });

  it.each([
    ["缺少 --position", ["--block-id=blk-opening", "--content=新内容"]],
    ["非法 --position", ["--block-id=blk-opening", "--position=middle", "--content=新内容"]],
    ["缺少定位参数", ["--position=after", "--content=新内容"]],
    ["混用定位参数", ["--block-id=blk-opening", "--match=首段", "--position=after", "--content=新内容"]],
    ["重复传入 --block-id", ["--block-id=blk-opening", "--block-id=blk-flowchart", "--position=after", "--content=新内容"]],
    ["逗号分隔多个 --block-id", ["--block-id=blk-opening,blk-flowchart", "--position=after", "--content=新内容"]],
    ["空白内容", ["--block-id=blk-opening", "--position=after", "--content=  "]],
    ...["append", "replace", "overwrite"].map((mode) => [
      `${mode} 模式携带 --position`,
      ["--position=before", "--content=新内容"],
      mode,
    ] as const),
  ] as const)("%s 时在联网前返回 INVALID_ARGUMENT", async (_description, args, mode?) => {
    const { server, update } = await setup();
    const result = await update([...args, "--yes"], mode);
    expect(result.exitCode, result.stdout).toBe(2);
    expect(JSON.parse(result.stdout).errorCode).toBe("INVALID_ARGUMENT");
    expect(server.requests).toHaveLength(0);
    expect(server.wsConnections).toHaveLength(0);
  });

  it("按可编辑文本锚定首尾，并在保留块之后无损插入", async () => {
    const { update, read } = await setup([opening, "raw-root-child", anchor, closing]);
    for (const { locator, position, content, index } of [
      { locator: ["--match", "首段"], position: "before", content: "首部", index: 0 },
      { locator: ["--match", "没有 uuid 的尾段"], position: "after", content: "尾部", index: 5 },
      { locator: ["--block-id", "blk-flowchart"], position: "after", content: "中部", index: 4 },
    ]) {
      const result = await update([...locator, "--position", position, "--content", content, "--yes"]);
      expect(result.exitCode, result.stdout).toBe(0);
      expect(JSON.parse(result.stdout).data).toMatchObject({
        insertStartIndex: index,
        verified: true,
        riskSummary: { affectsOpaqueBlocks: false },
      });
    }
    const result = await read();
    expect(result.exitCode, result.stdout).toBe(0);
    const { blocks } = JSON.parse(result.stdout).data;
    expect(blocks.map((block: { text: string }) => block.text)).toEqual(
      ["首部", "首段", "画布锚点", "中部", "没有 uuid 的尾段", "尾部"],
    );
    expect(blocks[2].raw).toEqual(anchor);
  });

  it("拒绝不存在、仅命中保留块或命中多个可编辑块的定位结果", async () => {
    const { update, server } = await setup([opening, anchor, paragraph("blk-duplicate", "另一个首段")]);
    const args = ["--position", "after", "--content", "新内容", "--yes"];
    const missing = await update([...args, "--block-id", "blk-gone"]);
    expect(JSON.parse(missing.stdout)).toMatchObject({
      errorCode: "TARGET_NOT_FOUND",
      details: { locator: "blockId", blockId: "blk-gone" },
    });
    const opaque = await update([...args, "--match", "画布锚点"]);
    expect(JSON.parse(opaque.stdout)).toMatchObject({
      errorCode: "TARGET_NOT_FOUND",
      details: { skippedOpaqueCandidates: [{ index: 1, blockId: "blk-flowchart", type: "card" }] },
    });
    const ambiguous = await update([...args, "--match", "首段"]);
    expect(JSON.parse(ambiguous.stdout)).toMatchObject({
      errorCode: "AMBIGUOUS_MATCH",
      details: { candidates: [{ blockId: "blk-opening" }, { blockId: "blk-duplicate" }] },
    });
    expect(server.wsConnections).toHaveLength(0);
  });

  it("拒绝修订版本冲突和未经确认的插入", async () => {
    const { server, update } = await setup();
    const args = ["--block-id=blk-opening", "--position=after", "--content=新内容"];
    const stale = await update([...args, "--revision=4", "--yes"]);
    expect(stale.exitCode).toBe(4);
    expect(JSON.parse(stale.stdout)).toMatchObject({
      errorCode: "REVISION_CONFLICT",
      details: { stage: "pre_check", expectedRevision: 4, currentRevision: 5 },
    });
    const unconfirmed = await update([...args, "--revision=5"]);
    expect(unconfirmed.exitCode).toBe(4);
    expect(JSON.parse(unconfirmed.stdout)).toMatchObject({
      errorCode: "CONFIRMATION_REQUIRED",
      details: { mode: "insert", operationCount: 1 },
    });
    expect(server.wsConnections).toHaveLength(0);

    server.setWsBehavior({ kind: "concurrent_bump_before_delta" });
    const concurrent = await update([...args, "--revision=5", "--yes"]);
    expect(concurrent.exitCode).toBe(4);
    expect(JSON.parse(concurrent.stdout)).toMatchObject({
      errorCode: "REVISION_CONFLICT",
      details: { stage: "ws_submit", expectedRevision: 5, currentRevision: 6 },
    });
  });

  it("提交已确认但回读缺少新增插件 part 时返回 WRITE_VERIFICATION_FAILED", async () => {
    const { server, update } = await setup();
    server.setWsBehavior({ kind: "ack_drop_plugin_parts" });
    const result = await update([
      "--block-id=blk-flowchart", "--position=after", "--content=$$x^2$$", "--yes",
    ]);
    expect(result.exitCode).toBe(6);
    expect(JSON.parse(result.stdout)).toMatchObject({
      errorCode: "WRITE_VERIFICATION_FAILED",
      details: {
        baseRevision: 5,
        ackVersion: 6,
        readBackRevision: 6,
        reasons: expect.arrayContaining([expect.stringContaining("回读文档缺少插件 part")]),
      },
    });
    expect(server.wsConnections).toHaveLength(1);
  });

  it.each([
    {
      description: "保留块的 JSONML 变化",
      mutateDocument({ body }: FoldDeltasResult) {
        body[4] = ["card", { ...anchor[1] as object, height: 99 }, anchor[2]];
      },
      reason: "既有文档块的原始 JSONML",
    },
    {
      description: "新增块跨过锚点",
      mutateDocument({ body }: FoldDeltasResult) {
        [body[3], body[4]] = [body[4], body[3]];
      },
      reason: "相对于插入区域的位置发生变更",
    },
    {
      description: "保留块的插件 part 变化",
      mutateDocument({ parts }: FoldDeltasResult) {
        parts[pluginPartId]!.data = { mxGraphModel: {} };
      },
      reason: "既有插件 part",
    },
  ])("提交已确认但回读发现$description 时返回 WRITE_VERIFICATION_FAILED", async ({
    mutateDocument,
    reason,
  }) => {
    const { server, update } = await setup();
    server.setWsBehavior({ kind: "ack_mutate_persisted_document", mutateDocument });
    const result = await update([
      "--block-id=blk-flowchart", "--position=before", "--content=插入内容", "--yes",
    ]);
    expect(result.exitCode, result.stdout).toBe(6);
    expect(JSON.parse(result.stdout)).toMatchObject({
      errorCode: "WRITE_VERIFICATION_FAILED",
      details: {
        readBackRevision: 6,
        reasons: expect.arrayContaining([expect.stringContaining(reason)]),
      },
    });
    expect(server.wsConnections).toHaveLength(1);
  });
});
