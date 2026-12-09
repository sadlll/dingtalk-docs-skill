import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { verifyWhiteboardPluginPart } from "../src/adapters/adoc/whiteboard.js";
import type { JsonMlElement } from "../src/adapters/types.js";
import { runCli } from "../src/cli/run-cli.js";
import { validateAdocBlocksSchema } from "./helpers/adoc-jsonml-validator.js";
import { buildAdocPackage } from "./helpers/fake-alidocs-http.js";
import type { FakeAlidocsServer } from "./helpers/fake-alidocs-server.js";
import { createTestServerHarness } from "./helpers/test-env.js";

const WHITEBOARD_PLUGIN_TYPE = "application/x-alidocs-plugin-draw";
const EXPECTED_METADATA_PARTS = [
  "preferences",
  "shape_update_info",
  "shape_lock_info",
  "shape_prompt_info",
  "tags",
  "font_metadata",
] as const;

const harness = createTestServerHarness({
  tempDirPrefix: "dtdoc-whiteboard-test-",
  cookieHeader:
    "doc_atoken=WHITEBOARD_COOKIE_SECRET_112233; XSRF-TOKEN=WHITEBOARD_XSRF_SECRET_445566",
});

afterEach(async () => {
  await harness.cleanup();
});

interface ShapeBox {
  id: string;
  type: string;
  geom?: string;
  x: number;
  y: number;
  width: number;
  height: number;
  rectData?: { x: number; y: number; width: number; height: number; angle: number };
  sticky?: number;
  playOrder?: number;
  fill?: string;
  stroke?: string;
  strokeWidth?: number;
  strokeDash?: number[];
  text?: {
    default?: {
      type?: string;
      children?: Array<{
        type?: string;
        children?: Array<{ text?: string }>;
      }>;
    };
    $schema?: string;
  };
}

interface PolyLineShape {
  id: string;
  type: "polyLine";
  x: number;
  y: number;
  width: number;
  height: number;
  from: { id: string; index: number; edgeRatio: number; fallback: { x: number; y: number } };
  to: { id: string; index: number; edgeRatio: number; fallback: { x: number; y: number } };
  throughPoints: Array<{ x: number; y: number }>;
  fromMarker: unknown;
  stroke?: string;
  strokeDash?: number[];
  toMarker?: unknown;
  textOffset: { x: number; y: number };
  text?: ShapeBox["text"];
}

function readDeltaOperations(server: FakeAlidocsServer): Array<Record<string, unknown>> {
  const ops: Array<Record<string, unknown>> = [];
  for (const conn of server.wsConnections) {
    for (const entry of conn.frames) {
      if (entry.direction === "inbound" && entry.frame.path === "/s/delta") {
        const payload = entry.frame.payload as { operations?: string };
        if (typeof payload.operations === "string") {
          ops.push(...(JSON.parse(payload.operations) as Array<Record<string, unknown>>));
        }
      }
    }
  }
  return ops;
}

function getShapeText(shape: { text?: ShapeBox["text"] }): string {
  const paragraphs = shape.text?.default?.children ?? [];
  return paragraphs
    .map((p) => (p.children ?? []).map((span) => span.text ?? "").join(""))
    .join(" ")
    .trim();
}

function boxesOverlap(a: ShapeBox, b: ShapeBox): boolean {
  return (
    a.x < b.x + b.width &&
    a.x + a.width > b.x &&
    a.y < b.y + b.height &&
    a.y + a.height > b.y
  );
}

