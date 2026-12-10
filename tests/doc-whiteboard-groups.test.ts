import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import type { WhiteboardGroupSpec, WhiteboardSpec } from "../src/adapters/adoc/whiteboard.js";
import { runCli } from "../src/cli/run-cli.js";
import { buildAdocPackage } from "./helpers/fake-alidocs-http.js";
import { createTestServerHarness } from "./helpers/test-env.js";

const topology = JSON.parse(
  fs.readFileSync(new URL("./fixtures/whiteboard-topology.json", import.meta.url), "utf8"),
) as WhiteboardSpec & { groups: [WhiteboardGroupSpec]; showGridLines: boolean };
const [cloud] = topology.groups;
const harness = createTestServerHarness({
  tempDirPrefix: "dtdoc-whiteboard-groups-",
  cookieHeader: "doc_atoken=WHITEBOARD_GROUPS_TEST; XSRF-TOKEN=WHITEBOARD_GROUPS_XSRF_TEST",
});

afterEach(harness.cleanup);

async function setupDocument() {
  const server = await harness.startServer();
  const nodeId = "nodeWhiteboardGroups";
  server.setDocument({
    nodeId,
    title: "脱敏白板测试",
    baseVersion: 1,
    packageContent: buildAdocPackage([
      ["h2", { uuid: "topology-anchor" }, ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, "拓扑"]]],
      ["p", { uuid: "keep-note" }, ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, "保留说明"]]],
    ]),
  });
  const env = harness.createTestEnv(server);
  const update = (spec: Record<string, unknown>, flag: "--yes" | "--dry-run") => runCli([
    "doc", "update", nodeId, "--mode", "insert", "--block-id", "topology-anchor", "--position", "after",
    "--revision", "1", "--content", ["```dingtalk-whiteboard", JSON.stringify(spec), "```"].join("\n"), flag,
  ], { env });
  return { server, env, nodeId, update };
}

function element(svg: string, id: string): string {
  const tag = svg.split("\n").find((line) => line.includes(`id="${id}"`));
  expect(tag, `SVG 缺少 ${id}`).toBeDefined();
  return tag!;
}

function bounds(tag: string) {
  function number(name: string): number {
    const match = new RegExp(`\\b${name}="([\\d.]+)"`).exec(tag);
    expect(match, `${tag} 缺少 ${name}`).not.toBeNull();
    return Number(match?.[1]);
  }
  return { x: number("x"), y: number("y"), width: number("width"), height: number("height") };
}

function expectEncloses(frame: ReturnType<typeof bounds>, shape: ReturnType<typeof bounds>) {
  expect(shape.x).toBeGreaterThan(frame.x);
  expect(shape.y).toBeGreaterThan(frame.y);
  expect(shape.x + shape.width).toBeLessThan(frame.x + frame.width);
  expect(shape.y + shape.height).toBeLessThan(frame.y + frame.height);
}

it("单张 SVG 保留跨行列边界、附注、目标列和从左到右的主链路", async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "dtdoc-topology-"));
  try {
    async function preview(spec: WhiteboardSpec): Promise<string> {
      const svgPath = path.join(tempDir, "topology.svg");
      const result = await runCli([
        "whiteboard", "preview", "--content", JSON.stringify(spec), "--svg-out", svgPath,
      ]);
      expect(result.exitCode, result.stdout).toBe(0);
      return fs.readFileSync(svgPath, "utf8");
    }

    const gridOff = await preview(topology);
    const gridOn = await preview({ ...topology, showGridLines: true });
    const { showGridLines: _default, ...defaultSpec } = topology;
    expect(await preview(defaultSpec)).toBe(gridOn);

    for (const label of ["云侧边界", "公司现场网", "联通云存量环境", "目标云服务", "图例"]) {
      expect(gridOff).toContain(label);
    }

    const frame = bounds(element(gridOff, "group_frame_0"));
    const entry = bounds(element(gridOff, "node_0"));
    const relay = bounds(element(gridOff, "node_1"));
    const target = bounds(element(gridOff, "node_2"));
    const monitor = bounds(element(gridOff, "node_5"));
    expect(entry.x + entry.width).toBeLessThan(frame.x);
    expectEncloses(frame, relay);
    expectEncloses(frame, target);
    expectEncloses(frame, monitor);
    expectEncloses(frame, bounds(element(gridOff, "group_title_0")));
    expect(monitor.y).toBeGreaterThan(target.y + target.height);
    const rightLane = bounds(element(gridOff, "lane_header_2"));
    expect(frame.y - 18).toBeGreaterThanOrEqual(rightLane.y + rightLane.height);
    expect(target.x).toBeGreaterThan(rightLane.x);
    expect(target.x + target.width).toBeLessThan(rightLane.x + rightLane.width);

    expect(gridOff).not.toMatch(/id="(stage_border_|row_divider_|lane_border_|lane_frame_)/);
    for (const id of ["row_divider_1", "lane_border_left_2"]) {
      expect(element(gridOn, id)).not.toContain('stroke="none"');
      expect(gridOn.indexOf(`id="${id}"`)).toBeGreaterThan(gridOn.indexOf('id="group_frame_0"'));
    }
    for (const id of ["lane_header_0", "stage_header"]) {
      expect(element(gridOff, id)).toContain('stroke="none"');
      expect(element(gridOn, id)).not.toContain('stroke="none"');
    }
    for (const id of ["group_frame_0", "group_title_0", "node_0", "node_1", "node_2", "edge_0", "edge_1"]) {
      expect(element(gridOff, id)).toBe(element(gridOn, id));
    }
    for (const [index, source, destination] of [[0, entry, relay], [1, relay, target]] as const) {
      const arrow = element(gridOff, `edge_${index}`);
      expect(arrow).toContain("marker-end=");
      const points = /points="([^"]+)"/.exec(arrow)?.[1]?.split(" ") ?? [];
      expect(Number(points[0]?.split(",")[0])).toBe(source.x + source.width);
      expect(Number(points.at(-1)?.split(",")[0])).toBe(destination.x);
    }
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

