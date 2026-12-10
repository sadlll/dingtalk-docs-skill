import { afterEach, expect, it } from "vitest";
import { runCli } from "../src/cli/run-cli.js";
import { validateAdocBlocksSchema } from "./helpers/adoc-jsonml-validator.js";
import { buildAdocPackage } from "./helpers/fake-alidocs-http.js";
import { createTestServerHarness } from "./helpers/test-env.js";

const harness = createTestServerHarness({
  tempDirPrefix: "dtdoc-roadmap-test-",
  cookieHeader: "doc_atoken=ROADMAP_COOKIE_SECRET; XSRF-TOKEN=ROADMAP_XSRF_SECRET",
});
afterEach(() => harness.cleanup());

const nodeId = "nodeRoadmapTest01";
const pluginType = "application/x-alidocs-plugin-roadmap";
const roadmap = {
  timeZone: "Asia/Shanghai",
  phases: [
    { title: "准备", items: [{ title: "验收", startDate: "2026-12-10", endDate: "2026-12-12" }] },
    { title: "发布", items: [] },
  ],
  milestones: [{ title: "上线", date: "2026-12-14" }],
};
const fence = (spec: unknown) => `\`\`\`dingtalk-roadmap\n${JSON.stringify(spec)}\n\`\`\``;

async function setup(packageContent = buildAdocPackage([
  ["p", { uuid: "anchor" }, ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, "正文"]]],
  ["toc", { uuid: "keep" }],
])) {
  const server = await harness.startServer();
  server.setDocument({ nodeId, title: "测试文字文档", baseVersion: 5, packageContent });
  const env = harness.createTestEnv(server);
  return {
    server,
    update: (args: string[]) => runCli(["doc", "update", nodeId, ...args], { env }),
    read: (args = ["--omit-raw"]) => runCli(["doc", "read", nodeId, "--format", "json", ...args], { env }),
  };
}

it("定点预览并原子插入路线图，从压缩快照读取同样的阶段、日期和时区", async () => {
  const { server, update, read } = await setup();
  const args = ["--mode", "insert", "--block-id", "anchor", "--position", "after", "--revision", "5", "--content", fence(roadmap)];
  const card = { index: 1, type: "card", opaque: true, opaqueSubtype: "roadmap", roadmap };

  const preview = await update([...args, "--dry-run"]);
  expect(preview.response, preview.stdout).toMatchObject({ ok: true, data: { operationCount: 2, addedBlocks: [card] } });
  expect(server.wsConnections).toHaveLength(0);

  const written = await update([...args, "--yes"]);
  expect(written.response, written.stdout).toMatchObject({
    ok: true,
    data: {
      verified: true,
      verification: { snapshotCompacted: true, readBackRevision: 6, readBackBaseVersion: 6, readBackAppliedDeltaCount: 0 },
    },
  });
  expect((await read()).response).toMatchObject({
    ok: true,
    data: { blocks: [{ blockId: "anchor", text: "正文" }, card, { blockId: "keep", opaque: true }] },
  });
  const raw = JSON.parse((await read([])).stdout).data.blocks[1].raw;
  expect(validateAdocBlocksSchema([raw])).toEqual([]);
});

it.each([
  [{ ...roadmap, timeZone: "Mars/Olympus" }, "timeZone"],
  [{ ...roadmap, timeZone: "+08:00" }, "timeZone"],
  [{ ...roadmap, timeZone: "PST" }, "timeZone"],
  [{ ...roadmap, timeZone: "SystemV/EST5" }, "timeZone"],
  [{ ...roadmap, timeZone: undefined }, "timeZone"],
  [{ ...roadmap, milestones: [{ title: "上线", date: "2026-02-29" }] }, "milestones[0].date"],
  [{
    ...roadmap,
    phases: [{ title: "准备", items: [{ title: "验收", startDate: "2026-12-12", endDate: "2026-12-10" }] }],
  }, "endDate"],
  [{ ...roadmap, timeZone: "Pacific/Apia", milestones: [{ title: "上线", date: "2011-12-30" }] }, "milestones[0].date"],
])("在提交前拒绝无效的路线图输入 %#", async (spec, field) => {
  const { server, update } = await setup();
  const result = await update(["--mode", "append", "--yes", "--content", fence(spec)]);
  expect(result.response).toMatchObject({
    ok: false,
    errorCode: "INVALID_ARGUMENT",
    message: expect.stringContaining(field),
  });
  expect(server.wsConnections).toHaveLength(0);
});

