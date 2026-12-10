import { afterEach, expect, it } from "vitest";
import { runCli } from "../src/cli/run-cli.js";
import { validateCreatedFlowchartCard } from "./helpers/adoc-jsonml-validator.js";
import { buildAdocPackage } from "./helpers/fake-alidocs-http.js";
import { createTestServerHarness } from "./helpers/test-env.js";

const harness = createTestServerHarness({
  tempDirPrefix: "dtdoc-flowchart-test-",
  cookieHeader: "doc_atoken=FLOWCHART_COOKIE_SECRET; XSRF-TOKEN=FLOWCHART_XSRF_SECRET",
});
afterEach(() => harness.cleanup());

const nodeId = "nodeFlowchartTest01";
const pluginType = "application/x-alidocs-plugin-flowchart";
const flowchart = {
  schemaVersion: "1.0",
  lanes: [
    { id: "product", text: "产品" },
    { id: "development", text: "开发" },
    { id: "test", text: "测试" },
  ],
  nodes: [
    { id: "start", laneId: "product", type: "start", text: "开始" },
    { id: "review", laneId: "development", type: "decision", text: "通过评审？" },
    { id: "revise", laneId: "product", type: "action", text: "调整" },
    { id: "verify", laneId: "test", type: "action", text: "验收" },
    { id: "end", laneId: "test", type: "end", text: "结束" },
  ],
  edges: [
    { source: "start", target: "review" },
    { source: "review", target: "verify", label: "是" },
    { source: "review", target: "revise", label: "否" },
    { source: "revise", target: "review" },
    { source: "verify", target: "end" },
  ],
};
const fence = (value: unknown) => `\`\`\`dingtalk-flowchart\n${JSON.stringify(value)}\n\`\`\``;
const markdown = fence(flowchart);

async function setup(packageContent = buildAdocPackage([
  ["p", { uuid: "anchor" }, ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, "发布说明"]]],
  ["toc", { uuid: "preserved-toc" }],
])) {
  const server = await harness.startServer();
  server.setDocument({ nodeId, title: "测试文字文档", baseVersion: 5, packageContent });
  const env = harness.createTestEnv(server);
  return {
    server,
    update: (args: string[]) => runCli(["doc", "update", nodeId, ...args], { env }),
    read: (args: string[]) => runCli(["doc", "read", nodeId, ...args], { env }),
  };
}

it("定点预览和原子插入三条泳道，从压缩快照核对节点归属及跨泳道分支", async () => {
  const { server, update, read } = await setup();
  const args = ["--mode", "insert", "--block-id", "anchor", "--position", "after", "--revision", "5", "--content", markdown];
  const preview = await update([...args, "--dry-run"]);
  expect(preview.exitCode, preview.stdout).toBe(0);
  expect(preview.response).toMatchObject({
    transport: "http",
    data: { operationCount: 2, addedBlocks: [{ index: 1, opaque: true, opaqueSubtype: "flowchart", flowchart }] },
  });
  expect(server.wsConnections).toHaveLength(0);

  server.setWsBehavior({ kind: "delayed_compaction_drop" });
  const written = await update([...args, "--yes"]);
  expect(written.exitCode, written.stdout).toBe(0);
  expect(written.response).toMatchObject({
    data: {
      operationCount: 2,
      verified: true,
      verification: { readBackRevision: 6, readBackBaseVersion: 6, readBackAppliedDeltaCount: 0 },
    },
  });

  const result = await read(["--format", "json"]);
  const { blocks } = JSON.parse(result.stdout).data;
  expect(blocks).toMatchObject([
    { index: 0, blockId: "anchor", text: "发布说明" },
    { index: 1, type: "card", opaque: true, opaqueSubtype: "flowchart", flowchart },
    { index: 2, blockId: "preserved-toc", opaque: true },
  ]);
  expect(validateCreatedFlowchartCard(blocks[1].raw)).toEqual([]);
});

it("快照复读后仍只有未压缩增量时，不能确认流程图写入", async () => {
  const { server, update, read } = await setup();
  server.setWsBehavior({ kind: "ack_pending_compaction" });

  const result = await update(["--mode", "append", "--revision", "5", "--yes", "--content", markdown]);
  expect(result.response).toMatchObject({
    errorCode: "WRITE_VERIFICATION_FAILED",
    message: expect.stringContaining("dtdoc doc read"),
    details: {
      readBackRevision: 6, readBackBaseVersion: 5, readBackAppliedDeltaCount: 1, snapshotCompacted: false,
    },
  });
  expect((await read(["--format", "json"])).response).toMatchObject({
    data: { blocks: [{}, {}, { flowchart }] },
  });
});

