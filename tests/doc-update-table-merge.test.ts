import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { JsonMlElement } from "../src/adapters/types.js";
import { runCli, type CliDependencies } from "../src/cli/run-cli.js";
import { resolveRuntimeConfig } from "../src/config/runtime.js";
import { executeDocumentUpdate } from "../src/doc/update-pipeline.js";
import { SecretRedactor } from "../src/security/redaction.js";
import { DingTalkHttpClient } from "../src/transport/http-client.js";
import tableMergeFixture from "./fixtures/adoc-table-merge-compaction.json";
import tableStyleFixture from "./fixtures/adoc-table-style-compaction.json";
import { validateAdocBlocksSchema } from "./helpers/adoc-jsonml-validator.js";
import { buildAdocPackage } from "./helpers/fake-alidocs-http.js";
import type { FakeAlidocsServer } from "./helpers/fake-alidocs-server.js";
import { createTestServerHarness } from "./helpers/test-env.js";

const harness = createTestServerHarness({
  tempDirPrefix: "dtdoc-table-merge-test-",
  cookieHeader: "doc_atoken=TABLE_MERGE_COOKIE_SECRET; XSRF-TOKEN=TABLE_MERGE_XSRF_SECRET",
});
afterEach(() => harness.cleanup());

const nodeId = "nodeTableMerge01";

const keepParagraph: JsonMlElement = [
  "p",
  { uuid: "p-untouched" },
  ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, "保留正文段落"]],
];

function submittedDeltas(server: FakeAlidocsServer) {
  return server.wsConnections.flatMap(({ frames }) =>
    frames
      .filter(({ direction, frame }) => direction === "inbound" && frame.path === "/s/delta")
      .map(({ frame }) => frame.payload as { operations: string }),
  );
}

async function setupDoc(
  blocks: JsonMlElement[],
  options: {
    baseVersion?: number;
    packageOptions?: Parameters<typeof buildAdocPackage>[1];
  } = {},
) {
  const server = await harness.startServer();
  server.setDocument({
    nodeId,
    title: "表格合并测试文档",
    baseVersion: options.baseVersion ?? 10,
    packageContent: buildAdocPackage(blocks, options.packageOptions),
  });
  const env = harness.createTestEnv(server);
  return {
    server,
    env,
    run: (args: string[], deps: Partial<CliDependencies> = {}) =>
      runCli(["doc", ...args], { env, ...deps }),
    readJson: (extraArgs: string[] = []) =>
      runCli(["doc", "read", nodeId, "--format", "json", ...extraArgs], { env }),
  };
}

describe("doc read & table-style 兼容现代 hidden:true 全矩阵合并表格 (#58)", () => {
  it("doc read --format json --omit-raw 正确解析 #57 原生 hidden:true 合并表格元数据，且 table-style 可对其原地着色", async () => {
    const mergedTable = structuredClone(
      tableMergeFixture.nativeMergeSequence.finalCompacted.table,
    ) as JsonMlElement;
    const nativeSplitTableWithHiddenFalse = structuredClone(
      tableMergeFixture.nativeSplitSequence.finalCompacted.table,
    ) as JsonMlElement;
    // 构造一张仅含 hidden: false 且无底色的 2×2 普通表格，验证规范化为简单表格
    const uncoloredHiddenFalseTable: JsonMlElement = [
      "table",
      { uuid: "tbl-hidden-false-simple", colsWidth: [120, 120] },
      [
        "tr",
        { uuid: "tr-hf-1" },
        [
          "tc",
          { uuid: "tc-hf-1", colSpan: 1, rowSpan: 1, hidden: false },
          ["p", { uuid: "p-hf-1" }, ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, "列一"]]],
        ],
        [
          "tc",
          { uuid: "tc-hf-2", colSpan: 1, rowSpan: 1, hidden: false },
          ["p", { uuid: "p-hf-2" }, ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, "列二"]]],
        ],
      ],
      [
        "tr",
        { uuid: "tr-hf-2" },
        [
          "tc",
          { uuid: "tc-hf-3", colSpan: 1, rowSpan: 1, hidden: false },
          ["p", { uuid: "p-hf-3" }, ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, "值一"]]],
        ],
        [
          "tc",
          { uuid: "tc-hf-4", colSpan: 1, rowSpan: 1, hidden: false },
          ["p", { uuid: "p-hf-4" }, ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, "值二"]]],
        ],
      ],
    ];

    const { server, run, readJson } = await setupDoc([
      keepParagraph,
      mergedTable,
      nativeSplitTableWithHiddenFalse,
      uncoloredHiddenFalseTable,
    ]);

    const readRes = await readJson(["--omit-raw"]);
    expect(readRes.exitCode, readRes.stdout).toBe(0);
    expect(readRes.response, readRes.stdout).toMatchObject({
      ok: true,
      data: {
        blocks: [
          { blockId: "p-untouched", opaque: false },
          {
            blockId: "sample-table-1",
            type: "table",
            opaque: true,
            opaqueSubtype: "complex_table",
            opaqueSummary: expect.stringContaining("含合并单元格"),
            table: {
              rowCount: 4,
              columnCount: 4,
              cells: expect.arrayContaining([
                expect.objectContaining({
                  row: 1,
                  column: 1,
                  rowSpan: 1,
                  colSpan: 2,
                  background: "#E8F2FE",
                }),
                expect.objectContaining({
                  row: 2,
                  column: 1,
                  rowSpan: 2,
                  colSpan: 2,
                  background: "#ECF9F0",
                }),
                expect.objectContaining({
                  row: 2,
                  column: 3,
                  rowSpan: 2,
                  colSpan: 2,
                  background: "#F0EBF7",
                }),
                expect.objectContaining({
                  row: 4,
                  column: 4,
                  rowSpan: 1,
                  colSpan: 1,
                }),
              ]),
            },
          },
          {
            blockId: "sample-table-1",
            type: "table",
            table: { rowCount: 4, columnCount: 4 },
          },
          {
            blockId: "tbl-hidden-false-simple",
            type: "table",
            opaque: false,
            table: { rowCount: 2, columnCount: 2 },
          },
        ],
      },
    });
    if (!readRes.response.ok) throw new Error(readRes.stdout);
    const mergedBlock = (readRes.response.data.blocks as Array<{ table?: { cells: unknown[] } }>)[1]!;
    // 4×4 表内有 1×2（省1格）、2×2（省3格）、2×2（省3格），共 16 - 7 = 9 个可见物理单元格
    expect(mergedBlock.table?.cells).toHaveLength(9);

    // 验证 table-style 可对 hidden:true 合并表格的合并格左上角原地着色，且阻断非左上角点选
    const badStyle = await run([
      "update",
      nodeId,
      "--mode",
      "table-style",
      "--block-id",
      "sample-table-1",
      "--content",
      JSON.stringify({ rules: [{ cell: { row: 1, column: 2 }, background: "red" }] }),
      "--dry-run",
    ]);
    // 注意：文档内有两张同 uuid 的表，先测独立单表场景在下方，这里仅验证不混用
    expect(badStyle.exitCode).not.toBe(0);
    expect(server.wsConnections).toHaveLength(0);
  });

  it("table-style 在现代 hidden:true 合并表格上正常定位左上角并阻断非左上角点选", async () => {
    const mergedTable = structuredClone(
      tableMergeFixture.nativeMergeSequence.finalCompacted.table,
    ) as JsonMlElement;
    const { server, run, readJson } = await setupDoc([keepParagraph, mergedTable]);

    const blocked = await run([
      "update",
      nodeId,
      "--mode",
      "table-style",
      "--block-id",
      "sample-table-1",
      "--content",
      JSON.stringify({ rules: [{ cell: { row: 2, column: 2 }, background: "red" }] }),
      "--dry-run",
    ]);
    expect(blocked.exitCode).not.toBe(0);
    expect(blocked.response).toMatchObject({
      ok: false,
      errorCode: "INVALID_ARGUMENT",
      details: {
        conflictCell: { row: 2, column: 1, rowSpan: 2, colSpan: 2 },
      },
    });

    const styled = await run([
      "update",
      nodeId,
      "--mode",
      "table-style",
      "--block-id",
      "sample-table-1",
      "--content",
      JSON.stringify({ rules: [{ cell: { row: 2, column: 1 }, background: "yellow" }] }),
      "--revision",
      "10",
      "--yes",
    ]);
    expect(styled.exitCode, styled.stdout).toBe(0);
    expect(styled.response).toMatchObject({
      ok: true,
      data: { verified: true, verificationStatus: "verified" },
    });
    expect(submittedDeltas(server)).toHaveLength(1);

    const afterRaw = await readJson();
    if (!afterRaw.response.ok) throw new Error(afterRaw.stdout);
    const rawBlocks = (afterRaw.response.data.blocks as Array<{ raw: JsonMlElement }>).map((b) => b.raw);
    expect(validateAdocBlocksSchema(rawBlocks)).toEqual([]);
  });
});