it("保留既有块和 Mermaid，经确认后整块替换成同日事项", async () => {
  const { server, update, read } = await setup();
  const mermaid = "\n\n```mermaid\nflowchart LR\n  A --> B\n```";
  const append = await update(["--mode", "append", "--revision", "5", "--content", fence(roadmap) + mermaid, "--yes"]);
  expect(append.response, append.stdout).toMatchObject({ ok: true, data: { verified: true } });
  const before = JSON.parse((await read()).stdout).data.blocks;
  const sameDay = {
    timeZone: "Pacific/Kiritimati",
    phases: [{ title: "测试", items: [{ title: "完成", startDate: "2026-12-12", endDate: "2026-12-12" }] }],
    milestones: [],
  };
  const args = ["--mode", "replace", "--block-id", before[2].blockId, "--content", fence(sameDay)];

  expect((await update([...args, "--revision", "5", "--yes"])).response).toMatchObject({ errorCode: "REVISION_CONFLICT" });
  expect((await update([...args, "--revision", "6", "--yes"])).response).toMatchObject({ errorCode: "OPAQUE_BLOCK_PROTECTED" });
  expect((await update([...args, "--revision", "6", "--force"])).response).toMatchObject({ errorCode: "CONFIRMATION_REQUIRED" });
  expect(server.wsConnections).toHaveLength(1);

  const replacement = await update([...args, "--revision", "6", "--force", "--yes"]);
  expect(replacement.response, replacement.stdout).toMatchObject({ ok: true, data: { verified: true } });
  const after = JSON.parse((await read()).stdout).data.blocks;
  expect(after).toEqual([before[0], before[1], expect.objectContaining({ roadmap: sameDay }), before[3]]);
  expect(after[3]).toMatchObject({ type: "text_diagram", markdown: expect.stringContaining("A --> B") });
});

it.each(["card", "part", "date", "timeZone", "timelineScale", "startTime", "theme"] as const)("压缩回读发现 %s 丢失或改变时校验失败", async (field) => {
  const { server, update } = await setup();
  server.setWsBehavior({
    kind: "ack_mutate_persisted_document",
    mutateDocument({ body, parts }) {
      const [partId, part] = Object.entries(parts).find(([, part]) => part.type === pluginType)!;
      if (field === "card") body.pop();
      if (field === "part") delete parts[partId];
      if (field === "timeZone") delete part.data!.dtdocTimeZone;
      if (field === "timelineScale") {
        const diagram = part.data!.diagramData as { timelineScale?: string };
        delete diagram.timelineScale;
      }
      const diagram = part.data!.diagramData as { items: [{ startTime: number; endTime: number; theme?: string }] };
      if (field === "date") diagram.items[0].endTime = 1797163200000;
      if (field === "startTime") diagram.items[0].startTime = 1796882400000;
      if (field === "theme") delete diagram.items[0].theme;
    },
  });
  const result = await update(["--mode", "append", "--content", fence(roadmap), "--yes"]);
  expect(result.response, result.stdout).toMatchObject({
    ok: false,
    errorCode: "WRITE_VERIFICATION_FAILED",
    details: { snapshotCompacted: true },
  });
});

