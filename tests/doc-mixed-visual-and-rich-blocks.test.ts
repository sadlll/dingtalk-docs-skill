import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import type { JsonMlElement } from "../src/adapters/types.js";
import { runCli } from "../src/cli/run-cli.js";
import { validateAdocBlocksSchema } from "./helpers/adoc-jsonml-validator.js";
import { buildAdocPackage } from "./helpers/fake-alidocs-http.js";
import type { FakeAlidocsServer } from "./helpers/fake-alidocs-server.js";
import { createTestServerHarness } from "./helpers/test-env.js";

const MAIN_PART_ID = "00000000-0000-0000-0000-000000000001";
const TEXT_DIAGRAM_PLUGIN_TYPE = "application/x-alidocs-plugin-text-diagram";
const FORMULA_PLUGIN_TYPE = "application/x-alidocs-plugin-formula";
const FLOWCHART_PLUGIN_TYPE = "application/x-alidocs-plugin-flowchart";
const WHITEBOARD_PLUGIN_TYPE = "application/x-alidocs-plugin-draw";

const DOC_ATOKEN = "MIXED_VISUAL_DOC_ATOKEN_SECRET_29";
const XSRF_TOKEN = "MIXED_VISUAL_XSRF_SECRET_29";

const harness = createTestServerHarness({
  tempDirPrefix: "dtdoc-mixed-visual-rich-test-",
  cookieHeader: `doc_atoken=${DOC_ATOKEN}; XSRF-TOKEN=${XSRF_TOKEN}`,
});

const extraTempDirs: string[] = [];

function createTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dtdoc-mixed-visual-fixtures-"));
  extraTempDirs.push(dir);
  return dir;
}

function crc32(buf: Buffer): number {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    crc ^= buf[i]!;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc & 1) !== 0 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1;
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function makePngChunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, "ascii");
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

function createValidPngBuffer(width: number, height: number): Buffer {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdrData = Buffer.alloc(13);
  ihdrData.writeUInt32BE(width, 0);
  ihdrData.writeUInt32BE(height, 4);
  ihdrData[8] = 8;
  ihdrData[9] = 2;
  const idatData = zlib.deflateSync(Buffer.from([0, 0, 0, 0]));
  return Buffer.concat([
    signature,
    makePngChunk("IHDR", ihdrData),
    makePngChunk("IDAT", idatData),
    makePngChunk("IEND", Buffer.alloc(0)),
  ]);
}

function buildTextCell(
  tcUuid: string,
  pUuid: string,
  text: string,
  options: { bold?: boolean; tcAttrs?: Record<string, unknown> } = {},
): JsonMlElement {
  const leafAttrs: Record<string, unknown> = { "data-type": "leaf" };
  if (options.bold) {
    leafAttrs.bold = true;
  }
  return [
    "tc",
    { uuid: tcUuid, ...(options.tcAttrs ?? {}) },
    [
      "p",
      { uuid: pUuid },
      ["span", { "data-type": "text" }, ["span", leafAttrs, text]],
    ],
  ];
}

function buildFlowchartCard(blockUuid: string, partUuid: string): JsonMlElement {
  return [
    "card",
    {
      cardType: "hetu",
      height: 360,
      metadata: {
        id: partUuid,
        type: FLOWCHART_PLUGIN_TYPE,
      },
      uuid: blockUuid,
    },
    ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, ""]],
  ];
}

function readLatestDeltaOperations(
  server: FakeAlidocsServer,
): Array<{ targetId: string; targetType: string; groupKey?: string; value: Record<string, unknown> }> {
  const conn = server.wsConnections[server.wsConnections.length - 1];
  const deltaFrame = conn?.frames.find(
    (f) => f.direction === "inbound" && f.frame.path === "/s/delta",
  );
  expect(deltaFrame).toBeDefined();
  return JSON.parse(
    String((deltaFrame!.frame.payload as Record<string, unknown>).operations),
  ) as Array<{ targetId: string; targetType: string; groupKey?: string; value: Record<string, unknown> }>;
}

function getWhiteboardShapes(
  server: FakeAlidocsServer,
  nodeId: string,
  partId: string,
): Array<Record<string, unknown>> {
  const pkg = server.getDocument(nodeId)?.packageContent as {
    parts: Record<
      string,
      {
        type?: string;
        data?: {
          data?: {
            parts?: {
              stage?: {
                data?: {
                  pages?: Array<{ shapes?: Array<Record<string, unknown>> }>;
                };
              };
            };
          };
        };
      }
    >;
  };
  const part = pkg.parts[partId];
  expect(part?.type).toBe(WHITEBOARD_PLUGIN_TYPE);
  return part?.data?.data?.parts?.stage?.data?.pages?.[0]?.shapes ?? [];
}