it("追加流程图时，检出压缩快照丢失未被文档块引用的既有插件 part", async () => {
  const { server, update } = await setup(buildAdocPackage([["p", { uuid: "anchor" }]], {
    extraParts: { "unreferenced-part": { type: pluginType, data: { value: "保留" } } },
  }));
  server.setWsBehavior({
    kind: "ack_mutate_persisted_document",
    mutateDocument({ parts }) {
      delete parts["unreferenced-part"];
    },
  });

  const result = await update(["--mode", "append", "--revision", "5", "--yes", "--content", markdown]);
  expect(result.response).toMatchObject({
    errorCode: "WRITE_VERIFICATION_FAILED",
    details: { snapshotCompacted: true, reasons: [expect.stringContaining("unreferenced-part")] },
  });
});

it.each([
  ["只被目标块引用", undefined],
  ["未被引用", "unreferenced-part"],
  ["同时被保留块引用", "shared-part"],
])("整块替换流程图后校验%s的既有插件 part", async (_label, unexpectedlyDroppedPartId) => {
  const card = (uuid: string, id: string) => ["card", { uuid, cardType: "hetu", metadata: { id, type: pluginType } }];
  const { server, update } = await setup(buildAdocPackage([
    card("removed-sole", "target-part"),
    card("removed-shared", "shared-part"),
    card("preserved-shared", "shared-part"),
  ], {
    extraParts: Object.fromEntries(["target-part", "shared-part", "unreferenced-part"].map((id) => [
      id, { type: pluginType, data: { value: id } },
    ])),
  }));
  server.setWsBehavior({
    kind: "ack_mutate_persisted_document",
    mutateDocument({ parts }) {
      delete parts["target-part"];
      if (unexpectedlyDroppedPartId) delete parts[unexpectedlyDroppedPartId];
    },
  });

  const result = await update([
    "--mode", "replace", "--start-block-id", "removed-sole", "--end-block-id", "removed-shared",
    "--revision", "5", "--force", "--yes", "--content", markdown,
  ]);
  if (unexpectedlyDroppedPartId) {
    expect(result.response).toMatchObject({
      errorCode: "WRITE_VERIFICATION_FAILED",
      details: { snapshotCompacted: true, reasons: [expect.stringContaining(unexpectedlyDroppedPartId)] },
    });
  } else {
    expect(result.response, result.stdout).toMatchObject({
      data: { verified: true, verification: { snapshotCompacted: true } },
    });
  }
});

it.each(["分支端点", "连线父容器", "泳道位置", "节点几何"])("压缩回读发现%s有变更时返回校验失败", async (field) => {
  const { server, update } = await setup();
  server.setWsBehavior({
    kind: "ack_mutate_persisted_document",
    mutateDocument({ parts }) {
      const plugin = Object.values(parts).find(({ type }) => type === pluginType);
      const { mxCellMap } = plugin!.data!.jsonData as {
        mxCellMap: Record<string, { parent?: string; target?: string; value?: string; "-0-mxGeometry"?: { x: string } }>;
      };
      const yesEdge = Object.values(mxCellMap).find(({ value }) => value === "是")!;
      const testLane = Object.values(mxCellMap).find(({ value }) => value === "测试")!;
      const review = Object.values(mxCellMap).find(({ value }) => value === "通过评审？")!;
      if (field === "分支端点") yesEdge.target = Object.values(mxCellMap).find(({ value }) => value === "否")!.target;
      if (field === "连线父容器") yesEdge.parent = review.parent;
      if (field === "泳道位置") testLane["-0-mxGeometry"]!.x = "0";
      if (field === "节点几何") delete review["-0-mxGeometry"];
    },
  });

  const result = await update(["--mode", "append", "--revision", "5", "--yes", "--content", markdown]);
  expect(result.response).toMatchObject({
    errorCode: "WRITE_VERIFICATION_FAILED",
    details: { snapshotCompacted: true, readBackAppliedDeltaCount: 0 },
  });
  expect(result.stdout).toContain("原生画布流程图");
});