describe("内嵌白板（/bb）声明式泳道/流程图自动布局、原子写入与只读摘要 (#28)", () => {
  it("支持 swimlane 布局通过 --mode insert 完成 --dry-run 预览与单次原子提交，产出无重叠坐标、可见列头与磁吸 ArrowMarker 箭头", async () => {
    const server = await harness.startServer();
    const nodeId = "nodeWhiteboardSwimlane01";
    server.setDocument({
      nodeId,
      title: "研发流程 SOP",
      baseVersion: 5,
      packageContent: buildAdocPackage([
        [
          "h2",
          { uuid: "blk-section-flow" },
          ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, "跨角色发布流程"]],
        ],
        [
          "p",
          { uuid: "blk-after-note" },
          ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, "后续说明段落"]],
        ],
      ]),
    });

    const env = harness.createTestEnv(server);
    const whiteboardSpec = {
      schemaVersion: "1.0",
      layout: "swimlane",
      title: "迭代研发与发布泳道图",
      height: 680,
      lanes: [
        { id: "pm", title: "产品", color: "#1677FF" },
        { id: "dev", title: "开发", color: "#00B42A" },
        { id: "qa", title: "测试", color: "#FF7D00" },
      ],
      stages: [
        { id: "design", title: "需求与设计" },
        { id: "impl", title: "实现与验证" },
        { id: "release", title: "发布验收" },
      ],
      nodes: [
        { id: "prd", label: "输出 PRD", laneId: "pm", stageId: "design", kind: "start" },
        { id: "tech", label: "技术方案评审", laneId: "dev", stageId: "design", kind: "action" },
        { id: "code", label: "编码开发", laneId: "dev", stageId: "impl", kind: "action" },
        { id: "ut", label: "单元自测", laneId: "dev", stageId: "impl", kind: "action" },
        { id: "test", label: "提测回归", laneId: "qa", stageId: "impl", kind: "decision" },
        { id: "ship", label: "上线验收", laneId: "pm", stageId: "release", kind: "end" },
      ],
      edges: [
        { from: "prd", to: "tech", label: "评审通过" },
        { from: "tech", to: "code" },
        { from: "code", to: "ut" },
        { from: "ut", to: "test", label: "提测" },
        { from: "test", to: "ship", label: "回归通过" },
      ],
    };

    const markdown = [
      "```dingtalk-whiteboard",
      JSON.stringify(whiteboardSpec, null, 2),
      "```",
    ].join("\n");

    // 1. --dry-run：零 WS 建连，返回结构化白板预览
    const dryRunRes = await runCli(
      [
        "doc",
        "update",
        nodeId,
        "--mode",
        "insert",
        "--block-id",
        "blk-section-flow",
        "--position",
        "after",
        "--revision",
        "5",
        "--content",
        markdown,
        "--dry-run",
      ],
      { env },
    );
    expect(dryRunRes.exitCode, dryRunRes.stdout).toBe(0);
    expect(server.wsConnections).toHaveLength(0);
    const dryRunParsed = JSON.parse(dryRunRes.stdout);
    expect(dryRunParsed).toMatchObject({
      ok: true,
      transport: "http",
      data: {
        mode: "insert",
        dryRun: true,
        applied: false,
        insertStartIndex: 1,
        operationCount: 2,
        addedBlocks: [
          {
            index: 1,
            type: "card",
            opaque: true,
            opaqueSubtype: "whiteboard",
            whiteboard: {
              layout: "swimlane",
              title: "迭代研发与发布泳道图",
              height: 680,
              stageWidth: expect.any(Number),
              stageHeight: expect.any(Number),
              recommendedHeight: expect.any(Number),
              laneCount: 3,
              stageCount: 3,
              nodeCount: 6,
              edgeCount: 5,
              lanes: ["产品", "开发", "测试"],
              stages: ["需求与设计", "实现与验证", "发布验收"],
            },
          },
        ],
      },
    });
    expect(dryRunParsed.data.addedBlocks[0].opaqueSummary).toContain("迭代研发与发布泳道图");

    // 2. --yes：单次 WS /s/delta 原子提交（card + init_we_plugin），并通过写后纯 HTTP 回读校验
    const writeRes = await runCli(
      [
        "doc",
        "update",
        nodeId,
        "--mode",
        "insert",
        "--block-id",
        "blk-section-flow",
        "--position",
        "after",
        "--revision",
        "5",
        "--content",
        markdown,
        "--yes",
      ],
      { env },
    );
    expect(writeRes.exitCode, writeRes.stdout).toBe(0);
    const writeParsed = JSON.parse(writeRes.stdout);
    expect(writeParsed).toMatchObject({
      ok: true,
      transport: "ws",
      data: {
        mode: "insert",
        applied: true,
        verified: true,
        baseRevision: 5,
        newRevision: 6,
        verification: {
          readBackTransport: "http",
          snapshotCompacted: true,
        },
      },
    });

    // 校验发出的单次 /s/delta 操作帧：card 满足 JSONML schema + 伴随同包 init_we_plugin
    expect(server.wsConnections).toHaveLength(1);
    const ops = readDeltaOperations(server);
    expect(ops).toHaveLength(2);
    expect(ops[0]?.groupKey).toBe("host");
    expect(ops[1]?.groupKey).toBe("host");

    const cardNode = (ops[0]!.value as { n: JsonMlElement }).n;
    expect(validateAdocBlocksSchema([cardNode])).toEqual([]);
    const cardAttrs = cardNode[1] as {
      cardType: string;
      height: number;
      metadata: { id: string; type: string };
      uuid: string;
    };
    expect(cardAttrs).toMatchObject({
      cardType: "hetu",
      height: 680,
      metadata: {
        type: WHITEBOARD_PLUGIN_TYPE,
      },
    });
    expect(cardAttrs.metadata.id).toBeTruthy();
    expect(cardAttrs.uuid).toBe(writeParsed.data.addedBlocks[0].blockId);

    // 校验 init_we_plugin 载荷结构
    const pluginOp = ops[1]!;
    expect(pluginOp.targetId).toBe(cardAttrs.metadata.id);
    expect(pluginOp.targetType).toBe(WHITEBOARD_PLUGIN_TYPE);
    const pluginPayload = (pluginOp.value as {
      type: string;
      payload: {
        id: string;
        type: string;
        version: number;
        data: {
          data: {
            version: number;
            type: string;
            main: string;
            parts: Record<
              string,
              { id: string; type?: string; version?: string | number; data: Record<string, unknown> }
            >;
          };
        };
      };
    });
    expect(pluginPayload.type).toBe("init_we_plugin");
    expect(pluginPayload.payload.id).toBe(cardAttrs.metadata.id);
    expect(pluginPayload.payload.type).toBe(WHITEBOARD_PLUGIN_TYPE);
    expect(pluginPayload.payload.version).toBe(1);

    const innerPkg = pluginPayload.payload.data.data;
    expect(innerPkg.version).toBe(1);
    expect(innerPkg.type).toBe("application/x-alidocs-package");
    expect(innerPkg.main).toBe("stage");
    for (const metaPart of EXPECTED_METADATA_PARTS) {
      expect(innerPkg.parts[metaPart]).toEqual({
        id: metaPart,
        type: "application/x-alidocs-metadata",
        version: 1,
        data: {},
      });
    }

    const stagePart = innerPkg.parts.stage!;
    expect(stagePart.type).toBe("application/x-alidocs-draw");
    expect(stagePart.version).toBe(1);
    expect(stagePart.data.version).toBe("2.0.0");
    expect(Array.isArray(stagePart.data.themes)).toBe(true);
    expect((stagePart.data.themes as Array<{ id: string }>)[0]?.id).toBe("default");

    const pages = stagePart.data.pages as Array<{
      id: string;
      type: string;
      themeId?: string;
      shapes: Array<ShapeBox | PolyLineShape>;
    }>;
    expect(pages).toHaveLength(1);
    expect(pages[0]!.id).toBe("page");
    expect(pages[0]!.themeId).toBe("default");
    const shapes = pages[0]!.shapes;

    // 1) 三列泳道 frame 容器（空标签避免编辑态浮现重复标题）+ 顶部常驻可见 DMLPreset(rect) 列头标题条
    const frames = shapes.filter((s): s is ShapeBox => s.type === "frame");
    expect(frames).toHaveLength(3);
    expect(frames.map((f) => f.sticky)).toEqual([-1, -1, -1]);
    expect(frames.map((f) => f.playOrder)).toEqual([1, 2, 3]);
    expect(frames.map((f) => getShapeText(f))).toEqual(["", "", ""]);

    const presets = shapes.filter((s): s is ShapeBox => s.type === "DMLPreset");
    for (const laneTitle of ["产品", "开发", "测试"]) {
      const headerRect = presets.find((p) => p.geom === "rect" && getShapeText(p) === laneTitle);
      expect(headerRect, `缺少泳道列头 ${laneTitle}`).toBeDefined();
      expect(headerRect!.rectData).toEqual({
        x: headerRect!.x,
        y: headerRect!.y,
        width: headerRect!.width,
        height: headerRect!.height,
        angle: 0,
      });
    }

    // 2) 所有 DMLPreset 图元（标题、列头、阶段格、动作/判断节点）坐标两两无重叠
    for (let i = 0; i < presets.length; i += 1) {
      for (let j = i + 1; j < presets.length; j += 1) {
        expect(
          boxesOverlap(presets[i]!, presets[j]!),
          `图元 ${presets[i]!.id} (${getShapeText(presets[i]!)}) 与 ${presets[j]!.id} (${getShapeText(presets[j]!)}) 重叠`,
        ).toBe(false);
      }
    }

    // 3) 节点几何映射：action/start/end -> roundRect，decision -> diamond；同格多节点纵向分离
    const findNode = (label: string) => presets.find((p) => getShapeText(p) === label);
    expect(findNode("输出 PRD")?.geom).toBe("roundRect");
    expect(findNode("技术方案评审")?.geom).toBe("roundRect");
    expect(findNode("编码开发")?.geom).toBe("roundRect");
    expect(findNode("单元自测")?.geom).toBe("roundRect");
    expect(findNode("提测回归")?.geom).toBe("diamond");
    expect(findNode("上线验收")?.geom).toBe("roundRect");

    const codeBox = findNode("编码开发")!;
    const utBox = findNode("单元自测")!;
    expect(codeBox.x).toBe(utBox.x);
    expect(utBox.y).toBeGreaterThanOrEqual(codeBox.y + codeBox.height);

    // 4) 连线 polyLine：绑定真实 from.id/to.id，合法磁吸锚点索引，且 toMarker 为对象型 ArrowMarker
    const lines = shapes.filter((s): s is PolyLineShape => s.type === "polyLine");
    expect(lines).toHaveLength(5);
    const shapeIds = new Set(presets.map((p) => p.id));
    for (const line of lines) {
      expect(shapeIds.has(line.from.id)).toBe(true);
      expect(shapeIds.has(line.to.id)).toBe(true);
      expect([0, 1, 2, 3]).toContain(line.from.index);
      expect([0, 1, 2, 3]).toContain(line.to.index);
      expect(line.from.edgeRatio).toBe(0.5);
      expect(line.to.edgeRatio).toBe(0.5);
      expect(typeof line.x).toBe("number");
      expect(typeof line.y).toBe("number");
      expect(typeof line.width).toBe("number");
      expect(typeof line.height).toBe("number");
      expect(Array.isArray(line.throughPoints)).toBe(true);
      for (const wp of line.throughPoints) {
        expect(typeof wp.x).toBe("number");
        expect(typeof wp.y).toBe("number");
        expect(wp.x).toBeGreaterThanOrEqual(0);
        expect(wp.x).toBeLessThanOrEqual(line.width);
        expect(wp.y).toBeGreaterThanOrEqual(0);
        expect(wp.y).toBeLessThanOrEqual(line.height);
      }
      expect(line.fromMarker).toBeNull();
      expect(line.textOffset).toEqual({ x: 0, y: 0 });
      expect(typeof line.from.fallback.x).toBe("number");
      expect(typeof line.from.fallback.y).toBe("number");
      expect(typeof line.to.fallback.x).toBe("number");
      expect(typeof line.to.fallback.y).toBe("number");
      expect(line.from.fallback.x).toBeGreaterThanOrEqual(0);
      expect(line.from.fallback.x).toBeLessThanOrEqual(line.width);
      expect(line.from.fallback.y).toBeGreaterThanOrEqual(0);
      expect(line.from.fallback.y).toBeLessThanOrEqual(line.height);
      expect(line.to.fallback.x).toBeGreaterThanOrEqual(0);
      expect(line.to.fallback.x).toBeLessThanOrEqual(line.width);
      expect(line.to.fallback.y).toBeGreaterThanOrEqual(0);
      expect(line.to.fallback.y).toBeLessThanOrEqual(line.height);
      expect(line.toMarker).toMatchObject({
        type: "ArrowMarker",
        content: { size: 6 },
      });
      expect(typeof (line.toMarker as { id: string }).id).toBe("string");
    }

    const prdToTech = lines.find(
      (l) => l.from.id === findNode("输出 PRD")!.id && l.to.id === findNode("技术方案评审")!.id,
    );
    expect(prdToTech).toBeDefined();
    expect(getShapeText(prdToTech!)).toBe("评审通过");
    expect(prdToTech!.from.index).toBe(1); // 右出
    expect(prdToTech!.to.index).toBe(3); // 左入
  });

  it("支持 whiteboard 别名与 flow 布局（含环路安全兜底）通过 --mode append 与 --mode replace 写入", async () => {
    const server = await harness.startServer();
    const nodeId = "nodeWhiteboardFlow02";
    server.setDocument({
      nodeId,
      title: "审批流程图文档",
      baseVersion: 2,
      packageContent: buildAdocPackage([
        [
          "h1",
          { uuid: "blk-title" },
          ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, "审批流程"]],
        ],
        [
          "p",
          { uuid: "blk-replace-me" },
          ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, "旧占位段落"]],
        ],
      ]),
    });

    const env = harness.createTestEnv(server);
    const flowSpec = {
      layout: "flow",
      title: "发布审批流程",
      nodes: [
        { id: "start", label: "发起申请", kind: "start" },
        { id: "review", label: "是否通过", kind: "decision" },
        { id: "revise", label: "修改重提", kind: "action" },
        { id: "done", label: "归档结束", kind: "end" },
      ],
      edges: [
        { from: "start", to: "review" },
        { from: "review", to: "revise", label: "驳回" },
        { from: "revise", to: "review", label: "重新提交" },
        { from: "review", to: "done", label: "通过" },
      ],
    };
    const flowMarkdown = ["```whiteboard", JSON.stringify(flowSpec), "```"].join("\n");

    // 1. --mode append 使用 whiteboard 别名与默认 height=600
    const appendRes = await runCli(
      [
        "doc",
        "update",
        nodeId,
        "--mode",
        "append",
        "--revision",
        "2",
        "--content",
        flowMarkdown,
        "--yes",
      ],
      { env },
    );
    expect(appendRes.exitCode, appendRes.stdout).toBe(0);
    const appendParsed = JSON.parse(appendRes.stdout);
    expect(appendParsed).toMatchObject({
      ok: true,
      data: {
        mode: "append",
        applied: true,
        verified: true,
        newRevision: 3,
        addedBlocks: [
          {
            index: 2,
            type: "card",
            opaque: true,
            opaqueSubtype: "whiteboard",
            whiteboard: {
              layout: "flow",
              title: "发布审批流程",
              height: 600,
              laneCount: 0,
              stageCount: 0,
              nodeCount: 4,
              edgeCount: 4,
            },
          },
        ],
      },
    });

    const ops = readDeltaOperations(server);
    const cardNode = (ops[0]!.value as { n: JsonMlElement }).n;
    expect(validateAdocBlocksSchema([cardNode])).toEqual([]);
    expect((cardNode[1] as { height: number }).height).toBe(600);

    const stageData = (ops[1]!.value as {
      payload: { data: { data: { parts: { stage: { data: { pages: Array<{ shapes: Array<ShapeBox | PolyLineShape> }> } } } } } };
    }).payload.data.data.parts.stage.data;
    const shapes = stageData.pages[0]!.shapes;
    const presets = shapes.filter((s): s is ShapeBox => s.type === "DMLPreset");
    const frames = shapes.filter((s): s is ShapeBox => s.type === "frame");
    expect(frames).toHaveLength(0);

    // 验证拓扑分层从左到右无重叠（含环路 review <-> revise）
    for (let i = 0; i < presets.length; i += 1) {
      for (let j = i + 1; j < presets.length; j += 1) {
        expect(boxesOverlap(presets[i]!, presets[j]!)).toBe(false);
      }
    }
    const startBox = presets.find((p) => getShapeText(p) === "发起申请")!;
    const reviewBox = presets.find((p) => getShapeText(p) === "是否通过")!;
    const doneBox = presets.find((p) => getShapeText(p) === "归档结束")!;
    expect(startBox.geom).toBe("roundRect");
    expect(reviewBox.geom).toBe("diamond");
    expect(doneBox.geom).toBe("roundRect");
    expect(startBox.x).toBeLessThan(reviewBox.x);
    expect(reviewBox.x).toBeLessThan(doneBox.x);

    // 2. --mode replace 将普通段落替换为白板卡片
    const replaceSpec = {
      layout: "flow",
      height: 450,
      nodes: [
        { id: "a", label: "步骤一" },
        { id: "b", label: "步骤二" },
      ],
      edges: [{ from: "a", to: "b" }],
    };
    const replaceRes = await runCli(
      [
        "doc",
        "update",
        nodeId,
        "--mode",
        "replace",
        "--block-id",
        "blk-replace-me",
        "--revision",
        "3",
        "--content",
        ["```dingtalk-whiteboard", JSON.stringify(replaceSpec), "```"].join("\n"),
        "--yes",
      ],
      { env },
    );
    expect(replaceRes.exitCode, replaceRes.stdout).toBe(0);
    expect(JSON.parse(replaceRes.stdout)).toMatchObject({
      ok: true,
      data: {
        mode: "replace",
        applied: true,
        verified: true,
        newRevision: 4,
        addedBlocks: [
          {
            index: 1,
            type: "card",
            opaque: true,
            opaqueSubtype: "whiteboard",
            whiteboard: {
              layout: "flow",
              height: 450,
              nodeCount: 2,
              edgeCount: 1,
            },
          },
        ],
      },
    });
  });

  it("严格校验白板 Schema：非法 JSON、未知字段、空节点、重复 ID、悬空引用、自环、非法色值/高度均 Fail-Fast 且零 WS 建连", async () => {
    const server = await harness.startServer();
    const nodeId = "nodeWhiteboardInvalid03";
    server.setDocument({
      nodeId,
      title: "白板校验测试",
      baseVersion: 1,
      packageContent: buildAdocPackage([
        [
          "p",
          { uuid: "blk-p1" },
          ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, "锚点"]],
        ],
      ]),
    });
    const env = harness.createTestEnv(server);

    const invalidCases: Array<{ name: string; raw: string; expectedField?: string }> = [
      { name: "空白围栏", raw: "   \n  " },
      { name: "非法 JSON", raw: "{ invalid json" },
      { name: "非对象根节点", raw: '["not", "an", "object"]' },
      {
        name: "未知顶层字段",
        raw: JSON.stringify({
          layout: "flow",
          unknownProp: true,
          nodes: [{ id: "n1", label: "A" }],
        }),
        expectedField: "unknownProp",
      },
      {
        name: "未知节点嵌套字段",
        raw: JSON.stringify({
          layout: "flow",
          nodes: [{ id: "n1", label: "A", x: 100 }],
        }),
        expectedField: "nodes[0].x",
      },
      {
        name: "不支持的 schemaVersion",
        raw: JSON.stringify({
          schemaVersion: "2.0",
          layout: "flow",
          nodes: [{ id: "n1", label: "A" }],
        }),
      },
      {
        name: "非法 layout",
        raw: JSON.stringify({
          layout: "mindmap",
          nodes: [{ id: "n1", label: "A" }],
        }),
      },
      {
        name: "height 超出范围（过小）",
        raw: JSON.stringify({
          layout: "flow",
          height: 200,
          nodes: [{ id: "n1", label: "A" }],
        }),
      },
      {
        name: "height 超出范围（过大）",
        raw: JSON.stringify({
          layout: "flow",
          height: 1500,
          nodes: [{ id: "n1", label: "A" }],
        }),
      },
      {
        name: "空 nodes 列表",
        raw: JSON.stringify({
          layout: "flow",
          nodes: [],
        }),
      },
      {
        name: "空节点标签",
        raw: JSON.stringify({
          layout: "flow",
          nodes: [{ id: "n1", label: "   " }],
        }),
      },
      {
        name: "重复节点 ID",
        raw: JSON.stringify({
          layout: "flow",
          nodes: [
            { id: "dup", label: "节点1" },
            { id: "dup", label: "节点2" },
          ],
        }),
      },
      {
        name: "重复泳道 ID",
        raw: JSON.stringify({
          layout: "swimlane",
          lanes: [
            { id: "l1", title: "产品" },
            { id: "l1", title: "开发" },
          ],
          stages: [{ id: "s1", title: "阶段1" }],
          nodes: [{ id: "n1", label: "动作", laneId: "l1", stageId: "s1" }],
        }),
      },
      {
        name: "非法泳道色值",
        raw: JSON.stringify({
          layout: "swimlane",
          lanes: [{ id: "l1", title: "产品", color: "blue" }],
          stages: [{ id: "s1", title: "阶段1" }],
          nodes: [{ id: "n1", label: "动作", laneId: "l1", stageId: "s1" }],
        }),
      },
      {
        name: "非法节点 kind",
        raw: JSON.stringify({
          layout: "flow",
          nodes: [{ id: "n1", label: "A", kind: "hexagon" }],
        }),
      },
      {
        name: "swimlane 缺少 lanes",
        raw: JSON.stringify({
          layout: "swimlane",
          stages: [{ id: "s1", title: "阶段1" }],
          nodes: [{ id: "n1", label: "动作", laneId: "l1", stageId: "s1" }],
        }),
      },
      {
        name: "swimlane 缺少 stages",
        raw: JSON.stringify({
          layout: "swimlane",
          lanes: [{ id: "l1", title: "产品" }],
          nodes: [{ id: "n1", label: "动作", laneId: "l1", stageId: "s1" }],
        }),
      },
      {
        name: "swimlane 节点缺少 laneId",
        raw: JSON.stringify({
          layout: "swimlane",
          lanes: [{ id: "l1", title: "产品" }],
          stages: [{ id: "s1", title: "阶段1" }],
          nodes: [{ id: "n1", label: "动作", stageId: "s1" }],
        }),
      },
      {
        name: "swimlane 节点悬空 stageId",
        raw: JSON.stringify({
          layout: "swimlane",
          lanes: [{ id: "l1", title: "产品" }],
          stages: [{ id: "s1", title: "阶段1" }],
          nodes: [{ id: "n1", label: "动作", laneId: "l1", stageId: "missing_stage" }],
        }),
      },
      {
        name: "flow 布局下节点悬空 laneId（未声明 lanes）",
        raw: JSON.stringify({
          layout: "flow",
          nodes: [{ id: "n1", label: "动作", laneId: "ghost_lane" }],
        }),
        expectedField: "nodes[0].laneId",
      },
      {
        name: "flow 布局下节点悬空 stageId（未声明 stages）",
        raw: JSON.stringify({
          layout: "flow",
          nodes: [{ id: "n1", label: "动作", stageId: "ghost_stage" }],
        }),
        expectedField: "nodes[0].stageId",
      },
      {
        name: "edges 悬空引用",
        raw: JSON.stringify({
          layout: "flow",
          nodes: [{ id: "n1", label: "A" }],
          edges: [{ from: "n1", to: "missing_node" }],
        }),
      },
      {
        name: "edges 自环连线",
        raw: JSON.stringify({
          layout: "flow",
          nodes: [{ id: "n1", label: "A" }],
          edges: [{ from: "n1", to: "n1" }],
        }),
      },
    ];

    for (const testCase of invalidCases) {
      const md = ["```dingtalk-whiteboard", testCase.raw, "```"].join("\n");
      const res = await runCli(
        ["doc", "update", nodeId, "--mode", "append", "--content", md, "--yes"],
        { env },
      );
      expect(res.exitCode, `用例 "${testCase.name}" 应返回退出码 2，实际：${res.stdout}`).toBe(2);
      const parsed = JSON.parse(res.stdout);
      expect(parsed.errorCode, `用例 "${testCase.name}" 应返回 INVALID_ARGUMENT`).toBe(
        "INVALID_ARGUMENT",
      );
      if (testCase.expectedField) {
        expect(parsed.details?.field).toBe(testCase.expectedField);
      }
    }
    expect(server.wsConnections).toHaveLength(0);

    // 回归：高亮块内的 whiteboard 围栏不升级为白板，普通 json/mermaid 零回归
    const regressionMd = [
      "> [!NOTE]",
      "> ```whiteboard",
      "> not-a-whiteboard-inside-callout",
      "> ```",
      "",
      "```json",
      '{"hello":"world"}',
      "```",
      "",
      "```mermaid",
      "graph LR",
      "  A --> B",
      "```",
    ].join("\n");

    const regRes = await runCli(
      ["doc", "update", nodeId, "--mode", "append", "--content", regressionMd, "--dry-run"],
      { env },
    );
    expect(regRes.exitCode, regRes.stdout).toBe(0);
    expect(JSON.parse(regRes.stdout).data.addedBlocks).toMatchObject([
      { type: "callout", opaque: false },
      { type: "code", opaque: false },
      { type: "text_diagram", opaque: false },
    ]);
    expect(server.wsConnections).toHaveLength(0);
  });

  it("写后回读校验：服务端丢弃插件 part、篡改类型/节点文本或损坏 ArrowMarker/连线绑定时返回 WRITE_VERIFICATION_FAILED，附加良性元数据时仍通过", async () => {
    const server = await harness.startServer();
    const env = harness.createTestEnv(server);
    const spec = {
      layout: "flow",
      nodes: [
        { id: "n1", label: "提交变更" },
        { id: "n2", label: "完成验收" },
      ],
      edges: [{ from: "n1", to: "n2", label: "流转" }],
    };
    const markdown = ["```dingtalk-whiteboard", JSON.stringify(spec), "```"].join("\n");

    const setupDoc = (nodeId: string) => {
      server.setDocument({
        nodeId,
        title: "回读校验测试",
        baseVersion: 1,
        packageContent: buildAdocPackage([
          [
            "p",
            { uuid: "blk-base" },
            ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, "正文"]],
          ],
        ]),
      });
    };

    // 1. 服务端丢弃插件 part -> WRITE_VERIFICATION_FAILED
    setupDoc("nodeWbDropPart");
    server.setWsBehavior({ kind: "ack_drop_plugin_parts" });
    const dropRes = await runCli(
      ["doc", "update", "nodeWbDropPart", "--mode", "append", "--content", markdown, "--yes"],
      { env },
    );
    expect(dropRes.exitCode, dropRes.stdout).toBe(6);
    expect(JSON.parse(dropRes.stdout)).toMatchObject({
      ok: false,
      errorCode: "WRITE_VERIFICATION_FAILED",
    });

    // 2. 服务端清空插件 part.type -> WRITE_VERIFICATION_FAILED
    setupDoc("nodeWbStripType");
    server.setWsBehavior({
      kind: "ack_mutate_persisted_document",
      mutateDocument(doc) {
        for (const [id, part] of Object.entries(doc.parts ?? {})) {
          if (id !== "00000000-0000-0000-0000-000000000001") {
            delete part.type;
          }
        }
      },
    });
    const stripTypeRes = await runCli(
      ["doc", "update", "nodeWbStripType", "--mode", "append", "--content", markdown, "--yes"],
      { env },
    );
    expect(stripTypeRes.exitCode, stripTypeRes.stdout).toBe(6);
    expect(JSON.parse(stripTypeRes.stdout).errorCode).toBe("WRITE_VERIFICATION_FAILED");

    // 3. 服务端篡改节点文本 -> WRITE_VERIFICATION_FAILED
    setupDoc("nodeWbMutateText");
    server.setWsBehavior({
      kind: "ack_mutate_persisted_document",
      mutateDocument(doc) {
        for (const part of Object.values(doc.parts ?? {})) {
          if (part.type === WHITEBOARD_PLUGIN_TYPE) {
            const inner = (part.data as { data: { parts: { stage: { data: { pages: Array<{ shapes: Array<Record<string, unknown>> }> } } } } }).data;
            const target = inner.parts.stage.data.pages[0]!.shapes.find((s) => s.type === "DMLPreset");
            if (target) {
              target.text = {
                default: {
                  type: "rich-text",
                  children: [{ type: "paragraph", children: [{ text: "已被篡改" }] }],
                },
                $schema: "1",
              };
            }
          }
        }
      },
    });
    const mutateTextRes = await runCli(
      ["doc", "update", "nodeWbMutateText", "--mode", "append", "--content", markdown, "--yes"],
      { env },
    );
    expect(mutateTextRes.exitCode, mutateTextRes.stdout).toBe(6);
    expect(JSON.parse(mutateTextRes.stdout).errorCode).toBe("WRITE_VERIFICATION_FAILED");

    // 4. 服务端将 polyLine.toMarker 替换为非法字符串 "triangle" -> WRITE_VERIFICATION_FAILED
    setupDoc("nodeWbBadMarker");
    server.setWsBehavior({
      kind: "ack_mutate_persisted_document",
      mutateDocument(doc) {
        for (const part of Object.values(doc.parts ?? {})) {
          if (part.type === WHITEBOARD_PLUGIN_TYPE) {
            const inner = (part.data as { data: { parts: { stage: { data: { pages: Array<{ shapes: Array<Record<string, unknown>> }> } } } } }).data;
            const line = inner.parts.stage.data.pages[0]!.shapes.find((s) => s.type === "polyLine");
            if (line) {
              line.toMarker = "triangle";
            }
          }
        }
      },
    });
    const badMarkerRes = await runCli(
      ["doc", "update", "nodeWbBadMarker", "--mode", "append", "--content", markdown, "--yes"],
      { env },
    );
    expect(badMarkerRes.exitCode, badMarkerRes.stdout).toBe(6);
    expect(JSON.parse(badMarkerRes.stdout).errorCode).toBe("WRITE_VERIFICATION_FAILED");

    // 5. 服务端破坏 polyLine.to.id 悬空绑定 -> WRITE_VERIFICATION_FAILED
    setupDoc("nodeWbBadEdgeTarget");
    server.setWsBehavior({
      kind: "ack_mutate_persisted_document",
      mutateDocument(doc) {
        for (const part of Object.values(doc.parts ?? {})) {
          if (part.type === WHITEBOARD_PLUGIN_TYPE) {
            const inner = (part.data as { data: { parts: { stage: { data: { pages: Array<{ shapes: Array<Record<string, unknown>> }> } } } } }).data;
            const line = inner.parts.stage.data.pages[0]!.shapes.find((s) => s.type === "polyLine") as { to?: { id: string } } | undefined;
            if (line?.to) {
              line.to.id = "dangling_shape_id";
            }
          }
        }
      },
    });
    const badTargetRes = await runCli(
      ["doc", "update", "nodeWbBadEdgeTarget", "--mode", "append", "--content", markdown, "--yes"],
      { env },
    );
    expect(badTargetRes.exitCode, badTargetRes.stdout).toBe(6);
    expect(JSON.parse(badTargetRes.stdout).errorCode).toBe("WRITE_VERIFICATION_FAILED");

    // 6. 服务端在元数据 part 附加良性字段（如 preferences.zoom）时，语义回读校验仍通过
    setupDoc("nodeWbBenignMeta");
    server.setWsBehavior({
      kind: "ack_mutate_persisted_document",
      mutateDocument(doc) {
        for (const part of Object.values(doc.parts ?? {})) {
          if (part.type === WHITEBOARD_PLUGIN_TYPE) {
            const inner = (part.data as { data: { parts: Record<string, { data: Record<string, unknown> }> } }).data;
            inner.parts.preferences!.data.zoom = 1.25;
            inner.parts.shape_update_info!.data.lastCompacted = 1730000000000;
          }
        }
      },
    });
    const benignRes = await runCli(
      ["doc", "update", "nodeWbBenignMeta", "--mode", "append", "--content", markdown, "--yes"],
      { env },
    );
    expect(benignRes.exitCode, benignRes.stdout).toBe(0);
    expect(JSON.parse(benignRes.stdout).data.verified).toBe(true);
  });

  it("doc read 识别 application/x-alidocs-plugin-draw 为 opaqueSubtype: whiteboard 并提取脱敏可读摘要；保留块防误删门禁与锚定插入生效", async () => {
    const server = await harness.startServer();
    const nodeId = "nodeWhiteboardReadAndGuard05";
    server.setDocument({
      nodeId,
      title: "白板回读与保护测试",
      baseVersion: 1,
      packageContent: buildAdocPackage([
        [
          "h1",
          { uuid: "blk-head" },
          ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, "架构图章"]],
        ],
      ]),
    });
    const env = harness.createTestEnv(server);

    const spec = {
      layout: "swimlane",
      title: '发布流程 "核心" --> 评审',
      lanes: [
        { id: "pm", title: "产品" },
        { id: "dev", title: "开发" },
      ],
      stages: [{ id: "s1", title: "设计" }],
      nodes: [
        { id: "a", label: "需求冻结", laneId: "pm", stageId: "s1" },
        { id: "b", label: "接口联调", laneId: "dev", stageId: "s1" },
      ],
      edges: [{ from: "a", to: "b" }],
    };

    const writeRes = await runCli(
      [
        "doc",
        "update",
        nodeId,
        "--mode",
        "append",
        "--content",
        ["```dingtalk-whiteboard", JSON.stringify(spec), "```"].join("\n"),
        "--yes",
      ],
      { env },
    );
    expect(writeRes.exitCode, writeRes.stdout).toBe(0);
    const whiteboardBlockId = JSON.parse(writeRes.stdout).data.addedBlocks[0].blockId as string;

    // 1. doc read --with-ids 与 --format json 均标记 opaque: true, opaqueSubtype: "whiteboard", 可读 opaqueSummary
    for (const flags of [["--with-ids"], ["--format", "json"]]) {
      const readRes = await runCli(["doc", "read", nodeId, ...flags], { env });
      expect(readRes.exitCode, readRes.stdout).toBe(0);
      const { blocks, markdown } = JSON.parse(readRes.stdout).data;
      expect(blocks[1]).toMatchObject({
        blockId: whiteboardBlockId,
        type: "card",
        opaque: true,
        opaqueSubtype: "whiteboard",
      });
      expect(blocks[1].opaqueSummary).toContain('发布流程 "核心" --> 评审');
      expect(blocks[1].opaqueSummary).toContain("需求冻结");
      expect(blocks[1].opaqueSummary.length).toBeLessThanOrEqual(100);
      expect(markdown).toContain(`<!-- block:${whiteboardBlockId} type:card subtype:whiteboard summary:"`);
      expect(markdown).toContain("&quot;核心&quot; &#45;&#45;&gt; 评审");
    }

    // 2. replace 命中白板块未传 --force -> OPAQUE_BLOCK_PROTECTED（退出码 4）
    const replaceBlocked = await runCli(
      [
        "doc",
        "update",
        nodeId,
        "--mode",
        "replace",
        "--block-id",
        whiteboardBlockId,
        "--content",
        "替换内容",
        "--yes",
      ],
      { env },
    );
    expect(replaceBlocked.exitCode).toBe(4);
    expect(JSON.parse(replaceBlocked.stdout)).toMatchObject({
      errorCode: "OPAQUE_BLOCK_PROTECTED",
      details: {
        affectedOpaqueBlocks: [
          {
            blockId: whiteboardBlockId,
            type: "card",
            subtype: "whiteboard",
          },
        ],
      },
    });

    // 3. delete 命中白板块未传 --force -> OPAQUE_BLOCK_PROTECTED（退出码 4）
    const deleteBlocked = await runCli(
      [
        "doc",
        "update",
        nodeId,
        "--mode",
        "delete",
        "--block-id",
        whiteboardBlockId,
        "--yes",
      ],
      { env },
    );
    expect(deleteBlocked.exitCode).toBe(4);
    expect(JSON.parse(deleteBlocked.stdout).errorCode).toBe("OPAQUE_BLOCK_PROTECTED");

    // 4. overwrite 命中含白板块的文档未传 --force -> UNSUPPORTED_OVERWRITE_RISK（退出码 4）
    const overwriteBlocked = await runCli(
      [
        "doc",
        "update",
        nodeId,
        "--mode",
        "overwrite",
        "--content",
        "整篇新正文",
        "--yes",
      ],
      { env },
    );
    expect(overwriteBlocked.exitCode).toBe(4);
    expect(JSON.parse(overwriteBlocked.stdout).errorCode).toBe("UNSUPPORTED_OVERWRITE_RISK");

    // 5. insert 锚定在白板块之后无需 --force 且 100% 保留白板无损
    const insertAnchored = await runCli(
      [
        "doc",
        "update",
        nodeId,
        "--mode",
        "insert",
        "--block-id",
        whiteboardBlockId,
        "--position",
        "after",
        "--content",
        "白板下方补充说明",
        "--yes",
      ],
      { env },
    );
    expect(insertAnchored.exitCode, insertAnchored.stdout).toBe(0);
    expect(JSON.parse(insertAnchored.stdout).data.verified).toBe(true);

    // 6. 读取钉钉原生白板时跳过默认占位文案（如 "双击输入文本"）并对长文本/凭据脱敏截断
    const existingBoardNodeId = "nodeExistingWhiteboard06";
    server.setDocument({
      nodeId: existingBoardNodeId,
      title: "已有白板摘要测试",
      baseVersion: 1,
      packageContent: buildAdocPackage(
        [
          [
            "card",
            {
              uuid: "blk-native-wb",
              cardType: "hetu",
              height: 600,
              metadata: { id: "part-native-wb", type: WHITEBOARD_PLUGIN_TYPE },
            },
            ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, ""]],
          ],
        ],
        {
          extraParts: {
            "part-native-wb": {
              id: "part-native-wb",
              type: WHITEBOARD_PLUGIN_TYPE,
              version: 1,
              data: {
                data: {
                  version: 1,
                  type: "application/x-alidocs-package",
                  main: "stage",
                  parts: {
                    stage: {
                      id: "stage",
                      type: "application/x-alidocs-draw",
                      version: "2.0.0",
                      data: {
                        pages: [
                          {
                            id: "page",
                            type: "page",
                            shapes: [
                              {
                                id: "s_placeholder",
                                type: "DMLPreset",
                                text: {
                                  default: {
                                    type: "rich-text",
                                    children: [{ type: "paragraph", children: [{ text: "双击输入文本" }] }],
                                  },
                                },
                              },
                              {
                                id: "s_real_1",
                                type: "DMLPreset",
                                text: {
                                  default: {
                                    type: "rich-text",
                                    children: [{ type: "paragraph", children: [{ text: "订单履约链路" }] }],
                                  },
                                },
                              },
                              {
                                id: "s_real_2",
                                type: "DMLPreset",
                                text: {
                                  default: {
                                    type: "rich-text",
                                    children: [
                                      {
                                        type: "paragraph",
                                        children: [
                                          {
                                            text: "凭证 WHITEBOARD_COOKIE_SECRET_112233 与超长描述文本".repeat(3),
                                          },
                                        ],
                                      },
                                    ],
                                  },
                                },
                              },
                            ],
                          },
                        ],
                      },
                    },
                  },
                },
              },
            },
          },
        },
      ),
    });

    const nativeRead = await runCli(["doc", "read", existingBoardNodeId, "--with-ids"], { env });
    expect(nativeRead.exitCode, nativeRead.stdout).toBe(0);
    expect(nativeRead.stdout).not.toContain("WHITEBOARD_COOKIE_SECRET");
    const nativeBlock = JSON.parse(nativeRead.stdout).data.blocks[0];
    expect(nativeBlock).toMatchObject({
      blockId: "blk-native-wb",
      opaque: true,
      opaqueSubtype: "whiteboard",
    });
    expect(nativeBlock.opaqueSummary).not.toContain("双击输入文本");
    expect(nativeBlock.opaqueSummary).toContain("订单履约链路");
    expect(nativeBlock.opaqueSummary).toContain("<REDACTED>");
    expect(nativeBlock.opaqueSummary.length).toBeLessThanOrEqual(100);

    // 7. 仅包含默认占位文案（"双击输入文本"）的白板不得把占位文案泄露到 opaqueSummary
    const placeholderOnlyNodeId = "nodePlaceholderOnlyWhiteboard07";
    server.setDocument({
      nodeId: placeholderOnlyNodeId,
      title: "纯占位白板测试",
      baseVersion: 1,
      packageContent: buildAdocPackage(
        [
          [
            "card",
            {
              uuid: "blk-placeholder-wb",
              cardType: "hetu",
              height: 600,
              metadata: { id: "part-placeholder-wb", type: WHITEBOARD_PLUGIN_TYPE },
            },
            ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, ""]],
          ],
        ],
        {
          extraParts: {
            "part-placeholder-wb": {
              id: "part-placeholder-wb",
              type: WHITEBOARD_PLUGIN_TYPE,
              version: 1,
              data: {
                data: {
                  version: 1,
                  type: "application/x-alidocs-package",
                  main: "stage",
                  parts: {
                    stage: {
                      id: "stage",
                      type: "application/x-alidocs-draw",
                      version: "2.0.0",
                      data: {
                        pages: [
                          {
                            id: "page",
                            type: "page",
                            shapes: [
                              {
                                id: "s_placeholder_1",
                                type: "DMLPreset",
                                text: {
                                  default: {
                                    type: "rich-text",
                                    children: [{ type: "paragraph", children: [{ text: "双击输入文本" }] }],
                                  },
                                },
                              },
                            ],
                          },
                        ],
                      },
                    },
                  },
                },
              },
            },
          },
        },
      ),
    });

    const placeholderRead = await runCli(["doc", "read", placeholderOnlyNodeId, "--with-ids"], { env });
    expect(placeholderRead.exitCode, placeholderRead.stdout).toBe(0);
    const placeholderBlock = JSON.parse(placeholderRead.stdout).data.blocks[0];
    expect(placeholderBlock).toMatchObject({
      blockId: "blk-placeholder-wb",
      opaque: true,
      opaqueSubtype: "whiteboard",
    });
    expect(placeholderBlock.opaqueSummary).toBeUndefined();
    expect(placeholderRead.stdout).not.toContain("双击输入文本");
  });

  it("多行节点标签按换行拆分为多个 rich-text paragraph，且通过写后回读校验与 opaqueSummary 提取", async () => {
    const server = await harness.startServer();
    const nodeId = "nodeWhiteboardMultiline08";
    server.setDocument({
      nodeId,
      title: "多行节点白板测试",
      baseVersion: 1,
      packageContent: buildAdocPackage([
        [
          "p",
          { uuid: "blk-base" },
          ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, "锚点"]],
        ],
      ]),
    });
    const env = harness.createTestEnv(server);
    const spec = {
      layout: "swimlane",
      lanes: [
        { id: "pm", title: "产品" },
        { id: "dev", title: "开发" },
      ],
      stages: [{ id: "s1", title: "澄清" }],
      nodes: [
        { id: "n1", label: "主标题\n副说明", laneId: "pm", stageId: "s1", kind: "start" },
        { id: "n2", label: "开发评审", laneId: "dev", stageId: "s1" },
      ],
      edges: [{ from: "n1", to: "n2" }],
    };

    const writeRes = await runCli(
      [
        "doc",
        "update",
        nodeId,
        "--mode",
        "append",
        "--content",
        ["```dingtalk-whiteboard", JSON.stringify(spec), "```"].join("\n"),
        "--yes",
      ],
      { env },
    );
    expect(writeRes.exitCode, writeRes.stdout).toBe(0);
    const writeParsed = JSON.parse(writeRes.stdout);
    expect(writeParsed.data.verified).toBe(true);

    const ops = readDeltaOperations(server);
    const pluginOp = ops[1]!;
    const stagePart = (
      pluginOp.value as {
        payload: {
          data: {
            data: {
              parts: {
                stage: { data: { pages: Array<{ shapes: ShapeBox[] }> } };
              };
            };
          };
        };
      }
    ).payload.data.data.parts.stage;
    const multilineShape = stagePart.data.pages[0]!.shapes.find(
      (s) => s.type === "DMLPreset" && getShapeText(s) === "主标题 副说明",
    );
    expect(multilineShape).toBeDefined();
    expect(multilineShape!.text?.default?.children).toHaveLength(2);
    expect(
      multilineShape!.text?.default?.children?.map((p) =>
        (p.children ?? []).map((span) => span.text ?? "").join(""),
      ),
    ).toEqual(["主标题", "副说明"]);

    const readRes = await runCli(["doc", "read", nodeId, "--format", "json", "--omit-raw"], {
      env,
    });
    expect(readRes.exitCode, readRes.stdout).toBe(0);
    const wbBlock = JSON.parse(readRes.stdout).data.blocks[1];
    expect(wbBlock.opaqueSubtype).toBe("whiteboard");
    expect(wbBlock.opaqueSummary).toContain("主标题 副说明");
  });

  it("支持 subtitle、footer、虚线/自定义色连线及跨行跨列正交避障路由", async () => {
    const server = await harness.startServer();
    const nodeId = "nodeWhiteboardOrthogonal09";
    server.setDocument({
      nodeId,
      title: "正交避障与装饰测试",
      baseVersion: 1,
      packageContent: buildAdocPackage([
        [
          "p",
          { uuid: "blk-base" },
          ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, "锚点"]],
        ],
      ]),
    });
    const env = harness.createTestEnv(server);
    const spec = {
      layout: "swimlane",
      title: "实施中新增需求如何处理",
      subtitle: "评估追加范围，决定留在原 Issue 还是单独排期",
      footer: "独立交付或延期时另开关联 Issue。",
      height: 440,
      lanes: [
        { id: "pm", title: "产品" },
        { id: "dev", title: "开发" },
        { id: "qa", title: "测试" },
      ],
      stages: [
        { id: "eval", title: "登记与评估" },
        { id: "scope", title: "决定交付范围" },
        { id: "impl", title: "实施与复验" },
      ],
      nodes: [
        { id: "n_pm", label: "登记到原 Issue", laneId: "pm", stageId: "eval" },
        { id: "n_qa", label: "评估回归范围", laneId: "qa", stageId: "eval" },
        { id: "d_scope", label: "本期纳入？", laneId: "pm", stageId: "scope", kind: "decision" },
        { id: "n_dev_top", label: "更新原单", laneId: "dev", stageId: "scope" },
        { id: "n_dev_bot", label: "建关联 Issue", laneId: "dev", stageId: "scope" },
        { id: "n_impl", label: "分支 CI 发布", laneId: "dev", stageId: "impl" },
      ],
      edges: [
        { from: "n_qa", to: "d_scope" },
        { from: "d_scope", to: "n_dev_top", label: "是" },
        { from: "d_scope", to: "n_dev_bot", label: "否", color: "#B45309" },
        { from: "n_dev_top", to: "n_impl" },
        { from: "n_dev_bot", to: "n_impl", style: "dashed" },
      ],
    };

    const writeRes = await runCli(
      [
        "doc",
        "update",
        nodeId,
        "--mode",
        "append",
        "--content",
        ["```dingtalk-whiteboard", JSON.stringify(spec), "```"].join("\n"),
        "--yes",
      ],
      { env },
    );
    expect(writeRes.exitCode, writeRes.stdout).toBe(0);
    const writeParsed = JSON.parse(writeRes.stdout);
    expect(writeParsed.data.verified).toBe(true);

    const ops = readDeltaOperations(server);
    const stageData = (
      ops[1]!.value as {
        payload: {
          data: {
            data: {
              parts: {
                stage: { data: { pages: Array<{ shapes: Array<ShapeBox | PolyLineShape> }> } };
              };
            };
          };
        };
      }
    ).payload.data.data.parts.stage.data;
    const shapes = stageData.pages[0]!.shapes;
    const presets = shapes.filter((s): s is ShapeBox => s.type === "DMLPreset");
    const lines = shapes.filter((s): s is PolyLineShape => s.type === "polyLine");

    const titleShape = presets.find((p) => p.id === "board_title");
    expect(titleShape).toBeDefined();
    expect(getShapeText(titleShape!)).toBe(
      "实施中新增需求如何处理 评估追加范围，决定留在原 Issue 还是单独排期",
    );
    const footerShape = presets.find((p) => p.id === "board_footer");
    expect(footerShape).toBeDefined();
    expect(getShapeText(footerShape!)).toBe("独立交付或延期时另开关联 Issue。");

    const idByLabel = new Map(presets.map((p) => [getShapeText(p), p.id]));
    const crossEdge = lines.find(
      (l) =>
        l.from.id === idByLabel.get("评估回归范围") &&
        l.to.id === idByLabel.get("本期纳入？"),
    );
    expect(crossEdge?.throughPoints.length).toBeGreaterThanOrEqual(2);

    const obstacleAvoidEdge = lines.find(
      (l) =>
        l.from.id === idByLabel.get("更新原单") &&
        l.to.id === idByLabel.get("分支 CI 发布"),
    );
    expect(obstacleAvoidEdge?.from.index).toBe(1);
    expect(obstacleAvoidEdge?.to.index).toBe(0);
    expect(obstacleAvoidEdge?.throughPoints.length).toBe(3);

    const colorEdge = lines.find(
      (l) =>
        l.from.id === idByLabel.get("本期纳入？") &&
        l.to.id === idByLabel.get("建关联 Issue"),
    );
    expect(colorEdge?.stroke).toBe("#B45309");

    const dashedEdge = lines.find(
      (l) =>
        l.from.id === idByLabel.get("建关联 Issue") &&
        l.to.id === idByLabel.get("分支 CI 发布"),
    );
    expect(dashedEdge?.strokeDash).toEqual([6, 4]);
  });

  it("同行双向回退边走节点下方回环路径，且多白板生成全局唯一的 ArrowMarker ID", async () => {
    const server = await harness.startServer();
    const nodeId = "nodeWhiteboardBidiMarkers10";
    server.setDocument({
      nodeId,
      title: "同行回环与全局唯一箭头测试",
      baseVersion: 1,
      packageContent: buildAdocPackage([
        [
          "p",
          { uuid: "blk-base" },
          ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, "锚点"]],
        ],
      ]),
    });
    const env = harness.createTestEnv(server);

    const spec = {
      layout: "swimlane",
      lanes: [
        { id: "dev", title: "开发" },
        { id: "qa", title: "测试" },
      ],
      stages: [{ id: "dev_test", title: "开发与提测" }],
      nodes: [
        { id: "dev_ci", label: "开发并提测", laneId: "dev", stageId: "dev_test" },
        { id: "qa_pass", label: "提测通过？", laneId: "qa", stageId: "dev_test", kind: "decision" },
      ],
      edges: [
        { from: "dev_ci", to: "qa_pass" },
        { from: "qa_pass", to: "dev_ci", label: "退回修正", color: "#B45309" },
      ],
    };

    const md = [
      "```dingtalk-whiteboard",
      JSON.stringify(spec),
      "```",
      "",
      "```dingtalk-whiteboard",
      JSON.stringify(spec),
      "```",
    ].join("\n");

    const writeRes = await runCli(
      ["doc", "update", nodeId, "--mode", "append", "--content", md, "--yes"],
      { env },
    );
    expect(writeRes.exitCode, writeRes.stdout).toBe(0);
    expect(JSON.parse(writeRes.stdout).data.verified).toBe(true);

    const ops = readDeltaOperations(server);
    const pluginOps = ops.filter(
      (op) => (op.value as { type?: string })?.type === "init_we_plugin",
    );
    expect(pluginOps).toHaveLength(2);

    const getShapes = (op: Record<string, unknown>) =>
      (
        op.value as {
          payload: {
            data: {
              data: {
                parts: {
                  stage: { data: { pages: Array<{ shapes: Array<ShapeBox | PolyLineShape> }> } };
                };
              };
            };
          };
        }
      ).payload.data.data.parts.stage.data.pages[0]!.shapes;

    const shapes1 = getShapes(pluginOps[0]!);
    const shapes2 = getShapes(pluginOps[1]!);

    const lines1 = shapes1.filter((s): s is PolyLineShape => s.type === "polyLine");
    const lines2 = shapes2.filter((s): s is PolyLineShape => s.type === "polyLine");
    const markerIds1 = lines1.map((l) => (l.toMarker as { id: string }).id);
    const markerIds2 = lines2.map((l) => (l.toMarker as { id: string }).id);
    expect(new Set([...markerIds1, ...markerIds2]).size).toBe(4);

    const presets1 = shapes1.filter((s): s is ShapeBox => s.type === "DMLPreset");
    const devBox = presets1.find((p) => getShapeText(p) === "开发并提测")!;
    const qaBox = presets1.find((p) => getShapeText(p) === "提测通过？")!;

    const forwardLine = lines1.find((l) => l.from.id === devBox.id && l.to.id === qaBox.id)!;
    expect(forwardLine.from.index).toBe(1);
    expect(forwardLine.to.index).toBe(3);
    expect(forwardLine.throughPoints).toEqual([]);

    const returnLine = lines1.find((l) => l.from.id === qaBox.id && l.to.id === devBox.id)!;
    expect(returnLine.from.index).toBe(2);
    expect(returnLine.to.index).toBe(2);
    expect(returnLine.throughPoints).toHaveLength(2);
    expect(returnLine.stroke).toBe("#B45309");
    const absLoopY = returnLine.y + returnLine.throughPoints[0]!.y;
    expect(absLoopY).toBeGreaterThan(Math.max(devBox.y + devBox.height, qaBox.y + qaBox.height));
  });

  it("生成贯穿全表的横向虚线行分隔线与流程环节外框，并预留上下通道净空避免连线压线", async () => {
    const server = await harness.startServer();
    const nodeId = "nodeWhiteboardRowDividers11";
    server.setDocument({
      nodeId,
      title: "横向虚线分隔与通道净空测试",
      baseVersion: 1,
      packageContent: buildAdocPackage([
        [
          "p",
          { uuid: "blk-base" },
          ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, "锚点"]],
        ],
      ]),
    });
    const env = harness.createTestEnv(server);

    const spec = {
      layout: "swimlane",
      title: "横向虚线与通道净空",
      lanes: [
        { id: "pm", title: "产品" },
        { id: "dev", title: "开发" },
        { id: "qa", title: "测试" },
      ],
      stages: [
        { id: "s1", title: "阶段一" },
        { id: "s2", title: "阶段二" },
        { id: "s3", title: "阶段三" },
      ],
      nodes: [
        { id: "n1", label: "产品发起\n补充说明", laneId: "pm", stageId: "s1", kind: "start" },
        { id: "n2", label: "开发实现\n跑分支 CI", laneId: "dev", stageId: "s2" },
        { id: "n3", label: "提测通过？", laneId: "qa", stageId: "s2", kind: "decision" },
        { id: "n4", label: "发布分支", laneId: "dev", stageId: "s3", kind: "end" },
      ],
      edges: [
        { from: "n1", to: "n2" },
        { from: "n2", to: "n3" },
        { from: "n3", to: "n2", label: "退回修正", color: "#B45309" },
        { from: "n3", to: "n4", label: "通过" },
      ],
    };

    const md = ["```dingtalk-whiteboard", JSON.stringify(spec), "```"].join("\n");
    const writeRes = await runCli(
      ["doc", "update", nodeId, "--mode", "append", "--content", md, "--yes"],
      { env },
    );
    expect(writeRes.exitCode, writeRes.stdout).toBe(0);

    const ops = readDeltaOperations(server);
    const pluginOp = ops.find((op) => (op.value as { type?: string })?.type === "init_we_plugin")!;
    const shapes = (
      pluginOp.value as {
        payload: {
          data: {
            data: {
              parts: {
                stage: { data: { pages: Array<{ shapes: Array<ShapeBox | PolyLineShape> }> } };
              };
            };
          };
        };
      }
    ).payload.data.data.parts.stage.data.pages[0]!.shapes;

    const presets = shapes.filter((s): s is ShapeBox => s.type === "DMLPreset");
    const lines = shapes.filter((s): s is PolyLineShape => s.type === "polyLine");

    // 1) 阶段格去除边框，由左侧外框、底部外框和横向虚线贯穿全表
    const stageCells = presets.filter((p) => p.id.startsWith("stage_cell_"));
    expect(stageCells).toHaveLength(3);
    for (const cell of stageCells) {
      expect(cell.stroke).toBe("transparent");
      expect(cell.strokeWidth).toBe(0);
    }

    const borderLeft = presets.find((p) => p.id === "stage_border_left");
    const borderBottom = presets.find((p) => p.id === "stage_border_bottom");
    expect(borderLeft).toMatchObject({ geom: "line", width: 0, stroke: "#CBD5E1", strokeDash: [] });
    expect(borderBottom).toMatchObject({ geom: "line", height: 0, stroke: "#CBD5E1", strokeDash: [] });

    const dividers = presets.filter((p) => p.id.startsWith("row_divider_"));
    expect(dividers).toHaveLength(2);
    for (const divider of dividers) {
      expect(divider.geom).toBe("line");
      expect(divider.height).toBe(0);
      expect(divider.stroke).toBe("#CBD5E1");
      expect(divider.strokeDash).toEqual([5, 4]);
      expect(divider.x).toBe(stageCells[0]!.x);
      expect(divider.width).toBe(borderBottom!.width + 3 * 304);
    }

    // 2) 所有 DMLPreset（含零宽/零高线条）两两不重叠
    for (let i = 0; i < presets.length; i += 1) {
      for (let j = i + 1; j < presets.length; j += 1) {
        expect(boxesOverlap(presets[i]!, presets[j]!)).toBe(false);
      }
    }

    // 3) 行 2 底部回退环线位于行底虚线上方、行 2/行 3 顶部通道居中于虚线与节点顶部之间
    const dev2 = presets.find((p) => getShapeText(p).includes("开发实现"))!;
    const qa2 = presets.find((p) => getShapeText(p) === "提测通过？")!;
    const dev3 = presets.find((p) => getShapeText(p) === "发布分支")!;

    const divider1 = dividers[0]!;
    const divider2 = dividers[1]!;

    const returnLine = lines.find((l) => l.from.id === qa2.id && l.to.id === dev2.id)!;
    const absLoopY = returnLine.y + returnLine.throughPoints[0]!.y;
    expect(absLoopY).toBeGreaterThan(Math.max(dev2.y + dev2.height, qa2.y + qa2.height));
    expect(absLoopY).toBeLessThan(divider2.y - 16);

    const n1ToN2 = lines.find(
      (l) => l.from.id === presets.find((p) => getShapeText(p).includes("产品发起"))!.id && l.to.id === dev2.id,
    )!;
    const topGutterRow2 = n1ToN2.y + n1ToN2.throughPoints[0]!.y;
    expect(topGutterRow2).toBe(divider1.y + 13);
    expect(dev2.y - topGutterRow2).toBeGreaterThanOrEqual(16);

    const passToN4 = lines.find((l) => l.from.id === qa2.id && l.to.id === dev3.id)!;
    const topGutterRow3 = passToN4.y + passToN4.throughPoints[1]!.y;
    expect(topGutterRow3).toBe(divider2.y + 13);
    expect(dev3.y - topGutterRow3).toBeGreaterThanOrEqual(16);
  });

  it("支持 dtdoc whiteboard preview 离线校验、返回画布指标并导出 SVG，且黄金样本夹具满足全部结构不变式", async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "dtdoc-wb-preview-"));
    try {
      const spec = {
        schemaVersion: "1.0",
        layout: "swimlane",
        title: "通用迭代发布泳道示例",
        subtitle: "从需求澄清到发布归并",
        footer: "切换发布分支前先确认上一已发布分支已合回主干。",
        height: 416,
        lanes: [
          { id: "pm", title: "产品" },
          { id: "dev", title: "开发" },
          { id: "qa", title: "测试" },
        ],
        stages: [
          { id: "s1", title: "需求与开发" },
          { id: "s2", title: "复验与发布" },
        ],
        nodes: [
          { id: "n1", label: "确认需求范围\n补充验收条件", laneId: "pm", stageId: "s1", kind: "start" },
          { id: "n2", label: "实现并跑分支 CI", laneId: "dev", stageId: "s1", kind: "action" },
          { id: "n3", label: "复验通过？", laneId: "qa", stageId: "s1", kind: "decision" },
          { id: "n4", label: "发布并记录归并", laneId: "dev", stageId: "s2", kind: "end" },
        ],
        edges: [
          { from: "n1", to: "n2" },
          { from: "n2", to: "n3" },
          { from: "n3", to: "n2", label: "退回修正", color: "#B45309" },
          { from: "n3", to: "n4", label: "通过", style: "dashed" },
        ],
      };

      // 1) 纯 JSON + --content 离线运行（零会话、零网络）
      const jsonRes = await runCli(
        ["whiteboard", "preview", "--content", JSON.stringify(spec)],
        { env: { DTDOC_SESSION_PATH: path.join(tempDir, "missing-session.json") } },
      );
      expect(jsonRes.exitCode, jsonRes.stdout).toBe(0);
      const jsonParsed = JSON.parse(jsonRes.stdout);
      expect(jsonParsed).toMatchObject({
        ok: true,
        command: "whiteboard.preview",
        transport: "local",
        data: {
          whiteboard: {
            layout: "swimlane",
            title: "通用迭代发布泳道示例",
            stageWidth: 1056,
            stageHeight: expect.any(Number),
            recommendedHeight: expect.any(Number),
            laneCount: 3,
            stageCount: 2,
            nodeCount: 4,
            edgeCount: 4,
          },
        },
      });
      const expectedRec = Math.max(
        300,
        Math.min(
          1200,
          Math.round(
            (762 * jsonParsed.data.whiteboard.stageHeight) /
              jsonParsed.data.whiteboard.stageWidth,
          ),
        ),
      );
      expect(jsonParsed.data.whiteboard.recommendedHeight).toBe(expectedRec);

      // 2) Markdown 围栏文件 + --svg-out 导出完整 SVG
      const mdPath = path.join(tempDir, "board.md");
      const svgOutPath = path.join(tempDir, "out", "board-preview.svg");
      fs.writeFileSync(
        mdPath,
        `\`\`\`dingtalk-whiteboard\n${JSON.stringify(spec, null, 2)}\n\`\`\`\n`,
        "utf8",
      );
      const svgRes = await runCli(
        ["whiteboard", "preview", "--content-file", mdPath, "--svg-out", svgOutPath],
        { env: { DTDOC_SESSION_PATH: path.join(tempDir, "missing-session.json") } },
      );
      expect(svgRes.exitCode, svgRes.stdout).toBe(0);
      const svgParsed = JSON.parse(svgRes.stdout);
      expect(svgParsed.data.svgPath).toBe(path.resolve(svgOutPath));
      expect(svgParsed.data.svgBytes).toBeGreaterThan(500);
      const svgContent = fs.readFileSync(svgOutPath, "utf8");
      expect(svgContent).toContain("<svg ");
      expect(svgContent).toContain('stroke-dasharray="5,4"');
      expect(svgContent).toContain('stroke-dasharray="6,4"');
      expect(svgContent).toContain("通用迭代发布泳道示例");
      expect(svgContent).toContain("</svg>");

      // 3) 校验黄金样本夹具 tests/fixtures/whiteboard-stage-golden.json 结构不变式
      const goldenPath = path.resolve(import.meta.dirname, "fixtures", "whiteboard-stage-golden.json");
      const golden = JSON.parse(fs.readFileSync(goldenPath, "utf8")) as {
        card: JsonMlElement;
        pluginPart: { partId: string; partType: string; data: Record<string, unknown> };
      };
      expect(validateAdocBlocksSchema([golden.card])).toEqual([]);
      const reasons = verifyWhiteboardPluginPart(
        {
          id: golden.pluginPart.partId,
          type: golden.pluginPart.partType,
          version: 1,
          data: golden.pluginPart.data,
        },
        golden.pluginPart,
      );
      expect(reasons).toEqual([]);
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("离线 JSONML 校验器拒绝缺失 metadata.id / height / 文本叶子的非法 hetu card 节点", () => {
    const violations = validateAdocBlocksSchema([
      [
        "card",
        {
          uuid: "blk-bad-card",
          cardType: "hetu",
          height: 0,
          metadata: { type: WHITEBOARD_PLUGIN_TYPE },
        },
      ],
    ]);
    expect(violations).toEqual(
      expect.arrayContaining([
        expect.stringContaining("height"),
        expect.stringContaining("metadata.id"),
        expect.stringContaining('span[data-type="text"]'),
      ]),
    );
  });
});