afterEach(async () => {
  await harness.cleanup();
  while (extraTempDirs.length > 0) {
    const dir = extraTempDirs.pop();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("图文与全量富文本混合原子更新全链路回归（PNG + 白板 + 四类富文本 + 普通代码块）(#29)", () => {
  it("在含既有正文与受保护保留块的文档上，单次 --mode insert 与 --mode append 原子混合写入全部块类型，验证 --dry-run 零上传/零 WS、压缩回读校验与既有保留块 100% 无损", async () => {
    const server = await harness.startServer();
    const nodeId = "nodeMixedVisualAtomic001";
    const existingFlowchartPartId = "part-existing-flowchart-001";

    const existingComplexTableRaw: JsonMlElement = [
      "table",
      { uuid: "blk-existing-complex-table", colsWidth: [200, 200, 200] },
      [
        "tr",
        { uuid: "tr-ex-1" },
        buildTextCell("tc-ex-1", "p-ex-1", "既有合并表头", {
          bold: true,
          tcAttrs: { colSpan: 2, bgColor: "#E6F4FF" },
        }),
        buildTextCell("tc-ex-2", "p-ex-2", "说明", { bold: true }),
      ],
      [
        "tr",
        { uuid: "tr-ex-2" },
        buildTextCell("tc-ex-3", "p-ex-3", "项 A"),
        buildTextCell("tc-ex-4", "p-ex-4", "项 B"),
        buildTextCell("tc-ex-5", "p-ex-5", "不可静默修改"),
      ],
    ];
    const existingFlowchartRaw = buildFlowchartCard(
      "blk-existing-flowchart",
      existingFlowchartPartId,
    );
    const existingFlowchartPart = {
      id: existingFlowchartPartId,
      type: FLOWCHART_PLUGIN_TYPE,
      version: 1,
      data: {
        mxGraphModel: {
          dx: 800,
          dy: 600,
          mxCellMap: {
            "2": { value: "既有审批流程图", geometry: { x: 100, y: 60 } },
          },
        },
      },
    };

    server.setDocument({
      nodeId,
      docKey: "doc_key_mixed_visual_001",
      title: "图文与全量富文本混合文档",
      baseVersion: 10,
      packageContent: buildAdocPackage(
        [
          [
            "h1",
            { uuid: "blk-seed-h1" },
            ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, "研发规范基线"]],
          ],
          [
            "p",
            { uuid: "blk-seed-p" },
            ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, "既有正文说明。"]],
          ],
          existingComplexTableRaw,
          existingFlowchartRaw,
          [
            "p",
            { uuid: "blk-seed-tail" },
            ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, "既有文末段落。"]],
          ],
        ],
        {
          extraParts: {
            [existingFlowchartPartId]: existingFlowchartPart,
          },
        },
      ),
    });

    const env = harness.createTestEnv(server);
    const dir = createTempDir();
    const assetsDir = path.join(dir, "assets");
    fs.mkdirSync(assetsDir, { recursive: true });

    const png1Bytes = createValidPngBuffer(320, 180);
    const png2Bytes = createValidPngBuffer(240, 120);
    const png3Bytes = createValidPngBuffer(400, 200);
    const png1Path = path.join(assetsDir, "arch-overview.png");
    const png2Path = path.join(assetsDir, "data-flow.png");
    const png3Path = path.join(assetsDir, "deploy-topology.png");
    fs.writeFileSync(png1Path, png1Bytes);
    fs.writeFileSync(png2Path, png2Bytes);
    fs.writeFileSync(png3Path, png3Bytes);

    const swimlaneSpec = {
      schemaVersion: "1.0",
      layout: "swimlane",
      title: "迭代协同泳道图",
      height: 640,
      lanes: [
        { id: "pm", title: "产品", color: "#1677FF" },
        { id: "dev", title: "开发", color: "#00B42A" },
        { id: "qa", title: "测试", color: "#FF7D00" },
      ],
      stages: [
        { id: "plan", title: "需求规划" },
        { id: "ship", title: "研发交付" },
      ],
      nodes: [
        { id: "n1", label: "编写规格", laneId: "pm", stageId: "plan", kind: "start" },
        { id: "n2", label: "编码实现", laneId: "dev", stageId: "ship", kind: "action" },
        { id: "n3", label: "回归验收", laneId: "qa", stageId: "ship", kind: "decision" },
        { id: "n4", label: "灰度发布", laneId: "pm", stageId: "ship", kind: "end" },
      ],
      edges: [
        { from: "n1", to: "n2", label: "评审通过" },
        { from: "n2", to: "n3", label: "提测" },
        { from: "n3", to: "n4", label: "通过" },
      ],
    };

    const insertMarkdown = [
      "## 混合视觉与富文本章节",
      "",
      "单次插入同时包含本地 PNG、泳道白板与全量富文本块，普通金额 $100 不误解析。",
      "",
      "![架构总览](./assets/arch-overview.png)",
      "",
      "![数据流图](./assets/data-flow.png)",
      "",
      "```dingtalk-whiteboard",
      JSON.stringify(swimlaneSpec, null, 2),
      "```",
      "",
      "| 模块 | 复杂度 |",
      "| --- | --- |",
      "| 自动布局 | $O(n \\log n)$ |",
      "",
      "```mermaid",
      "flowchart LR",
      "  Read --> Plan --> Commit",
      "```",
      "",
      "> [!WARNING]",
      "> 乐观锁递增条件：$\\Delta v = 1$，禁止绕过门禁。",
      "",
      "$$\\int_0^1 x^2 \\, dx = \\frac{1}{3}$$",
      "",
      "```json",
      '{"mode":"insert","atomic":true}',
      "```",
      "",
      "```ts",
      "export const version: number = 1;",
      "```",
      "",
      "```text",
      "plain text block",
      "```",
    ].join("\n");

    const insertFilePath = path.join(dir, "insert-mixed.md");
    fs.writeFileSync(insertFilePath, insertMarkdown, "utf8");

    // ------------------------------------------------------------------
    // 1. --mode insert --dry-run：锚定既有保留块之后（无需 --force），零上传、零 WS
    // ------------------------------------------------------------------
    const insertDryRun = await runCli(
      [
        "doc",
        "update",
        nodeId,
        "--mode",
        "insert",
        "--block-id",
        "blk-existing-flowchart",
        "--position",
        "after",
        "--revision",
        "10",
        "--content-file",
        insertFilePath,
        "--dry-run",
      ],
      { env },
    );
    expect(insertDryRun.exitCode, insertDryRun.stdout).toBe(0);
    expect(server.ossUploads).toHaveLength(0);
    expect(server.wsConnections).toHaveLength(0);

    const insertDryData = JSON.parse(insertDryRun.stdout) as {
      ok: boolean;
      transport: string;
      data: {
        mode: string;
        dryRun: boolean;
        applied: boolean;
        insertStartIndex: number;
        operationCount: number;
        riskSummary: { affectsOpaqueBlocks: boolean };
        addedBlocks: Array<{
          index: number;
          type: string;
          opaque?: boolean;
          opaqueSubtype?: string;
          image?: { name: string; width: number; height: number; size: number };
          whiteboard?: {
            layout: string;
            title?: string;
            laneCount: number;
            stageCount: number;
            nodeCount: number;
            edgeCount: number;
          };
        }>;
      };
    };
    expect(insertDryData).toMatchObject({
      ok: true,
      transport: "http",
      data: {
        mode: "insert",
        dryRun: true,
        applied: false,
        insertStartIndex: 4,
        // 12 body blocks + 5 companion plugin parts (1 whiteboard + 1 mermaid + 3 formulas)
        operationCount: 17,
        riskSummary: { affectsOpaqueBlocks: false },
      },
    });
    expect(insertDryData.data.addedBlocks.map((b) => b.type)).toEqual([
      "heading",
      "paragraph",
      "img",
      "img",
      "card",
      "table",
      "text_diagram",
      "callout",
      "paragraph",
      "code",
      "code",
      "code",
    ]);
    expect(insertDryData.data.addedBlocks[2]).toMatchObject({
      type: "img",
      opaque: true,
      opaqueSubtype: "image",
      image: { name: "arch-overview.png", width: 320, height: 180, size: png1Bytes.length },
    });
    expect(insertDryData.data.addedBlocks[3]).toMatchObject({
      type: "img",
      opaque: true,
      opaqueSubtype: "image",
      image: { name: "data-flow.png", width: 240, height: 120, size: png2Bytes.length },
    });
    expect(insertDryData.data.addedBlocks[4]).toMatchObject({
      type: "card",
      opaque: true,
      opaqueSubtype: "whiteboard",
      whiteboard: {
        layout: "swimlane",
        title: "迭代协同泳道图",
        laneCount: 3,
        stageCount: 2,
        nodeCount: 4,
        edgeCount: 3,
      },
    });

    // ------------------------------------------------------------------
    // 2. --mode insert --yes（开启延迟快照压缩仿真）：原子落盘 + 压缩回读全绿
    // ------------------------------------------------------------------
    server.setWsBehavior({ kind: "delayed_compaction_drop" });
    const insertCommit = await runCli(
      [
        "doc",
        "update",
        nodeId,
        "--mode",
        "insert",
        "--block-id",
        "blk-existing-flowchart",
        "--position",
        "after",
        "--revision",
        "10",
        "--content-file",
        insertFilePath,
        "--yes",
      ],
      { env },
    );
    expect(insertCommit.exitCode, insertCommit.stdout).toBe(0);
    expect(`${insertCommit.stdout}\n${insertCommit.stderr}`).not.toContain(DOC_ATOKEN);
    expect(`${insertCommit.stdout}\n${insertCommit.stderr}`).not.toContain(XSRF_TOKEN);

    const insertCommitParsed = JSON.parse(insertCommit.stdout);
    expect(insertCommitParsed).toMatchObject({
      ok: true,
      transport: "ws",
      data: {
        mode: "insert",
        applied: true,
        verified: true,
        baseRevision: 10,
        newRevision: 11,
        operationCount: 17,
        verification: {
          readBackTransport: "http",
          snapshotCompacted: true,
        },
      },
    });
    expect(server.ossUploads).toHaveLength(2);
    expect(server.ossUploads.map((u) => u.callbackVars["x:res_name"])).toEqual([
      "arch-overview.png",
      "data-flow.png",
    ]);
    for (const upload of server.ossUploads) {
      expect(upload.headers.cookie).toBeUndefined();
      expect(upload.headers["x-xsrf-token"]).toBeUndefined();
    }

    expect(server.wsConnections).toHaveLength(1);
    const insertOps = readLatestDeltaOperations(server);
    expect(insertOps).toHaveLength(17);
    expect(insertOps.filter((op) => op.targetId === MAIN_PART_ID)).toHaveLength(12);
    expect(insertOps.filter((op) => op.targetType === WHITEBOARD_PLUGIN_TYPE)).toHaveLength(1);
    expect(insertOps.filter((op) => op.targetType === TEXT_DIAGRAM_PLUGIN_TYPE)).toHaveLength(1);
    expect(insertOps.filter((op) => op.targetType === FORMULA_PLUGIN_TYPE)).toHaveLength(3);
    for (const op of insertOps) {
      expect(op.groupKey).toBe("host");
    }

    // ------------------------------------------------------------------
    // 3. --mode append --dry-run & --yes：使用 ```whiteboard 别名（flow 布局）+ 本地 PNG + 四类富文本
    // ------------------------------------------------------------------
    server.setWsBehavior({ kind: "ok" });
    const flowSpec = {
      schemaVersion: "1.0",
      layout: "flow",
      title: "发布审批流",
      height: 520,
      nodes: [
        { id: "start", label: "提交变更", kind: "start" },
        { id: "check", label: "自动化门禁", kind: "decision" },
        { id: "done", label: "生产生效", kind: "end" },
      ],
      edges: [
        { from: "start", to: "check" },
        { from: "check", to: "done", label: "全绿" },
      ],
    };

    const appendMarkdown = [
      "## 末尾追加视觉与富文本",
      "",
      "追加一段含行内公式 $E = mc^2$ 的说明。",
      "",
      `![部署拓扑](${png3Path})`,
      "",
      "```whiteboard",
      JSON.stringify(flowSpec, null, 2),
      "```",
      "",
      "| 环境 | 状态 |",
      "| --- | --- |",
      "| 预发 | 就绪 |",
      "",
      "```mermaid",
      "sequenceDiagram",
      "  CLI->>OSS: PUT PNG",
      "  CLI->>WS: /s/delta",
      "```",
      "",
      "> [!TIP]",
      "> 写入白板与 PNG 后均自动通过压缩回读校验。",
      "",
      "$$F = ma$$",
    ].join("\n");

    const appendDryRun = await runCli(
      [
        "doc",
        "update",
        nodeId,
        "--mode",
        "append",
        "--revision",
        "11",
        "--content",
        appendMarkdown,
        "--dry-run",
      ],
      { env },
    );
    expect(appendDryRun.exitCode, appendDryRun.stdout).toBe(0);
    // --dry-run 绝不产生新上传或新 WS 连接
    expect(server.ossUploads).toHaveLength(2);
    expect(server.wsConnections).toHaveLength(1);
    const appendDryParsed = JSON.parse(appendDryRun.stdout);
    expect(appendDryParsed).toMatchObject({
      ok: true,
      transport: "http",
      data: {
        mode: "append",
        dryRun: true,
        applied: false,
        // 8 body blocks + 4 plugin parts (1 flow whiteboard + 1 mermaid + 2 formulas)
        operationCount: 12,
      },
    });
    expect(
      (appendDryParsed.data.addedBlocks as Array<{ type: string }>).map((b) => b.type),
    ).toEqual([
      "heading",
      "paragraph",
      "img",
      "card",
      "table",
      "text_diagram",
      "callout",
      "paragraph",
    ]);
    expect(appendDryParsed.data.addedBlocks[2]).toMatchObject({
      type: "img",
      image: { name: "deploy-topology.png", width: 400, height: 200, size: png3Bytes.length },
    });
    expect(appendDryParsed.data.addedBlocks[3]).toMatchObject({
      type: "card",
      opaqueSubtype: "whiteboard",
      whiteboard: {
        layout: "flow",
        title: "发布审批流",
        nodeCount: 3,
        edgeCount: 2,
      },
    });

    const appendCommit = await runCli(
      [
        "doc",
        "update",
        nodeId,
        "--mode",
        "append",
        "--revision",
        "11",
        "--content",
        appendMarkdown,
        "--yes",
      ],
      { env },
    );
    expect(appendCommit.exitCode, appendCommit.stdout).toBe(0);
    expect(JSON.parse(appendCommit.stdout)).toMatchObject({
      ok: true,
      transport: "ws",
      data: {
        mode: "append",
        applied: true,
        verified: true,
        baseRevision: 11,
        newRevision: 12,
        operationCount: 12,
        verification: {
          readBackTransport: "http",
          snapshotCompacted: true,
        },
      },
    });
    expect(server.ossUploads).toHaveLength(3);
    expect(server.ossUploads[2]!.callbackVars["x:res_name"]).toBe("deploy-topology.png");
    expect(server.wsConnections).toHaveLength(2);
    const appendOps = readLatestDeltaOperations(server);
    expect(appendOps).toHaveLength(12);
    expect(appendOps.filter((op) => op.targetId === MAIN_PART_ID)).toHaveLength(8);
    expect(appendOps.filter((op) => op.targetType === WHITEBOARD_PLUGIN_TYPE)).toHaveLength(1);
    expect(appendOps.filter((op) => op.targetType === TEXT_DIAGRAM_PLUGIN_TYPE)).toHaveLength(1);
    expect(appendOps.filter((op) => op.targetType === FORMULA_PLUGIN_TYPE)).toHaveLength(2);

    // ------------------------------------------------------------------
    // 4. 全量纯 HTTP 回读核验：Schema 合法、既有保留块 100% 无损、新增 PNG/白板/富文本/代码块全部精准落盘
    // ------------------------------------------------------------------
    const readJsonRes = await runCli(["doc", "read", nodeId, "--format", "json"], { env });
    expect(readJsonRes.exitCode, readJsonRes.stdout).toBe(0);
    const readJson = JSON.parse(readJsonRes.stdout).data as {
      revision: number;
      blockCount: number;
      opaqueBlockCount: number;
      blocks: Array<{
        blockId: string;
        type: string;
        opaque: boolean;
        opaqueSubtype?: string;
        opaqueSummary?: string;
        markdown: string;
        raw: JsonMlElement;
      }>;
    };
    expect(readJson.revision).toBe(12);
    // 5 既有块 + 12 insert 块 + 8 append 块 = 25
    expect(readJson.blockCount).toBe(25);
    // 2 既有保留块 + 3 张 PNG + 2 张白板 = 7
    expect(readJson.opaqueBlockCount).toBe(7);
    expect(validateAdocBlocksSchema(readJson.blocks.map((b) => b.raw))).toEqual([]);

    // 校验插入位置精确落在 blk-existing-flowchart 与 blk-seed-tail 之间，追加位置落在 blk-seed-tail 之后
    expect(readJson.blocks.slice(0, 4).map((b) => b.blockId)).toEqual([
      "blk-seed-h1",
      "blk-seed-p",
      "blk-existing-complex-table",
      "blk-existing-flowchart",
    ]);
    expect(readJson.blocks.slice(4, 16).map((b) => b.type)).toEqual([
      "heading",
      "paragraph",
      "img",
      "img",
      "card",
      "table",
      "text_diagram",
      "callout",
      "paragraph",
      "code",
      "code",
      "code",
    ]);
    expect(readJson.blocks[16]?.blockId).toBe("blk-seed-tail");
    expect(readJson.blocks.slice(17).map((b) => b.type)).toEqual([
      "heading",
      "paragraph",
      "img",
      "card",
      "table",
      "text_diagram",
      "callout",
      "paragraph",
    ]);

    // 既有保留块 100% 原始 JSONML 与插件 part 无损
    const keptComplexTable = readJson.blocks.find((b) => b.blockId === "blk-existing-complex-table");
    const keptFlowchart = readJson.blocks.find((b) => b.blockId === "blk-existing-flowchart");
    expect(keptComplexTable?.raw).toEqual(existingComplexTableRaw);
    expect(keptFlowchart?.raw).toEqual(existingFlowchartRaw);
    const persistedParts = (
      server.getDocument(nodeId)!.packageContent as { parts: Record<string, unknown> }
    ).parts;
    expect(persistedParts[existingFlowchartPartId]).toEqual(existingFlowchartPart);

    // 核验 3 张新写入 PNG 的 src、resourceId 与 opaque 元信息
    const imgBlocks = readJson.blocks.filter((b) => b.type === "img");
    expect(imgBlocks).toHaveLength(3);
    for (let i = 0; i < 3; i += 1) {
      const imgBlk = imgBlocks[i]!;
      const upload = server.ossUploads[i]!;
      expect(imgBlk.opaque).toBe(true);
      expect(imgBlk.opaqueSubtype).toBe("image");
      expect(imgBlk.opaqueSummary).toBe(upload.callbackVars["x:res_name"]);
      const imgEl = imgBlk.raw[3] as JsonMlElement;
      expect(imgEl[1]).toMatchObject({
        name: upload.callbackVars["x:res_name"],
        src: upload.resourceUrl,
        extraData: { resourceId: upload.resourceId },
      });
    }

    // 核验 2 张新写入白板（swimlane + flow）的只读摘要与插件 part 完整性
    const wbBlocks = readJson.blocks.filter((b) => b.opaqueSubtype === "whiteboard");
    expect(wbBlocks).toHaveLength(2);
    expect(wbBlocks[0]!.opaque).toBe(true);
    expect(wbBlocks[0]!.opaqueSummary).toContain("迭代协同泳道图");
    expect(wbBlocks[1]!.opaque).toBe(true);
    expect(wbBlocks[1]!.opaqueSummary).toContain("发布审批流");

    for (const wbBlk of wbBlocks) {
      const meta = (wbBlk.raw[1] as { metadata: { id: string } }).metadata;
      const shapes = getWhiteboardShapes(server, nodeId, meta.id);
      const polyLines = shapes.filter((s) => s.type === "polyLine");
      expect(polyLines.length).toBeGreaterThanOrEqual(2);
      for (const line of polyLines) {
        expect(line.toMarker).toMatchObject({
          type: "ArrowMarker",
          content: { size: 6 },
        });
      }
    }
    const swimlanePartId = (wbBlocks[0]!.raw[1] as { metadata: { id: string } }).metadata.id;
    const swimlaneShapes = getWhiteboardShapes(server, nodeId, swimlanePartId);
    expect(swimlaneShapes.filter((s) => s.type === "frame")).toHaveLength(3);
    const swimlaneSerialized = JSON.stringify(swimlaneShapes);
    for (const label of ["编写规格", "编码实现", "回归验收", "灰度发布"]) {
      expect(swimlaneSerialized).toContain(label);
    }

    // 核验普通代码块（json / ts / text）与四类无损富文本块零回归
    const readWithIds = JSON.parse(
      (await runCli(["doc", "read", nodeId, "--with-ids"], { env })).stdout,
    ).data as { markdown: string };
    expect(readWithIds.markdown).toContain('```json\n{"mode":"insert","atomic":true}\n```');
    expect(readWithIds.markdown).toContain("```ts\nexport const version: number = 1;\n```");
    expect(readWithIds.markdown).toContain("```text\nplain text block\n```");
    expect(readWithIds.markdown).toContain("```mermaid\nflowchart LR\n  Read --> Plan --> Commit\n```");
    expect(readWithIds.markdown).toContain(
      "```mermaid\nsequenceDiagram\n  CLI->>OSS: PUT PNG\n  CLI->>WS: /s/delta\n```",
    );
    expect(readWithIds.markdown).toContain("| 自动布局 | $O(n \\log n)$ |");
    expect(readWithIds.markdown).toContain("> [!WARNING]\n> 乐观锁递增条件：$\\Delta v = 1$，禁止绕过门禁。");
    expect(readWithIds.markdown).toContain("$$\\int_0^1 x^2 \\, dx = \\frac{1}{3}$$");
    expect(readWithIds.markdown).toContain("$$F = ma$$");
    expect(readWithIds.markdown).toContain('subtype:whiteboard summary:"迭代协同泳道图');
    expect(readWithIds.markdown).toContain('subtype:whiteboard summary:"发布审批流');
  });

  it("新写入的 PNG 与白板块在后续 replace/delete/overwrite 触发完整保留块门禁，且普通代码块与 Mermaid /wbht 零回归", async () => {
    const server = await harness.startServer();
    const nodeId = "nodeMixedVisualGuard002";
    const existingFlowchartPartId = "part-guard-flowchart-002";

    server.setDocument({
      nodeId,
      docKey: "doc_key_mixed_guard_002",
      baseVersion: 4,
      packageContent: buildAdocPackage(
        [
          [
            "p",
            { uuid: "blk-guard-p1" },
            ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, "起始段落"]],
          ],
          buildFlowchartCard("blk-guard-flowchart", existingFlowchartPartId),
        ],
        {
          extraParts: {
            [existingFlowchartPartId]: {
              id: existingFlowchartPartId,
              type: FLOWCHART_PLUGIN_TYPE,
              version: 1,
              data: { mxGraphModel: { mxCellMap: { "2": { value: "保留流程图" } } } },
            },
          },
        },
      ),
    });

    const env = harness.createTestEnv(server);
    const dir = createTempDir();
    const pngPath = path.join(dir, "guard-shot.png");
    const replacementPngPath = path.join(dir, "should-not-upload.png");
    fs.writeFileSync(pngPath, createValidPngBuffer(160, 90));
    fs.writeFileSync(replacementPngPath, createValidPngBuffer(160, 90));

    const initialPayload = [
      `![保护截图](${pngPath})`,
      "",
      "```dingtalk-whiteboard",
      JSON.stringify({
        layout: "flow",
        title: "保护白板",
        nodes: [
          { id: "a", label: "起点", kind: "start" },
          { id: "b", label: "终点", kind: "end" },
        ],
        edges: [{ from: "a", to: "b" }],
      }),
      "```",
      "",
      "```json",
      '{"keep":true}',
      "```",
      "",
      "```ts",
      "const ok: boolean = true;",
      "```",
      "",
      "```text",
      "raw note",
      "```",
      "",
      "```mermaid",
      "graph TD",
      "  A --> B",
      "```",
    ].join("\n");

    const appendRes = await runCli(
      [
        "doc",
        "update",
        nodeId,
        "--mode",
        "append",
        "--revision",
        "4",
        "--content",
        initialPayload,
        "--yes",
      ],
      { env },
    );
    expect(appendRes.exitCode, appendRes.stdout).toBe(0);
    expect(server.ossUploads).toHaveLength(1);

    const afterAppend = JSON.parse(
      (await runCli(["doc", "read", nodeId, "--format", "json"], { env })).stdout,
    ).data as {
      revision: number;
      blocks: Array<{
        blockId: string;
        type: string;
        opaque: boolean;
        opaqueSubtype?: string;
        markdown: string;
      }>;
    };
    expect(afterAppend.revision).toBe(5);
    const pngBlock = afterAppend.blocks.find((b) => b.type === "img")!;
    const wbBlock = afterAppend.blocks.find((b) => b.opaqueSubtype === "whiteboard")!;
    const jsonCodeBlock = afterAppend.blocks.find(
      (b) => b.type === "code" && b.markdown.startsWith("```json"),
    )!;
    const tsCodeBlock = afterAppend.blocks.find(
      (b) => b.type === "code" && b.markdown.startsWith("```ts"),
    )!;
    const textCodeBlock = afterAppend.blocks.find(
      (b) => b.type === "code" && b.markdown.startsWith("```text"),
    )!;
    const mermaidBlock = afterAppend.blocks.find((b) => b.type === "text_diagram")!;

    expect(pngBlock.opaque).toBe(true);
    expect(wbBlock.opaque).toBe(true);
    expect(jsonCodeBlock.opaque).toBe(false);
    expect(tsCodeBlock.opaque).toBe(false);
    expect(textCodeBlock.opaque).toBe(false);
    expect(mermaidBlock.opaque).toBe(false);

    // 1. 以新写入 PNG（before）与白板（after）作为 --mode insert 锚点均无需 --force
    const insertBeforePng = await runCli(
      [
        "doc",
        "update",
        nodeId,
        "--mode",
        "insert",
        "--block-id",
        pngBlock.blockId,
        "--position",
        "before",
        "--revision",
        "5",
        "--content",
        "紧贴截图前的说明段落",
        "--yes",
      ],
      { env },
    );
    expect(insertBeforePng.exitCode, insertBeforePng.stdout).toBe(0);

    const insertAroundWb = await runCli(
      [
        "doc",
        "update",
        nodeId,
        "--mode",
        "insert",
        "--block-id",
        wbBlock.blockId,
        "--position",
        "after",
        "--revision",
        "6",
        "--content",
        "紧贴白板后的注释段落",
        "--yes",
      ],
      { env },
    );
    expect(insertAroundWb.exitCode, insertAroundWb.stdout).toBe(0);

    const wsCountBeforeGuards = server.wsConnections.length;
    const uploadCountBeforeGuards = server.ossUploads.length;

    // 2. replace 命中新写入 PNG（未带 --force）-> OPAQUE_BLOCK_PROTECTED 且零新上传/零 WS
    const replacePngBlocked = await runCli(
      [
        "doc",
        "update",
        nodeId,
        "--mode",
        "replace",
        "--block-id",
        pngBlock.blockId,
        "--revision",
        "7",
        "--content",
        `![不应上传](${replacementPngPath})`,
        "--yes",
      ],
      { env },
    );
    expect(replacePngBlocked.exitCode).toBe(4);
    expect(JSON.parse(replacePngBlocked.stdout)).toMatchObject({
      ok: false,
      errorCode: "OPAQUE_BLOCK_PROTECTED",
      details: {
        affectedOpaqueBlocks: [{ blockId: pngBlock.blockId, type: "img", subtype: "image" }],
      },
    });
    expect(server.ossUploads).toHaveLength(uploadCountBeforeGuards);
    expect(server.wsConnections).toHaveLength(wsCountBeforeGuards);

    // 3. replace 命中新写入白板（未带 --force）-> OPAQUE_BLOCK_PROTECTED
    const replaceWbBlocked = await runCli(
      [
        "doc",
        "update",
        nodeId,
        "--mode",
        "replace",
        "--block-id",
        wbBlock.blockId,
        "--revision",
        "7",
        "--content",
        "尝试覆盖白板",
        "--yes",
      ],
      { env },
    );
    expect(replaceWbBlocked.exitCode).toBe(4);
    expect(JSON.parse(replaceWbBlocked.stdout)).toMatchObject({
      ok: false,
      errorCode: "OPAQUE_BLOCK_PROTECTED",
      details: {
        affectedOpaqueBlocks: [
          { blockId: wbBlock.blockId, type: "card", subtype: "whiteboard" },
        ],
      },
    });

    // 4. delete 同时命中新写入 PNG 与白板（未带 --force）-> OPAQUE_BLOCK_PROTECTED
    const deleteBlocked = await runCli(
      [
        "doc",
        "update",
        nodeId,
        "--mode",
        "delete",
        "--block-id",
        `${pngBlock.blockId},${wbBlock.blockId}`,
        "--revision",
        "7",
        "--yes",
      ],
      { env },
    );
    expect(deleteBlocked.exitCode).toBe(4);
    expect(JSON.parse(deleteBlocked.stdout)).toMatchObject({
      ok: false,
      errorCode: "OPAQUE_BLOCK_PROTECTED",
      details: {
        affectedOpaqueBlocks: [
          { blockId: pngBlock.blockId, type: "img", subtype: "image" },
          { blockId: wbBlock.blockId, type: "card", subtype: "whiteboard" },
        ],
      },
    });

    // 5. overwrite（未带 --force）-> UNSUPPORTED_OVERWRITE_RISK，精确列出既有流程图 + 新 PNG + 新白板（绝不含代码块与 Mermaid）
    const overwriteBlocked = await runCli(
      [
        "doc",
        "update",
        nodeId,
        "--mode",
        "overwrite",
        "--revision",
        "7",
        "--content",
        "# 整篇重写",
        "--yes",
      ],
      { env },
    );
    expect(overwriteBlocked.exitCode).toBe(4);
    const overwriteParsed = JSON.parse(overwriteBlocked.stdout);
    expect(overwriteParsed).toMatchObject({
      ok: false,
      errorCode: "UNSUPPORTED_OVERWRITE_RISK",
      details: {
        opaqueBlockCount: 3,
      },
    });
    expect(
      (overwriteParsed.details.affectedOpaqueBlocks as Array<{ blockId: string }>).map(
        (b) => b.blockId,
      ),
    ).toEqual(["blk-guard-flowchart", pngBlock.blockId, wbBlock.blockId]);
    expect(server.wsConnections).toHaveLength(wsCountBeforeGuards);
    expect(server.ossUploads).toHaveLength(uploadCountBeforeGuards);

    // 6. 普通代码块（ts）与 Mermaid /wbht 替换无需 --force，零回归
    const replaceTsRes = await runCli(
      [
        "doc",
        "update",
        nodeId,
        "--mode",
        "replace",
        "--block-id",
        tsCodeBlock.blockId,
        "--revision",
        "7",
        "--content",
        "```ts\nconst updated: boolean = true;\n```",
        "--yes",
      ],
      { env },
    );
    expect(replaceTsRes.exitCode, replaceTsRes.stdout).toBe(0);

    const replaceMermaidRes = await runCli(
      [
        "doc",
        "update",
        nodeId,
        "--mode",
        "replace",
        "--block-id",
        mermaidBlock.blockId,
        "--revision",
        "8",
        "--content",
        "```mermaid\ngraph LR\n  Draft --> Shipped\n```",
        "--yes",
      ],
      { env },
    );
    expect(replaceMermaidRes.exitCode, replaceMermaidRes.stdout).toBe(0);

    // 7. 显式 --force --yes 可定点删除新写入的 PNG 与白板，既有流程图仍完好保留
    const forceDeleteRes = await runCli(
      [
        "doc",
        "update",
        nodeId,
        "--mode",
        "delete",
        "--block-id",
        `${pngBlock.blockId},${wbBlock.blockId}`,
        "--revision",
        "9",
        "--force",
        "--yes",
      ],
      { env },
    );
    expect(forceDeleteRes.exitCode, forceDeleteRes.stdout).toBe(0);
    expect(JSON.parse(forceDeleteRes.stdout)).toMatchObject({
      ok: true,
      transport: "ws",
      data: {
        removedBlockCount: 2,
        verified: true,
        newRevision: 10,
      },
    });

    const finalRead = JSON.parse(
      (await runCli(["doc", "read", nodeId, "--format", "markdown"], { env })).stdout,
    ).data as { revision: number; opaqueBlockCount: number; markdown: string };
    expect(finalRead.revision).toBe(10);
    expect(finalRead.opaqueBlockCount).toBe(1);
    expect(finalRead.markdown).toContain('```json\n{"keep":true}\n```');
    expect(finalRead.markdown).toContain("```ts\nconst updated: boolean = true;\n```");
    expect(finalRead.markdown).toContain("```text\nraw note\n```");
    expect(finalRead.markdown).toContain("```mermaid\ngraph LR\n  Draft --> Shipped\n```");
    expect(finalRead.markdown).toContain("紧贴截图前的说明段落");
    expect(finalRead.markdown).toContain("紧贴白板后的注释段落");
  });
});