function buildLeafCell(
  tcUuid: string,
  pUuid: string,
  text: string,
  tcAttrs: Record<string, unknown> = {},
  leafAttrs: Record<string, unknown> = {},
): JsonMlElement {
  return [
    "tc",
    { uuid: tcUuid, colSpan: 1, rowSpan: 1, ...tcAttrs },
    [
      "p",
      { uuid: pUuid },
      [
        "span",
        { "data-type": "text" },
        ["span", { "data-type": "leaf", ...leafAttrs }, text],
      ],
    ],
  ];
}

function buildSimple4x4Table(tableId = "tbl-merge-1"): JsonMlElement {
  return [
    "table",
    { uuid: tableId, colsWidth: [120, 120, 120, 120] },
    [
      "tr",
      { uuid: "tr-1" },
      buildLeafCell("tc-1-1", "p-1-1", "分组表头", {}, { bold: true }),
      buildLeafCell("tc-1-2", "p-1-2", ""),
      buildLeafCell("tc-1-3", "p-1-3", "指标", {}, { bold: true }),
      buildLeafCell("tc-1-4", "p-1-4", "备注", {}, { bold: true }),
    ],
    [
      "tr",
      { uuid: "tr-2" },
      buildLeafCell("tc-2-1", "p-2-1", "目录甲"),
      buildLeafCell("tc-2-2", "p-2-2", "子项一"),
      buildLeafCell("tc-2-3", "p-2-3", "矩形核心"),
      buildLeafCell("tc-2-4", "p-2-4", ""),
    ],
    [
      "tr",
      { uuid: "tr-3" },
      buildLeafCell("tc-3-1", "p-3-1", ""),
      buildLeafCell("tc-3-2", "p-3-2", "子项二"),
      buildLeafCell("tc-3-3", "p-3-3", ""),
      buildLeafCell("tc-3-4", "p-3-4", ""),
    ],
    [
      "tr",
      { uuid: "tr-4" },
      buildLeafCell("tc-4-1", "p-4-1", "目录乙"),
      buildLeafCell("tc-4-2", "p-4-2", "子项三"),
      buildLeafCell("tc-4-3", "p-4-3", "数值三"),
      buildLeafCell("tc-4-4", "p-4-4", "尾格"),
    ],
  ];
}