it("回读网页编辑的原生流程图，支持泳道几何顺序和两种分支标签", async () => {
  const card = (id: string) => ["card", { uuid: id, cardType: "hetu", metadata: { id, type: pluginType } }];
  const nativeCells = [
    { id: "c0" },
    { id: "c1", parent: "c0" },
    { id: "c2", parent: "c1", vertex: "1", style: "swimlane;html=1;horizontalStack=1;" },
    { id: "c3", parent: "c2", vertex: "1", style: "swimlane;html=1;", value: "测试验收", "-0-mxGeometry": { x: "290", width: "240" } },
    { id: "c4", parent: "c2", vertex: "1", style: "swimlane;html=1;", value: "产品<br>", "-0-mxGeometry": { x: "20" } },
    { id: "c5", parent: "c2", vertex: "1", style: "swimlane;html=1;", value: "开发<br>", "-0-mxGeometry": { x: "160" } },
    { id: "c6", parent: "c4", vertex: "1", style: "ellipse;html=1;", value: "开始<br>" },
    { id: "c7", parent: "c4", vertex: "1", style: "rhombus;html=1;", value: "通过评审？<br>" },
    { id: "c8", parent: "c5", vertex: "1", style: "rounded=1;html=1;", value: "进入开发<br>" },
    { id: "c9", parent: "c3", vertex: "1", style: "rounded=1;html=1;", value: "补测" },
    { id: "c10", parent: "c3", vertex: "1", style: "ellipse;html=1;", value: "结束" },
    { id: "c11", parent: "c4", edge: "1", source: "c6", target: "c7" },
    { id: "c12", parent: "c2", edge: "1", source: "c7", target: "c8" },
    { id: "c13", parent: "c12", vertex: "1", style: "edgeLabel;html=1;", value: "是&nbsp;· 开发<br>" },
    { id: "c14", parent: "c2", edge: "1", source: "c7", target: "c9", value: "否 · 转补测" },
    { id: "c15", parent: "c3", edge: "1", source: "c9", target: "c10" },
  ];
  const { read } = await setup(buildAdocPackage([card("native"), card("missing")], {
    extraParts: { native: {
      type: pluginType,
      data: { jsonData: {
        mxGraphModel: { grid: "1" },
        mxCellList: nativeCells.map(({ id }) => id),
        mxCellMap: Object.fromEntries(nativeCells.map((cell) => [cell.id, cell])),
      } },
    } },
  }));

  const result = await read(["--format", "json", "--omit-raw"]);
  expect(result.response).toMatchObject({
    data: { blocks: [
      { opaque: true, opaqueSubtype: "flowchart", flowchart: {
        schemaVersion: "1.0",
        lanes: [{ id: "c4", text: "产品" }, { id: "c5", text: "开发" }, { id: "c3", text: "测试验收" }],
        nodes: [
          { id: "c6", laneId: "c4", type: "start", text: "开始" },
          { id: "c7", laneId: "c4", type: "decision", text: "通过评审？" },
          { id: "c8", laneId: "c5", type: "action", text: "进入开发" },
          { id: "c9", laneId: "c3", type: "action", text: "补测" },
          { id: "c10", laneId: "c3", type: "end", text: "结束" },
        ],
        edges: [
          { source: "c6", target: "c7" },
          { source: "c7", target: "c8", label: "是 · 开发" },
          { source: "c7", target: "c9", label: "否 · 转补测" },
          { source: "c9", target: "c10" },
        ],
      } },
      { blockId: "missing", opaque: true, opaqueSubtype: "flowchart" },
    ] },
  });
  expect(JSON.parse(result.stdout).data.blocks[1]).not.toHaveProperty("flowchart");
  for (const args of [["--with-ids"], ["--format", "json", "--summary"]]) {
    const summary = await read(args);
    expect(summary.stdout).toContain("产品 · 开发 · 测试验收");
    expect(summary.stdout).not.toContain('"flowchart":');
  }
});

it("泳道坐标异常时保留原始流程图卡片，并继续读取后续文档块", async () => {
  const malformedCard = ["card", { uuid: "malformed", cardType: "hetu", metadata: { id: "broken", type: pluginType } }];
  const nativeCells = [
    { id: "c0" },
    { id: "c1", parent: "c0" },
    { id: "pool", parent: "c1", vertex: "1", style: "swimlane;" },
    { id: "first", parent: "pool", vertex: "1", style: "swimlane;", "-0-mxGeometry": { x: "42" } },
    { id: "second", parent: "pool", vertex: "1", style: "swimlane;", "-0-mxGeometry": { x: { toString: null, valueOf: null } } },
    { id: "start", parent: "first", vertex: "1", value: "开始" },
  ];
  const { read } = await setup(buildAdocPackage([
    malformedCard,
    ["p", { uuid: "following" }, ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, "后续内容"]]],
  ], {
    extraParts: { broken: {
      type: pluginType,
      data: { jsonData: {
        mxCellList: nativeCells.map(({ id }) => id),
        mxCellMap: Object.fromEntries(nativeCells.map((cell) => [cell.id, cell])),
      } },
    } },
  }));

  const result = await read(["--format", "json"]);
  expect(result.exitCode, result.stdout).toBe(0);
  const { blocks } = JSON.parse(result.stdout).data;
  expect(blocks).toMatchObject([
    { blockId: "malformed", opaque: true, opaqueSubtype: "flowchart", raw: malformedCard },
    { blockId: "following", text: "后续内容" },
  ]);
  expect(blocks[0]).not.toHaveProperty("flowchart");
});