it("违规分组在 SVG 预览和定点插入预检中报告字段且不写入", async () => {
  const { server, update } = await setupDocument();
  const cases: Array<[Record<string, unknown>, string]> = [
    [{ groups: {} }, "groups"],
    [{ groups: [{ ...cloud, startLaneId: "missing" }] }, "groups[0].startLaneId"],
    [{ groups: [{ ...cloud, endStageId: "missing" }] }, "groups[0].endStageId"],
    [{ groups: [{ ...cloud, endLaneId: "entry" }] }, "groups[0].endLaneId"],
    [{ groups: [{ ...cloud, startStageId: "notes", endStageId: "request" }] }, "groups[0].endStageId"],
    [{ groups: [cloud, cloud] }, "groups[1].id"],
    [{ groups: [cloud, { ...cloud, id: "also-cloud" }] }, "groups[1]"],
    [{ showGridLines: "false" }, "showGridLines"],
    [{ layout: "flow" }, "groups"],
    [{ layout: "flow", groups: undefined }, "showGridLines"],
  ];
  for (const [changes, field] of cases) {
    const input = { ...topology, ...changes };
    const preview = await runCli(["whiteboard", "preview", "--content", JSON.stringify(input)]);
    const dryRun = await update(input, "--dry-run");
    for (const result of [preview, dryRun]) {
      expect(result.response).toMatchObject({ errorCode: "INVALID_ARGUMENT", details: { field } });
    }
  }
  expect(server.wsConnections).toHaveLength(0);
});

it("单列右侧框架的长标题在 SVG 和节点之间保有足够空间", async () => {
  const title = `${"界".repeat(60)}\n监测边界`;
  const spec = { ...topology, groups: [{ ...cloud, title, startLaneId: "target" }] };
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "dtdoc-group-title-"));
  try {
    const svgPath = path.join(tempDir, "topology.svg");
    const result = await runCli([
      "whiteboard", "preview", "--content", JSON.stringify(spec), "--svg-out", svgPath,
    ]);
    expect(result.exitCode, result.stdout).toBe(0);
    const svg = fs.readFileSync(svgPath, "utf8");
    const titleBox = bounds(element(svg, "group_title_0"));
    const lines = [...svg.matchAll(/>(界+|监测边界)<\/text>/g)].map((match) => match[1]!);
    expect(lines.join("")).toBe(`${"界".repeat(60)}监测边界`);
    expect(lines.every((line) => line.length * 12 + 4 <= titleBox.width)).toBe(true);
    expect(titleBox.height).toBeGreaterThanOrEqual(lines.length * 16);
    expect(titleBox.y + titleBox.height).toBeLessThan(bounds(element(svg, "node_2")).y);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

it("压缩回读验证定点写入的框架标题并保留相邻文档块", async () => {
  const { env, nodeId, update } = await setupDocument();
  const result = await update({ ...topology }, "--yes");
  expect(result.exitCode, result.stdout).toBe(0);
  expect(result.response).toMatchObject({ data: { verified: true, verification: { snapshotCompacted: true } } });
  const read = await runCli(["doc", "read", nodeId, "--format", "json"], { env });
  expect(read.response).toMatchObject({ data: { appliedDeltaCount: 0, blocks: [
    { blockId: "topology-anchor" },
    { opaqueSubtype: "whiteboard", opaqueSummary: expect.stringContaining("云侧边界") },
    { blockId: "keep-note" },
  ] } });
});

it.each([
  { id: "group_frame_0", field: "width", value: 304 },
  { id: "group_frame_0", field: "shapes", value: undefined },
  { id: "group_frame_0", field: "shapes", value: ["group_title_0", "node_0", "node_1", "node_2", "node_5", "edge_1"] },
  { id: "node_1", field: "x", value: 182 },
  { id: "edge_0", field: "to", value: { id: "node_1", index: 2, edgeRatio: 0.5, fallback: { x: 1, y: 1 } } },
])("压缩回读拒绝 $id 的 $field 被改动", async ({ id, field, value }) => {
  const { server, update } = await setupDocument();
  server.setWsBehavior({
    kind: "ack_mutate_persisted_document",
    mutateDocument(document) {
      const part = Object.values(document.parts).find((entry) => entry.type === "application/x-alidocs-plugin-draw");
      const data = part?.data as { data: { parts: { stage: { data: { pages: Array<{ shapes: Array<Record<string, unknown>> }> } } } } };
      const shape = data.data.parts.stage.data.pages[0]!.shapes.find((shape) => shape.id === id)!;
      shape[field] = value;
    },
  });
  const result = await update({ ...topology }, "--yes");
  expect(result.response).toMatchObject({ errorCode: "WRITE_VERIFICATION_FAILED" });
});