describe("doc update --mode table-merge 原地合并核心闭环 (#58)", () => {
  it("支持简单表格横向、纵向与矩形合并（被合入格全空直接合并），自动升格复杂表格并完整保真未触及格与非主部件", async () => {
    const pluginPart = {
      id: "part-whiteboard-untouched",
      type: "application/x-alidocs-plugin-whiteboard",
      version: 1,
      data: { elements: [{ id: "wb-1", text: "保持不动" }] },
    };
    const { server, run, readJson } = await setupDoc(
      [keepParagraph, buildSimple4x4Table()],
      {
        packageOptions: {
          extraParts: { [pluginPart.id]: pluginPart },
        },
      },
    );

    // 确认初始为普通简单表格（opaque: false）
    const beforeRead = await readJson(["--omit-raw"]);
    expect(beforeRead.response).toMatchObject({
      ok: true,
      data: {
        blocks: [
          { blockId: "p-untouched", opaque: false },
          { blockId: "tbl-merge-1", opaque: false, table: { rowCount: 4, columnCount: 4 } },
        ],
      },
    });

    const mergeSpec = JSON.stringify({
      rules: [
        {
          action: "merge",
          range: { startRow: 1, endRow: 1, startColumn: 1, endColumn: 2 },
        },
        {
          action: "merge",
          range: { startRow: 2, endRow: 3, startColumn: 1, endColumn: 1 },
        },
        {
          action: "merge",
          range: { startRow: 2, endRow: 3, startColumn: 3, endColumn: 4 },
        },
      ],
    });

    // 1. --dry-run 预检（零 WS 建连）
    const preview = await run([
      "update",
      nodeId,
      "--mode",
      "table-merge",
      "--block-id",
      "tbl-merge-1",
      "--content",
      mergeSpec,
      "--dry-run",
    ]);
    expect(preview.exitCode, preview.stdout).toBe(0);
    expect(preview.response, preview.stdout).toMatchObject({
      ok: true,
      transport: "http",
      data: {
        mode: "table-merge",
        dryRun: true,
        applied: false,
        noOp: false,
        baseRevision: 10,
        riskSummary: { affectsOpaqueBlocks: false, level: "low" },
        tableMergeChange: {
          blockId: "tbl-merge-1",
          rowCount: 4,
          columnCount: 4,
          ruleCount: 3,
          appliedRuleCount: 3,
          noOpRuleCount: 0,
          droppedCellCount: 0,
          droppedCells: [],
          warnings: [],
          noOp: false,
          expectedContentFingerprint: expect.stringMatching(/^[a-f0-9]{64}$/),
        },
      },
    });
    expect(server.wsConnections).toHaveLength(0);

    // 2. 单次原子提交（1 次 WS 建连，revision 10 -> 11）
    const written = await run([
      "update",
      nodeId,
      "--mode",
      "table-merge",
      "--block-id",
      "tbl-merge-1",
      "--content",
      mergeSpec,
      "--revision",
      "10",
      "--yes",
    ]);
    expect(written.exitCode, written.stdout).toBe(0);
    expect(written.response, written.stdout).toMatchObject({
      ok: true,
      transport: "ws",
      data: {
        mode: "table-merge",
        applied: true,
        baseRevision: 10,
        newRevision: 11,
        ackVersion: 11,
        verified: true,
        verificationStatus: "verified",
        verification: {
          snapshotCompacted: true,
          readBackBaseVersion: 11,
          readBackAppliedDeltaCount: 0,
        },
      },
    });
    expect(submittedDeltas(server)).toHaveLength(1);

    // 3. 回读验证：升格为保留块，精确跨度，未触及单元格与非主部件完全保真，通过 Schema 校验
    const afterOmitRaw = await readJson(["--omit-raw"]);
    expect(afterOmitRaw.response, afterOmitRaw.stdout).toMatchObject({
      ok: true,
      data: {
        revision: 11,
        blocks: [
          { blockId: "p-untouched", opaque: false, text: "保留正文段落" },
          {
            blockId: "tbl-merge-1",
            type: "table",
            opaque: true,
            opaqueSubtype: "complex_table",
            opaqueSummary: expect.stringContaining("含合并单元格"),
            table: {
              rowCount: 4,
              columnCount: 4,
              cells: expect.arrayContaining([
                expect.objectContaining({ row: 1, column: 1, rowSpan: 1, colSpan: 2, textPreview: "分组表头" }),
                expect.objectContaining({ row: 2, column: 1, rowSpan: 2, colSpan: 1, textPreview: "目录甲" }),
                expect.objectContaining({ row: 2, column: 3, rowSpan: 2, colSpan: 2, textPreview: "矩形核心" }),
                expect.objectContaining({ row: 4, column: 4, rowSpan: 1, colSpan: 1, textPreview: "尾格" }),
              ]),
            },
          },
        ],
      },
    });

    const afterRaw = await readJson();
    if (!afterRaw.response.ok) throw new Error(afterRaw.stdout);
    const rawBlocks = (afterRaw.response.data.blocks as Array<{ raw: JsonMlElement }>).map((b) => b.raw);
    expect(validateAdocBlocksSchema(rawBlocks)).toEqual([]);
    // 验证表格 uuid、colsWidth、未触及格 uuid 均保持原样
    const rawTable = rawBlocks[1]!;
    expect((rawTable[1] as Record<string, unknown>).uuid).toBe("tbl-merge-1");
    expect((rawTable[1] as Record<string, unknown>).colsWidth).toEqual([120, 120, 120, 120]);
  });

  it("支持单次原子批量合并多组一级目录（顶层数组简写）与完整包含既有合并格的一步吸收（现代 hidden 与历史 vMerge 模型）", async () => {
    // 1. 7行×3列带表头底色的复杂目录表：一次批量纵向合并 3 组「一级目录」（keep-top-left 去重重复一级目录），无需 --force
    const catalogTable: JsonMlElement = [
      "table",
      { uuid: "tbl-catalog", colsWidth: [140, 180, 140] },
      [
        "tr",
        { uuid: "tr-c1" },
        buildLeafCell("tc-c1-1", "p-c1-1", "一级目录", { fill: "#E8F2FE" }, { bold: true }),
        buildLeafCell("tc-c1-2", "p-c1-2", "二级能力", { fill: "#E8F2FE" }, { bold: true }),
        buildLeafCell("tc-c1-3", "p-c1-3", "状态", { fill: "#E8F2FE" }, { bold: true }),
      ],
      [
        "tr",
        { uuid: "tr-c2" },
        buildLeafCell("tc-c2-1", "p-c2-1", "身份认证"),
        buildLeafCell("tc-c2-2", "p-c2-2", "扫码登录"),
        buildLeafCell("tc-c2-3", "p-c2-3", "已完成"),
      ],
      [
        "tr",
        { uuid: "tr-c3" },
        buildLeafCell("tc-c3-1", "p-c3-1", "身份认证"),
        buildLeafCell("tc-c3-2", "p-c3-2", "会话探活"),
        buildLeafCell("tc-c3-3", "p-c3-3", "已完成"),
      ],
      [
        "tr",
        { uuid: "tr-c4" },
        buildLeafCell("tc-c4-1", "p-c4-1", "正文编辑"),
        buildLeafCell("tc-c4-2", "p-c4-2", "段内替换"),
        buildLeafCell("tc-c4-3", "p-c4-3", "已完成"),
      ],
      [
        "tr",
        { uuid: "tr-c5" },
        buildLeafCell("tc-c5-1", "p-c5-1", "正文编辑"),
        buildLeafCell("tc-c5-2", "p-c5-2", "表格着色"),
        buildLeafCell("tc-c5-3", "p-c5-3", "已完成"),
      ],
      [
        "tr",
        { uuid: "tr-c6" },
        buildLeafCell("tc-c6-1", "p-c6-1", "表格结构"),
        buildLeafCell("tc-c6-2", "p-c6-2", "原地合并"),
        buildLeafCell("tc-c6-3", "p-c6-3", "进行中"),
      ],
      [
        "tr",
        { uuid: "tr-c7" },
        buildLeafCell("tc-c7-1", "p-c7-1", "表格结构"),
        buildLeafCell("tc-c7-2", "p-c7-2", "原地拆分"),
        buildLeafCell("tc-c7-3", "p-c7-3", "规划中"),
      ],
    ];

    const { server, run, readJson } = await setupDoc([keepParagraph, catalogTable]);
    // 使用顶层数组简写
    const batchArraySpec = JSON.stringify([
      {
        action: "merge",
        range: { startRow: 2, endRow: 3, startColumn: 1, endColumn: 1 },
        contentPolicy: "keep-top-left",
      },
      {
        action: "merge",
        range: { startRow: 4, endRow: 5, startColumn: 1, endColumn: 1 },
        contentPolicy: "keep-top-left",
      },
      {
        action: "merge",
        range: { startRow: 6, endRow: 7, startColumn: 1, endColumn: 1 },
        contentPolicy: "keep-top-left",
      },
    ]);

    const batchRes = await run([
      "update",
      nodeId,
      "--mode",
      "table-merge",
      "--block-id",
      "tbl-catalog",
      "--content",
      batchArraySpec,
      "--revision",
      "10",
      "--yes",
    ]);
    expect(batchRes.exitCode, batchRes.stdout).toBe(0);
    expect(batchRes.response, batchRes.stdout).toMatchObject({
      ok: true,
      data: {
        baseRevision: 10,
        newRevision: 11,
        verified: true,
        verificationStatus: "verified",
        riskSummary: { affectsOpaqueBlocks: false },
        tableMergeChange: {
          ruleCount: 3,
          appliedRuleCount: 3,
          droppedCellCount: 3,
        },
      },
    });
    expect(submittedDeltas(server)).toHaveLength(1);

    // 2. 再次提交完全相同的规则 -> 命中既有同跨度合并格，整批短路 noOp: true（零 WS 建连、不递增版本）
    server.clearWsConnections();
    const noOpRes = await run([
      "update",
      nodeId,
      "--mode",
      "table-merge",
      "--block-id",
      "tbl-catalog",
      "--content",
      batchArraySpec,
      "--revision",
      "11",
      "--yes",
    ]);
    expect(noOpRes.exitCode, noOpRes.stdout).toBe(0);
    expect(noOpRes.response, noOpRes.stdout).toMatchObject({
      ok: true,
      transport: "http",
      data: {
        applied: false,
        noOp: true,
        baseRevision: 11,
        newRevision: 11,
        verified: true,
        verificationStatus: "verified",
        operationCount: 0,
        tableMergeChange: {
          ruleCount: 3,
          appliedRuleCount: 0,
          noOpRuleCount: 3,
          noOp: true,
        },
      },
    });
    expect(server.wsConnections).toHaveLength(0);

    // 3. 在现代 hidden:true 表中一步吸收既有合并格（把 (2,1)-(3,1) 吸收扩大为 (2,1)-(3,2)）
    const absorbRes = await run([
      "update",
      nodeId,
      "--mode",
      "table-merge",
      "--block-id",
      "tbl-catalog",
      "--content",
      JSON.stringify({
        rules: [
          {
            action: "merge",
            range: { startRow: 2, endRow: 3, startColumn: 1, endColumn: 2 },
            contentPolicy: "concat",
          },
        ],
      }),
      "--revision",
      "11",
      "--yes",
    ]);
    expect(absorbRes.exitCode, absorbRes.stdout).toBe(0);
    expect(absorbRes.response, absorbRes.stdout).toMatchObject({
      ok: true,
      data: {
        newRevision: 12,
        verified: true,
        tableMergeChange: {
          rules: [
            expect.objectContaining({
              absorbedMergedCellCount: 1,
              beforeOriginSpan: { rowSpan: 2, colSpan: 1 },
              afterOriginSpan: { rowSpan: 2, colSpan: 2 },
            }),
          ],
        },
      },
    });

    const readAfterAbsorb = await readJson();
    if (!readAfterAbsorb.response.ok) throw new Error(readAfterAbsorb.stdout);
    const rawBlocks = (
      readAfterAbsorb.response.data.blocks as Array<{ raw: JsonMlElement }>
    ).map((b) => b.raw);
    expect(validateAdocBlocksSchema(rawBlocks)).toEqual([]);

    const readOmitRaw = await readJson(["--omit-raw"]);
    expect(readOmitRaw.response).toMatchObject({
      ok: true,
      data: {
        blocks: [
          { blockId: "p-untouched" },
          {
            blockId: "tbl-catalog",
            table: {
              rowCount: 7,
              columnCount: 3,
              cells: expect.arrayContaining([
                expect.objectContaining({
                  row: 2,
                  column: 1,
                  rowSpan: 2,
                  colSpan: 2,
                  textPreview: "身份认证 扫码登录 会话探活",
                }),
              ]),
            },
          },
        ],
      },
    });
  });

  it("兼容历史 vMerge:\"continue\" + 尾部零宽空单元格表格的原地合并与吸收合并（绝不混用 hidden:true）", async () => {
    const legacyTable = structuredClone(
      tableStyleFixture.complexTableAtomicStyling.before,
    ) as JsonMlElement;
    const legacyTableId = String((legacyTable[1] as Record<string, unknown>).uuid);
    const { run, readJson } = await setupDoc([keepParagraph, legacyTable]);

    const beforeMeta = await readJson(["--omit-raw"]);
    expect(beforeMeta.exitCode).toBe(0);
    if (!beforeMeta.response.ok) throw new Error(beforeMeta.stdout);
    const beforeTable = (
      beforeMeta.response.data.blocks as Array<{
        table?: {
          rowCount: number;
          columnCount: number;
          cells: Array<{ row: number; column: number; rowSpan: number; colSpan: number }>;
        };
      }>
    )[1]!.table!;
    // 该历史表为 3×3，含 (1,1) 2×2 合并格与尾部零宽空占位 tc；把 (1,1)-(2,3) 一步吸收为 2×3 合并格，并横向合并 (3,1)-(3,2)
    expect(beforeTable.rowCount).toBe(3);
    expect(beforeTable.columnCount).toBe(3);

    const absorbed = await run([
      "update",
      nodeId,
      "--mode",
      "table-merge",
      "--block-id",
      legacyTableId,
      "--content",
      JSON.stringify({
        rules: [
          {
            action: "merge",
            range: { startRow: 1, endRow: 2, startColumn: 1, endColumn: 3 },
            contentPolicy: "concat",
          },
          {
            action: "merge",
            range: { startRow: 3, endRow: 3, startColumn: 1, endColumn: 2 },
            contentPolicy: "concat",
          },
        ],
      }),
      "--revision",
      "10",
      "--yes",
    ]);
    expect(absorbed.exitCode, absorbed.stdout).toBe(0);
    expect(absorbed.response, absorbed.stdout).toMatchObject({
      ok: true,
      data: {
        newRevision: 11,
        verified: true,
        verificationStatus: "verified",
      },
    });

    const afterRaw = await readJson();
    if (!afterRaw.response.ok) throw new Error(afterRaw.stdout);
    const rawBlocks = (afterRaw.response.data.blocks as Array<{ raw: JsonMlElement }>).map(
      (b) => b.raw,
    );
    expect(validateAdocBlocksSchema(rawBlocks)).toEqual([]);
    // 确认结果表绝不包含 hidden: true
    expect(JSON.stringify(rawBlocks[1])).not.toContain('"hidden":true');

    const afterOmitRaw = await readJson(["--omit-raw"]);
    expect(afterOmitRaw.response).toMatchObject({
      ok: true,
      data: {
        blocks: [
          { blockId: "p-untouched" },
          {
            blockId: legacyTableId,
            table: {
              rowCount: 3,
              columnCount: 3,
              cells: expect.arrayContaining([
                expect.objectContaining({ row: 1, column: 1, rowSpan: 2, colSpan: 3 }),
                expect.objectContaining({ row: 3, column: 1, rowSpan: 1, colSpan: 2 }),
                expect.objectContaining({ row: 3, column: 3, rowSpan: 1, colSpan: 1 }),
              ]),
            },
          },
        ],
      },
    });
  });

  it("非空内容策略：默认 fail 阻断并回报坐标与预览；concat 无损拼入多段落/列表/链接/公式/批注/脚注并剔除左上角空占位段", async () => {
    const formulaPartId = "formula-part-1";
    const formulaPart = {
      id: formulaPartId,
      type: "application/x-alidocs-plugin-formula",
      version: 1,
      data: { formula: "E = mc^2" },
    };

    const richTable: JsonMlElement = [
      "table",
      { uuid: "tbl-rich-concat", colsWidth: [160, 180, 160] },
      [
        "tr",
        { uuid: "tr-r1" },
        // (1,1) 左上角为空占位段，验证 concat 时自动剔除空占位段避免首行空行
        buildLeafCell("tc-r1-1", "p-r1-1", "", { fill: "#E8F2FE", align: "center", vAlign: "middle" }),
        // (1,2) 含多段落 + 列表 + 链接 + 彩色粗体，且自定义底色不同（触发 warnings）
        [
          "tc",
          { uuid: "tc-r1-2", colSpan: 1, rowSpan: 1, fill: "#FFF3CE" },
          [
            "p",
            { uuid: "p-r1-2a" },
            ["span", { "data-type": "text" }, ["span", { "data-type": "leaf", bold: true, color: "#1564DC" }, "富文本段落 "]],
            [
              "a",
              { uuid: "a-r1-2", href: "https://example.com/spec" },
              ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, "链接文档"]],
            ],
            ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, ""]],
          ],
          [
            "p",
            { uuid: "p-r1-2b", list: { listId: "lst-1", level: 0, listType: "bullet" } },
            ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, "列表项甲"]],
          ],
        ],
        // (1,3) 含公式 + 批注锚点 + 脚注锚点
        [
          "tc",
          { uuid: "tc-r1-3", colSpan: 1, rowSpan: 1, fill: "#FEF3F3" },
          [
            "p",
            { uuid: "p-r1-3", commentIds: ["cmt-1"], refs: ["fn-1"] },
            ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, "公式："]],
            [
              "tag",
              {
                uuid: "tag-formula-1",
                tagType: "hetu",
                metadata: {
                  id: formulaPartId,
                  type: "application/x-alidocs-plugin-formula",
                },
              },
              ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, ""]],
            ],
            ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, ""]],
          ],
        ],
      ],
      [
        "tr",
        { uuid: "tr-r2" },
        buildLeafCell("tc-r2-1", "p-r2-1", "保留格一"),
        buildLeafCell("tc-r2-2", "p-r2-2", "保留格二"),
        buildLeafCell("tc-r2-3", "p-r2-3", "保留格三"),
      ],
    ];

    const { server, run, readJson } = await setupDoc([keepParagraph, richTable], {
      packageOptions: { extraParts: { [formulaPartId]: formulaPart } },
    });

    // 1. 默认 fail 阻断（零 WS 建连），列出非空单元格坐标与文本预览
    const failBlocked = await run([
      "update",
      nodeId,
      "--mode",
      "table-merge",
      "--block-id",
      "tbl-rich-concat",
      "--content",
      JSON.stringify({
        rules: [
          { action: "merge", range: { startRow: 1, endRow: 1, startColumn: 1, endColumn: 3 } },
        ],
      }),
      "--dry-run",
    ]);
    expect(failBlocked.exitCode).not.toBe(0);
    expect(failBlocked.response, failBlocked.stdout).toMatchObject({
      ok: false,
      errorCode: "INVALID_ARGUMENT",
      details: {
        field: "rules[0].contentPolicy",
        nonEmptyCells: [
          expect.objectContaining({
            row: 1,
            column: 2,
            textPreview: expect.stringContaining("富文本段落"),
          }),
          expect.objectContaining({
            row: 1,
            column: 3,
            textPreview: expect.stringContaining("E = mc^2"),
            hasOpaqueContent: true,
          }),
        ],
      },
    });
    expect(server.wsConnections).toHaveLength(0);

    // 2. 显式 concat 预检：affectsOpaqueBlocks: false（无需 --force），输出异色底色 warnings
    const concatSpec = JSON.stringify({
      rules: [
        {
          action: "merge",
          range: { startRow: 1, endRow: 1, startColumn: 1, endColumn: 3 },
          contentPolicy: "concat",
        },
      ],
    });
    const preview = await run([
      "update",
      nodeId,
      "--mode",
      "table-merge",
      "--block-id",
      "tbl-rich-concat",
      "--content",
      concatSpec,
      "--dry-run",
    ]);
    expect(preview.exitCode, preview.stdout).toBe(0);
    expect(preview.response, preview.stdout).toMatchObject({
      ok: true,
      data: {
        riskSummary: { affectsOpaqueBlocks: false, level: "low" },
        tableMergeChange: {
          warnings: [expect.stringMatching(/#FFF3CE.*#FEF3F3/)],
        },
      },
    });

    // 3. 提交 concat（复杂表格无需 --force），校验 t:4 移动与 t:6 剔除左上角空占位段
    const written = await run([
      "update",
      nodeId,
      "--mode",
      "table-merge",
      "--block-id",
      "tbl-rich-concat",
      "--content",
      concatSpec,
      "--revision",
      "10",
      "--yes",
    ]);
    expect(written.exitCode, written.stdout).toBe(0);
    expect(written.response, written.stdout).toMatchObject({
      ok: true,
      data: { newRevision: 11, verified: true, verificationStatus: "verified" },
    });

    const afterRaw = await readJson();
    if (!afterRaw.response.ok) throw new Error(afterRaw.stdout);
    const rawBlocks = (afterRaw.response.data.blocks as Array<{ raw: JsonMlElement }>).map(
      (b) => b.raw,
    );
    expect(validateAdocBlocksSchema(rawBlocks)).toEqual([]);

    const mergedOriginTc = (rawBlocks[1]![2] as JsonMlElement)[2] as JsonMlElement;
    const originAttrs = mergedOriginTc[1] as Record<string, unknown>;
    // 继承左上角底色与对齐属性
    expect(originAttrs.fill).toBe("#E8F2FE");
    expect(originAttrs.align).toBe("center");
    expect(originAttrs.vAlign).toBe("middle");
    expect(originAttrs.colSpan).toBe(3);
    expect(originAttrs.rowSpan).toBe(1);

    // 原左上角空占位段 p-r1-1 已被剔除，3 个非空内部块按行优先顺序无损保留
    const originChildren = mergedOriginTc.slice(2) as JsonMlElement[];
    expect(originChildren.map((child) => (child[1] as Record<string, unknown>).uuid)).toEqual([
      "p-r1-2a",
      "p-r1-2b",
      "p-r1-3",
    ]);
    // 确认列表、链接、公式、批注与脚注锚点完整保留
    expect((originChildren[1]![1] as Record<string, unknown>).list).toEqual({
      listId: "lst-1",
      level: 0,
      listType: "bullet",
    });
    expect((originChildren[2]![1] as Record<string, unknown>).commentIds).toEqual(["cmt-1"]);
    expect((originChildren[2]![1] as Record<string, unknown>).refs).toEqual(["fn-1"]);
    expect(JSON.stringify(originChildren[0])).toContain("https://example.com/spec");
    expect(JSON.stringify(originChildren[2])).toContain(formulaPartId);
  });

  it("keep-top-left 丢弃含图片/公式/批注/脚注等保留元素时标记 affectsOpaqueBlocks:true 强制 --force --yes 且仍严守 --revision", async () => {
    const formulaPartId = "formula-part-drop";
    const opaqueDropTable: JsonMlElement = [
      "table",
      { uuid: "tbl-opaque-drop", colsWidth: [140, 140, 140, 140] },
      [
        "tr",
        { uuid: "tr-od1" },
        buildLeafCell("tc-od1-1", "p-od1-1", "主格", { fill: "#ECF9F0" }),
        // (1,2) 含内联图片
        [
          "tc",
          { uuid: "tc-od1-2", colSpan: 1, rowSpan: 1 },
          [
            "p",
            { uuid: "p-od1-2" },
            ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, "图："]],
            [
              "img",
              {
                uuid: "img-cell-1",
                name: "diagram.png",
                size: 1024,
                width: 100,
                height: 80,
                src: "https://example.com/diagram.png",
                extraData: {
                  resourceId: "res-1",
                  metaData: {
                    size: 1024,
                    originWidth: 100,
                    originHeight: 80,
                    format: "png",
                    ratio: 1.25,
                  },
                },
              },
              ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, ""]],
            ],
            ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, ""]],
          ],
        ],
        // (1,3) 含批注锚点
        [
          "tc",
          { uuid: "tc-od1-3", colSpan: 1, rowSpan: 1 },
          [
            "p",
            { uuid: "p-od1-3", commentIds: ["cmt-drop-1"] },
            ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, "带批注文本"]],
          ],
        ],
        // (1,4) 含可解析公式与脚注引用
        [
          "tc",
          { uuid: "tc-od1-4", colSpan: 1, rowSpan: 1 },
          [
            "p",
            { uuid: "p-od1-4", refs: ["fn-drop-1"] },
            ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, ""]],
            [
              "tag",
              {
                uuid: "tag-drop-1",
                tagType: "hetu",
                metadata: {
                  id: formulaPartId,
                  type: "application/x-alidocs-plugin-formula",
                },
              },
              ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, ""]],
            ],
            ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, ""]],
          ],
        ],
      ],
    ];

    const { server, run, readJson } = await setupDoc([keepParagraph, opaqueDropTable], {
      packageOptions: {
        extraParts: {
          [formulaPartId]: {
            id: formulaPartId,
            type: "application/x-alidocs-plugin-formula",
            version: 1,
            data: { formula: "a^2 + b^2 = c^2" },
          },
        },
      },
    });

    const dropSpec = JSON.stringify({
      rules: [
        {
          action: "merge",
          range: { startRow: 1, endRow: 1, startColumn: 1, endColumn: 4 },
          contentPolicy: "keep-top-left",
        },
      ],
    });

    // 1. --dry-run 明确标记高风险 affectsOpaqueBlocks: true，并列出全部被丢弃格预览
    const preview = await run([
      "update",
      nodeId,
      "--mode",
      "table-merge",
      "--block-id",
      "tbl-opaque-drop",
      "--content",
      dropSpec,
      "--dry-run",
    ]);
    expect(preview.exitCode, preview.stdout).toBe(0);
    expect(preview.response, preview.stdout).toMatchObject({
      ok: true,
      data: {
        riskSummary: {
          level: "high",
          affectsOpaqueBlocks: true,
          affectedOpaqueBlocks: [
            expect.objectContaining({ blockId: "tbl-opaque-drop", type: "img" }),
            expect.objectContaining({ blockId: "tbl-opaque-drop", type: "comment" }),
            expect.objectContaining({ blockId: "tbl-opaque-drop", type: "footnote" }),
          ],
        },
        tableMergeChange: {
          droppedCellCount: 3,
          droppedCells: [
            expect.objectContaining({ row: 1, column: 2, hasOpaqueContent: true }),
            expect.objectContaining({
              row: 1,
              column: 3,
              textPreview: "带批注文本",
              hasOpaqueContent: true,
            }),
            expect.objectContaining({
              row: 1,
              column: 4,
              textPreview: "a^2 + b^2 = c^2",
              hasOpaqueContent: true,
            }),
          ],
        },
      },
    });
    expect(server.wsConnections).toHaveLength(0);

    // 2. 不传 --force 时被 OPAQUE_BLOCK_PROTECTED 阻断（零 WS 建连）
    const blockedNoForce = await run([
      "update",
      nodeId,
      "--mode",
      "table-merge",
      "--block-id",
      "tbl-opaque-drop",
      "--content",
      dropSpec,
      "--revision",
      "10",
      "--yes",
    ]);
    expect(blockedNoForce.exitCode).not.toBe(0);
    expect(blockedNoForce.response, blockedNoForce.stdout).toMatchObject({
      ok: false,
      errorCode: "OPAQUE_BLOCK_PROTECTED",
    });
    expect(server.wsConnections).toHaveLength(0);

    // 3. 即使传 --force，过期的 --revision 仍被严格乐观锁 REVISION_CONFLICT 阻断
    const blockedBadRevision = await run([
      "update",
      nodeId,
      "--mode",
      "table-merge",
      "--block-id",
      "tbl-opaque-drop",
      "--content",
      dropSpec,
      "--revision",
      "9",
      "--force",
      "--yes",
    ]);
    expect(blockedBadRevision.exitCode).not.toBe(0);
    expect(blockedBadRevision.response, blockedBadRevision.stdout).toMatchObject({
      ok: false,
      errorCode: "REVISION_CONFLICT",
    });
    expect(server.wsConnections).toHaveLength(0);

    // 4. 传入正确 --revision + --force --yes 成功落盘且仅留左上角内容
    const forced = await run([
      "update",
      nodeId,
      "--mode",
      "table-merge",
      "--block-id",
      "tbl-opaque-drop",
      "--content",
      dropSpec,
      "--revision",
      "10",
      "--force",
      "--yes",
    ]);
    expect(forced.exitCode, forced.stdout).toBe(0);
    expect(forced.response, forced.stdout).toMatchObject({
      ok: true,
      data: {
        newRevision: 11,
        verified: true,
        verificationStatus: "verified",
        forced: true,
      },
    });

    const afterRaw = await readJson();
    if (!afterRaw.response.ok) throw new Error(afterRaw.stdout);
    const rawBlocks = (afterRaw.response.data.blocks as Array<{ raw: JsonMlElement }>).map(
      (b) => b.raw,
    );
    expect(validateAdocBlocksSchema(rawBlocks)).toEqual([]);

    const afterOmitRaw = await readJson(["--omit-raw"]);
    expect(afterOmitRaw.response).toMatchObject({
      ok: true,
      data: {
        blocks: [
          { blockId: "p-untouched" },
          {
            blockId: "tbl-opaque-drop",
            table: {
              cells: [
                expect.objectContaining({
                  row: 1,
                  column: 1,
                  rowSpan: 1,
                  colSpan: 4,
                  textPreview: "主格",
                  background: "#ECF9F0",
                }),
              ],
            },
          },
        ],
      },
    });
  });

  it("写前几何与参数阻断（零 WS 建连）：部分横穿、1×1、越界、空规则、未知字段、split 占位、缺 --block-id、非法 --match、非表格、分栏 sr:true、版本冲突、缺 --revision、缺 --yes 与 --content-file/stdin/help", async () => {
    const columnsTable: JsonMlElement = [
      "table",
      { uuid: "tbl-columns", sr: true, colsWidth: [240, 240] },
      [
        "tr",
        { uuid: "tr-col-1" },
        buildLeafCell("tc-col-1", "p-col-1", "左栏"),
        buildLeafCell("tc-col-2", "p-col-2", "右栏"),
      ],
    ];
    const mergedTable = structuredClone(
      tableMergeFixture.nativeMergeSequence.finalCompacted.table,
    ) as JsonMlElement;

    const { server, run } = await setupDoc([
      keepParagraph,
      buildSimple4x4Table("tbl-guard"),
      columnsTable,
      mergedTable,
    ]);

    const validSpec = JSON.stringify({
      rules: [{ action: "merge", range: { startRow: 1, endRow: 1, startColumn: 1, endColumn: 2 } }],
    });

    const expectBlocked = async (
      args: string[],
      expectedErrorCode: string,
      deps: Partial<CliDependencies> = {},
    ) => {
      const res = await run(args, deps);
      expect(res.exitCode, `${args.join(" ")} -> ${res.stdout}`).not.toBe(0);
      expect(res.response, res.stdout).toMatchObject({
        ok: false,
        errorCode: expectedErrorCode,
      });
      return res;
    };

    // 1. 部分横穿既有合并格（sample-table-1 中 (2,1) 为 2×2 合并格，选区 (2,2)-(3,2) 部分横穿）
    const partialOverlap = await expectBlocked(
      [
        "update",
        nodeId,
        "--mode",
        "table-merge",
        "--block-id",
        "sample-table-1",
        "--content",
        JSON.stringify({
          rules: [{ action: "merge", range: { startRow: 2, endRow: 3, startColumn: 2, endColumn: 2 } }],
        }),
        "--dry-run",
      ],
      "INVALID_ARGUMENT",
    );
    expect(partialOverlap.response).toMatchObject({
      details: {
        conflictCells: [{ row: 2, column: 1, rowSpan: 2, colSpan: 2 }],
      },
    });

    // 2. 1×1 合并报错
    await expectBlocked(
      [
        "update",
        nodeId,
        "--mode",
        "table-merge",
        "--block-id",
        "tbl-guard",
        "--content",
        JSON.stringify({
          rules: [{ action: "merge", range: { startRow: 1, endRow: 1, startColumn: 1, endColumn: 1 } }],
        }),
        "--dry-run",
      ],
      "INVALID_ARGUMENT",
    );

    // 3. 越界坐标（行/列越界）
    await expectBlocked(
      [
        "update",
        nodeId,
        "--mode",
        "table-merge",
        "--block-id",
        "tbl-guard",
        "--content",
        JSON.stringify({
          rules: [{ action: "merge", range: { startRow: 1, endRow: 5, startColumn: 1, endColumn: 2 } }],
        }),
        "--dry-run",
      ],
      "INVALID_ARGUMENT",
    );
    await expectBlocked(
      [
        "update",
        nodeId,
        "--mode",
        "table-merge",
        "--block-id",
        "tbl-guard",
        "--content",
        JSON.stringify({
          rules: [{ action: "merge", range: { startRow: 1, endRow: 2, startColumn: 1, endColumn: 5 } }],
        }),
        "--dry-run",
      ],
      "INVALID_ARGUMENT",
    );

    // 4. 空规则 / 未知字段 / 非法 contentPolicy / split（#58 阶段明确拒绝）
    for (const badJson of [
      JSON.stringify({ rules: [] }),
      JSON.stringify({ rules: [], extraTop: true }),
      JSON.stringify({
        rules: [
          {
            action: "merge",
            range: { startRow: 1, endRow: 1, startColumn: 1, endColumn: 2 },
            unknownKey: 1,
          },
        ],
      }),
      JSON.stringify({
        rules: [
          {
            action: "merge",
            range: { startRow: 1, endRow: 1, startColumn: 1, endColumn: 2, extra: 1 },
          },
        ],
      }),
      JSON.stringify({
        rules: [
          {
            action: "merge",
            range: { startRow: 1, endRow: 1, startColumn: 1, endColumn: 2 },
            contentPolicy: "overwrite",
          },
        ],
      }),
      JSON.stringify({
        rules: [{ action: "split", cell: { row: 1, column: 1 } }],
      }),
    ]) {
      await expectBlocked(
        [
          "update",
          nodeId,
          "--mode",
          "table-merge",
          "--block-id",
          "tbl-guard",
          "--content",
          badJson,
          "--dry-run",
        ],
        "INVALID_ARGUMENT",
      );
    }

    // 5. 缺省 --block-id / 非法 --match / 非表格块 / 分栏布局 sr:true
    await expectBlocked(
      ["update", nodeId, "--mode", "table-merge", "--content", validSpec, "--dry-run"],
      "INVALID_ARGUMENT",
    );
    await expectBlocked(
      [
        "update",
        nodeId,
        "--mode",
        "table-merge",
        "--block-id",
        "tbl-guard",
        "--match",
        "分组",
        "--content",
        validSpec,
        "--dry-run",
      ],
      "INVALID_ARGUMENT",
    );
    await expectBlocked(
      [
        "update",
        nodeId,
        "--mode",
        "table-merge",
        "--block-id",
        "p-untouched",
        "--content",
        validSpec,
        "--dry-run",
      ],
      "INVALID_ARGUMENT",
    );
    await expectBlocked(
      [
        "update",
        nodeId,
        "--mode",
        "table-merge",
        "--block-id",
        "tbl-columns",
        "--content",
        validSpec,
        "--dry-run",
      ],
      "INVALID_ARGUMENT",
    );

    // 6. 修订版本冲突、--yes 缺少 --revision、缺少 --yes（CONFIRMATION_REQUIRED 携带 tableMergeChange）
    await expectBlocked(
      [
        "update",
        nodeId,
        "--mode",
        "table-merge",
        "--block-id",
        "tbl-guard",
        "--content",
        validSpec,
        "--revision",
        "99",
        "--yes",
      ],
      "REVISION_CONFLICT",
    );
    await expectBlocked(
      [
        "update",
        nodeId,
        "--mode",
        "table-merge",
        "--block-id",
        "tbl-guard",
        "--content",
        validSpec,
        "--yes",
      ],
      "INVALID_ARGUMENT",
    );
    const confirmRequired = await expectBlocked(
      [
        "update",
        nodeId,
        "--mode",
        "table-merge",
        "--block-id",
        "tbl-guard",
        "--content",
        validSpec,
        "--revision",
        "10",
      ],
      "CONFIRMATION_REQUIRED",
    );
    expect(confirmRequired.response).toMatchObject({
      details: {
        tableMergeChange: {
          blockId: "tbl-guard",
          appliedRuleCount: 1,
        },
      },
    });

    // 7. 验证 --content-file、stdin 以及 doc update --help
    const tmpRuleFile = path.join(os.tmpdir(), `dtdoc-merge-rules-${Date.now()}.json`);
    fs.writeFileSync(tmpRuleFile, validSpec, "utf8");
    try {
      const fromFile = await run([
        "update",
        nodeId,
        "--mode",
        "table-merge",
        "--block-id",
        "tbl-guard",
        "--content-file",
        tmpRuleFile,
        "--dry-run",
      ]);
      expect(fromFile.exitCode, fromFile.stdout).toBe(0);
    } finally {
      fs.rmSync(tmpRuleFile, { force: true });
    }

    const fromStdin = await run(
      ["update", nodeId, "--mode", "table-merge", "--block-id", "tbl-guard", "--dry-run"],
      { stdin: validSpec },
    );
    expect(fromStdin.exitCode, fromStdin.stdout).toBe(0);

    const helpRes = await runCli(["doc", "update", "--help"]);
    expect(helpRes.exitCode).toBe(0);
    expect(helpRes.response).toMatchObject({
      ok: true,
      data: {
        modes: expect.arrayContaining(["table-merge"]),
      },
    });

    // 全程零 WS 建连
    expect(server.wsConnections).toHaveLength(0);
  });

  it("写后三态压缩快照核验：准确区分 pending、WRITE_VERIFICATION_FAILED 与提交结果不明确（submissionStatus: unknown）", async () => {
    const mergeSpec = JSON.stringify({
      rules: [{ action: "merge", range: { startRow: 1, endRow: 1, startColumn: 1, endColumn: 2 } }],
    });

    // 1. 服务端持续返回未压缩增量 -> 返回 pending（不抛错、提示先用 doc read 回读）
    {
      const { server, env } = await setupDoc([keepParagraph, buildSimple4x4Table()]);
      server.setWsBehavior({ kind: "ack_pending_compaction" });
      const config = resolveRuntimeConfig(env);
      const redactor = new SecretRedactor();
      const httpClient = new DingTalkHttpClient({
        config,
        session: {
          source: "env",
          cookies: [],
          cookieHeader: env.DINGTALK_COOKIE ?? "",
          hasAuthCookie: true,
        },
        redactor,
      });

      const pendingResult = await executeDocumentUpdate({
        nodeId,
        mode: "table-merge",
        blockId: "tbl-merge-1",
        markdownContent: mergeSpec,
        expectedRevision: 10,
        dryRun: false,
        yes: true,
        force: false,
        httpClient,
        readBackSettleMs: 1,
        readBackMaxSettleRetries: 1,
      });
      expect(pendingResult.data).toMatchObject({
        mode: "table-merge",
        applied: true,
        verified: false,
        verificationStatus: "pending",
        message: "已提交，待核验。请先用 doc read 回读压缩快照。",
        verification: {
          snapshotCompacted: false,
          readBackAppliedDeltaCount: 1,
        },
      });
    }

    // 2. 服务端压缩后回读结果被篡改 -> 抛出 WRITE_VERIFICATION_FAILED
    {
      const { server, run } = await setupDoc([keepParagraph, buildSimple4x4Table()]);
      server.setWsBehavior({
        kind: "ack_mutate_persisted_document",
        mutateDocument(doc) {
          // 篡改表内第 1 行第 1 格的 colSpan 为 1（模拟服务端压缩丢弃合并属性）
          const tableNode = doc.body[3] as JsonMlElement;
          const firstRow = tableNode[2] as JsonMlElement;
          const firstCell = firstRow[2] as JsonMlElement;
          (firstCell[1] as Record<string, unknown>).colSpan = 1;
        },
      });

      const failed = await run([
        "update",
        nodeId,
        "--mode",
        "table-merge",
        "--block-id",
        "tbl-merge-1",
        "--content",
        mergeSpec,
        "--revision",
        "10",
        "--yes",
      ]);
      expect(failed.exitCode).not.toBe(0);
      expect(failed.response, failed.stdout).toMatchObject({
        ok: false,
        errorCode: "WRITE_VERIFICATION_FAILED",
      });
    }

    // 3. 提交后服务端断连未回 ack -> 返回 submissionStatus: "unknown" 并携带 tableMergeChange 指纹
    {
      const { server, run } = await setupDoc([keepParagraph, buildSimple4x4Table()]);
      server.setWsBehavior({ kind: "persist_then_disconnect" });

      const unknown = await run([
        "update",
        nodeId,
        "--mode",
        "table-merge",
        "--block-id",
        "tbl-merge-1",
        "--content",
        mergeSpec,
        "--revision",
        "10",
        "--yes",
      ]);
      expect(unknown.exitCode).not.toBe(0);
      expect(unknown.response, unknown.stdout).toMatchObject({
        ok: false,
        message: expect.stringContaining("提交结果不明确"),
        details: {
          submissionStatus: "unknown",
          tableMergeChange: {
            blockId: "tbl-merge-1",
            expectedContentFingerprint: expect.stringMatching(/^[a-f0-9]{64}$/),
          },
        },
      });
    }
  });
});