it("以纯文本保存标签，HTML 字符经压缩回读完整保留", async () => {
  const { update, read } = await setup();
  const input = structuredClone(flowchart);
  input.lanes[0]!.text = "研发 & 流程";
  input.nodes[0]!.text = '<b>开始</b> &lt; "双引号"\n另起一行\n';
  input.edges[0]!.label = "步骤 A < 步骤 B & C";

  const result = await update(["--mode", "append", "--yes", "--content", fence(input)]);
  expect(result.exitCode, result.stdout).toBe(0);
  expect(await read(["--format", "json"])).toMatchObject({
    response: { data: { blocks: [{}, {}, { flowchart: input }] } },
  });
});

it("追加保留 Mermaid 与既有流程图，整块替换复用修订版本和保留块保护", async () => {
  const { server, update, read } = await setup();
  const mermaid = "```mermaid\nflowchart LR\n  A --> B\n```";
  const append = (revision: string, content: string) =>
    update(["--mode", "append", "--revision", revision, "--yes", "--content", content]);
  expect((await append("5", `${markdown}\n\n${mermaid}`)).response).toMatchObject({ data: { verified: true } });
  const second = structuredClone(flowchart);
  second.lanes[0]!.text = "另一个流程";
  expect((await append("6", fence(second))).response).toMatchObject({ data: { verified: true } });
  const before = JSON.parse((await read(["--format", "json"])).stdout).data.blocks;

  const replacement = structuredClone(flowchart);
  replacement.lanes[0]!.text = "产品规划";
  const args = ["--mode", "replace", "--block-id", before[2].blockId, "--content", fence(replacement)];
  const stale = await update([...args, "--revision", "6", "--yes"]);
  expect(stale.response).toMatchObject({ errorCode: "REVISION_CONFLICT" });

  const preview = await update([...args, "--revision", "7", "--dry-run"]);
  expect(preview.response).toMatchObject({ data: {
    riskSummary: { affectsOpaqueBlocks: true },
    addedBlocks: [{ flowchart: replacement }],
  } });
  const protectedResult = await update([...args, "--revision", "7", "--yes"]);
  expect(protectedResult.response).toMatchObject({ errorCode: "OPAQUE_BLOCK_PROTECTED" });
  expect(server.wsConnections).toHaveLength(2);

  const replaced = await update([...args, "--revision", "7", "--force", "--yes"]);
  expect(replaced.response, replaced.stdout).toMatchObject({ data: { verified: true } });
  const after = JSON.parse((await read(["--format", "json"])).stdout).data.blocks;
  expect(after).toEqual([before[0], before[1], expect.objectContaining({ flowchart: replacement }), before[3], before[4]]);
  expect(after[3]).toMatchObject({ type: "text_diagram", markdown: expect.stringContaining("A --> B") });
});

it.each<[string, (input: typeof flowchart) => void]>([
  ["lanes[1].id", (input) => { input.lanes[1]!.id = input.lanes[0]!.id; }],
  ["nodes[1].id", (input) => { input.nodes[1]!.id = input.nodes[0]!.id; }],
  ["nodes[1].type", (input) => { input.nodes[1]!.type = "invalid"; }],
  ["nodes[1].laneId", (input) => { input.nodes[1]!.laneId = "missing"; }],
  ["edges[0].source", (input) => { input.edges[0]!.source = input.lanes[0]!.id; }],
  ["edges[0].target", (input) => { input.edges[0]!.target = "missing"; }],
])("拒绝无效声明字段 %s，零远端写入", async (field, mutate) => {
  const { server, update } = await setup();
  const input = structuredClone(flowchart);
  mutate(input);
  const result = await update(["--mode", "append", "--yes", "--content", fence(input)]);
  expect(result.response).toMatchObject({ errorCode: "INVALID_ARGUMENT", message: expect.stringContaining(field) });
  expect(server.wsConnections).toHaveLength(0);
});

it("保留列表内的流程图围栏为代码块，整篇覆写拒绝流程图围栏", async () => {
  const { server, update } = await setup();
  const indented = markdown.split("\n").map((line) => `  ${line}`).join("\n");
  const nested = await update(["--mode", "append", "--content", `- 示例\n\n${indented}`, "--dry-run"]);
  expect(nested.response).toMatchObject({
    ok: true,
    data: { operationCount: 2, addedBlocks: [{ type: "bullet_list_item" }, { type: "code", opaque: false }] },
  });
  const overwrite = await update(["--mode", "overwrite", "--content", markdown, "--dry-run"]);
  expect(overwrite.response).toMatchObject({ errorCode: "INVALID_ARGUMENT", message: expect.stringContaining("overwrite") });
  expect(server.wsConnections).toHaveLength(0);
});