it("旧路线图只显示保留块摘要，新路线图按网页保存的链接和日期回读", async () => {
  const card = (id: string) => ["card", { uuid: id, cardType: "hetu", metadata: { id, type: pluginType } }];
  const diagramData = {
    laneGroups: [
      { id: "b", title: "第二阶段", prevId: "a", nextId: null },
      { id: "a", title: "第一阶段", prevId: null, nextId: "b" },
    ],
    lanes: [{ id: "lane", laneGroupId: "b", prevId: null, nextId: null }],
    items: [{ id: "item", laneId: "lane", title: "网页编辑事项", startTime: 1797004800000, endTime: 1797177600000 }],
    markers: [{ id: "marker", title: "网页编辑里程碑", timestamp: 1797264000000 }],
  };
  const { read } = await setup(buildAdocPackage([card("legacy"), card("edited")], {
    extraParts: {
      legacy: { type: pluginType, data: { diagramData } },
      edited: { type: pluginType, data: { diagramData, dtdocTimeZone: "Asia/Shanghai" } },
    },
  }));
  const result = await read();
  expect(result.response).toMatchObject({
    ok: true,
    data: {
      blocks: [
        { opaque: true, opaqueSubtype: "roadmap", opaqueSummary: expect.stringContaining("阶段") },
        { opaque: true, opaqueSubtype: "roadmap", roadmap: {
          timeZone: "Asia/Shanghai",
          phases: [
            { title: "第一阶段", items: [] },
            { title: "第二阶段", items: [{ title: "网页编辑事项", startDate: "2026-12-12", endDate: "2026-12-14" }] },
          ],
          milestones: [{ title: "网页编辑里程碑", date: "2026-12-15" }],
        } },
      ],
    },
  });
  expect(JSON.parse(result.stdout).data.blocks[0]).not.toHaveProperty("roadmap");
});

it("同一次追加中预览并回读路线图、原生画布流程图和 Mermaid", async () => {
  const { update, read } = await setup();
  const flowchart = {
    schemaVersion: "1.0",
    lanes: [{ id: "test", text: "测试" }],
    nodes: [
      { id: "start", laneId: "test", type: "start", text: "开始" },
      { id: "end", laneId: "test", type: "end", text: "结束" },
    ],
    edges: [{ source: "start", target: "end" }],
  };
  const content = [
    fence(roadmap),
    `\`\`\`dingtalk-flowchart\n${JSON.stringify(flowchart)}\n\`\`\``,
    "```mermaid\nflowchart LR\n  A --> B\n```",
  ].join("\n\n");
  const args = ["--mode", "append", "--revision", "5", "--content", content];

  const preview = await update([...args, "--dry-run"]);
  expect(preview.response, preview.stdout).toMatchObject({
    ok: true,
    data: { operationCount: 6, addedBlocks: [
      { opaqueSubtype: "roadmap", roadmap },
      { opaqueSubtype: "flowchart", flowchart },
      { type: "text_diagram" },
    ] },
  });
  const written = await update([...args, "--yes"]);
  expect(written.response, written.stdout).toMatchObject({
    ok: true,
    data: { verified: true, verification: { snapshotCompacted: true, matchedBlockCount: 5 } },
  });

  const result = await read();
  expect(result.response, result.stdout).toMatchObject({
    ok: true,
    data: { blocks: [
      { blockId: "anchor" },
      { blockId: "keep", opaque: true },
      { opaqueSubtype: "roadmap", roadmap },
      { opaqueSubtype: "flowchart", flowchart },
      { type: "text_diagram", markdown: expect.stringContaining("A --> B") },
    ] },
  });
});

it("只读到未压缩增量时，路线图写入仍待核验", async () => {
  const { server, update } = await setup();
  server.setWsBehavior({ kind: "ack_pending_compaction" });

  const result = await update(["--mode", "append", "--revision", "5", "--content", fence(roadmap), "--yes"]);
  expect(result.response).toMatchObject({
    ok: false,
    errorCode: "WRITE_VERIFICATION_FAILED",
    message: expect.stringContaining("dtdoc doc read"),
    details: { readBackRevision: 6, readBackBaseVersion: 5, readBackAppliedDeltaCount: 1, snapshotCompacted: false },
  });
});
