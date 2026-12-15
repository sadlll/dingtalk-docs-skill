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

  it("写前几何与参数阻断（零 WS 建连）：部分横穿、1×1、越界、空规则、未知字段、非法 action、缺 --block-id、非法 --match、非表格、分栏 sr:true、版本冲突、缺 --revision、缺 --yes 与 --content-file/stdin/help", async () => {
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

    // 4. 空规则 / 未知字段 / 非法 contentPolicy / 非法 action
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
        rules: [{ action: "invalid-action", cell: { row: 1, column: 1 } }],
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

describe("doc update --mode table-merge 原地拆分（split）与跨动作批内编排 (#59)", () => {
  it("现代 hidden:true 模型：支持横向、纵向与矩形合并单元格原地拆分为 1×1（无需 --force），保留左上角全部富文本且底色表现严格符合 #57 实测契约", async () => {
    // 1. 构造含横向 (1,1) 1×2（合前异色 #E8F2FE / #FFF3CE + 多段落富文本）、
    //    纵向 (2,1) 2×1（仅左上角着色 #ECF9F0，被覆盖格无底色）、
    //    矩形 (2,3) 2×2（合并后统一着色 #F9DDB2，4 个物理 tc 均带 #F9DDB2，复现 #57 原生着合并格后拆分）的 4×4 复杂表格
    const coloredSplitTable: JsonMlElement = [
      "table",
      { uuid: "tbl-split-modern", colsWidth: [120, 120, 120, 120] },
      [
        "tr",
        { uuid: "tr-sm-1" },
        [
          "tc",
          { uuid: "tc-sm-1-1", rowSpan: 1, colSpan: 2, fill: "#E8F2FE", align: "center" },
          [
            "p",
            { uuid: "p-sm-1-1a" },
            ["span", { "data-type": "text" }, ["span", { "data-type": "leaf", bold: true }, "横向首段"]],
          ],
          [
            "p",
            { uuid: "p-sm-1-1b" },
            ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, "横向次段 "]],
            [
              "a",
              { uuid: "a-sm-1-1", href: "https://example.com/split" },
              ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, "链接"]],
            ],
            ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, ""]],
          ],
        ],
        buildLeafCell("tc-sm-1-2", "p-sm-1-2", "", { hidden: true, fill: "#FFF3CE" }),
        buildLeafCell("tc-sm-1-3", "p-sm-1-3", "指标", {}, { bold: true }),
        buildLeafCell("tc-sm-1-4", "p-sm-1-4", "备注", {}, { bold: true }),
      ],
      [
        "tr",
        { uuid: "tr-sm-2" },
        buildLeafCell("tc-sm-2-1", "p-sm-2-1", "纵向目录", { rowSpan: 2, colSpan: 1, fill: "#ECF9F0" }),
        buildLeafCell("tc-sm-2-2", "p-sm-2-2", "子项甲"),
        buildLeafCell("tc-sm-2-3", "p-sm-2-3", "合并后着色区", {
          rowSpan: 2,
          colSpan: 2,
          fill: "#F9DDB2",
        }),
        buildLeafCell("tc-sm-2-4", "p-sm-2-4", "", { hidden: true, fill: "#F9DDB2" }),
      ],
      [
        "tr",
        { uuid: "tr-sm-3" },
        buildLeafCell("tc-sm-3-1", "p-sm-3-1", "", { hidden: true }),
        buildLeafCell("tc-sm-3-2", "p-sm-3-2", "子项乙"),
        buildLeafCell("tc-sm-3-3", "p-sm-3-3", "", { hidden: true, fill: "#F9DDB2" }),
        buildLeafCell("tc-sm-3-4", "p-sm-3-4", "", { hidden: true, fill: "#F9DDB2" }),
      ],
      [
        "tr",
        { uuid: "tr-sm-4" },
        buildLeafCell("tc-sm-4-1", "p-sm-4-1", "末行一"),
        buildLeafCell("tc-sm-4-2", "p-sm-4-2", "末行二"),
        buildLeafCell("tc-sm-4-3", "p-sm-4-3", "末行三"),
        buildLeafCell("tc-sm-4-4", "p-sm-4-4", "未触及尾格", { fill: "#F0EBF7" }),
      ],
    ];

    const pluginPart = {
      id: "part-split-untouched",
      type: "application/x-alidocs-plugin-whiteboard",
      version: 1,
      data: { elements: [{ id: "wb-keep", text: "拆分期间保持原样" }] },
    };

    const { server, run, readJson } = await setupDoc([keepParagraph, coloredSplitTable], {
      packageOptions: { extraParts: { [pluginPart.id]: pluginPart } },
    });

    const splitSpec = JSON.stringify({
      rules: [
        { action: "split", cell: { row: 1, column: 1 } },
        { action: "split", cell: { row: 2, column: 1 } },
        { action: "split", cell: { row: 2, column: 3 } },
      ],
    });

    // 1. --dry-run 预检：复杂表格拆分无需 --force，affectsOpaqueBlocks: false
    const preview = await run([
      "update",
      nodeId,
      "--mode",
      "table-merge",
      "--block-id",
      "tbl-split-modern",
      "--content",
      splitSpec,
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
        riskSummary: { affectsOpaqueBlocks: false, level: "low" },
        tableMergeChange: {
          blockId: "tbl-split-modern",
          rowCount: 4,
          columnCount: 4,
          ruleCount: 3,
          appliedRuleCount: 3,
          noOpRuleCount: 0,
          droppedCellCount: 0,
          noOp: false,
          rules: [
            expect.objectContaining({
              action: "split",
              cell: { row: 1, column: 1 },
              beforeOriginSpan: { rowSpan: 1, colSpan: 2 },
              afterOriginSpan: { rowSpan: 1, colSpan: 1 },
              splitCellCount: 2,
              changed: true,
              noOp: false,
            }),
            expect.objectContaining({
              action: "split",
              cell: { row: 2, column: 1 },
              beforeOriginSpan: { rowSpan: 2, colSpan: 1 },
              afterOriginSpan: { rowSpan: 1, colSpan: 1 },
              splitCellCount: 2,
              changed: true,
              noOp: false,
            }),
            expect.objectContaining({
              action: "split",
              cell: { row: 2, column: 3 },
              beforeOriginSpan: { rowSpan: 2, colSpan: 2 },
              afterOriginSpan: { rowSpan: 1, colSpan: 1 },
              splitCellCount: 4,
              changed: true,
              noOp: false,
            }),
          ],
        },
      },
    });
    expect(server.wsConnections).toHaveLength(0);

    // 2. 原子提交（无需 --force）
    const written = await run([
      "update",
      nodeId,
      "--mode",
      "table-merge",
      "--block-id",
      "tbl-split-modern",
      "--content",
      splitSpec,
      "--revision",
      "10",
      "--yes",
    ]);
    expect(written.exitCode, written.stdout).toBe(0);
    expect(written.response, written.stdout).toMatchObject({
      ok: true,
      transport: "ws",
      data: {
        applied: true,
        baseRevision: 10,
        newRevision: 11,
        verified: true,
        verificationStatus: "verified",
      },
    });
    expect(submittedDeltas(server)).toHaveLength(1);

    // 3. 回读校验：全部 16 格恢复 1×1，原多段富文本留在左上角，新拆出格为空段落，底色严格按 #57 契约表现
    const afterOmitRaw = await readJson(["--omit-raw"]);
    expect(afterOmitRaw.exitCode, afterOmitRaw.stdout).toBe(0);
    if (!afterOmitRaw.response.ok) throw new Error(afterOmitRaw.stdout);
    const afterTableBlock = (
      afterOmitRaw.response.data.blocks as Array<{
        blockId: string;
        opaque: boolean;
        table?: {
          rowCount: number;
          columnCount: number;
          cells: Array<{
            row: number;
            column: number;
            rowSpan: number;
            colSpan: number;
            textPreview: string;
            background: string | null;
          }>;
        };
      }>
    )[1]!;
    expect(afterTableBlock.table?.cells).toHaveLength(16);
    for (const cell of afterTableBlock.table!.cells) {
      expect(cell.rowSpan).toBe(1);
      expect(cell.colSpan).toBe(1);
    }
    const cellAt = (r: number, c: number) =>
      afterTableBlock.table!.cells.find((item) => item.row === r && item.column === c)!;

    // 横向合前异色：各恢复自身物理 fill
    expect(cellAt(1, 1)).toMatchObject({
      textPreview: expect.stringContaining("横向首段"),
      background: "#E8F2FE",
    });
    expect(cellAt(1, 2)).toMatchObject({ textPreview: "", background: "#FFF3CE" });

    // 纵向仅左上角着色：被覆盖格保持无底色
    expect(cellAt(2, 1)).toMatchObject({ textPreview: "纵向目录", background: "#ECF9F0" });
    expect(cellAt(3, 1)).toMatchObject({ textPreview: "", background: null });

    // 合并后着色 2×2 拆分：4 格全部保留 #F9DDB2（匹配 #57 rev 242 原生实测）
    expect(cellAt(2, 3)).toMatchObject({ textPreview: "合并后着色区", background: "#F9DDB2" });
    expect(cellAt(2, 4)).toMatchObject({ textPreview: "", background: "#F9DDB2" });
    expect(cellAt(3, 3)).toMatchObject({ textPreview: "", background: "#F9DDB2" });
    expect(cellAt(3, 4)).toMatchObject({ textPreview: "", background: "#F9DDB2" });

    // 未触及尾格保真
    expect(cellAt(4, 4)).toMatchObject({ textPreview: "未触及尾格", background: "#F0EBF7" });

    // 4. Raw JSONML 校验：所有 tc 彻底移除 hidden 键，左上角多段落与链接无损保留，通过 Schema 校验
    const afterRaw = await readJson();
    if (!afterRaw.response.ok) throw new Error(afterRaw.stdout);
    const rawBlocks = (afterRaw.response.data.blocks as Array<{ raw: JsonMlElement }>).map(
      (b) => b.raw,
    );
    expect(validateAdocBlocksSchema(rawBlocks)).toEqual([]);
    const rawTable = rawBlocks[1]!;
    const rawRows = rawTable.slice(2) as JsonMlElement[];
    for (const row of rawRows) {
      for (const tc of row.slice(2) as JsonMlElement[]) {
        expect("hidden" in (tc[1] as Record<string, unknown>)).toBe(false);
      }
    }
    const origin11 = (rawRows[0]![2] as JsonMlElement);
    expect((origin11[1] as Record<string, unknown>).align).toBe("center");
    expect(origin11.slice(2)).toHaveLength(2);
    expect(JSON.stringify(origin11)).toContain("https://example.com/split");
  });

  it("拆分边界校验与零 WS 短路：非左上角点选回报真实左上角坐标与跨度；1×1 拆分与先拆后还原净零变化触发 noOp:true；非法参数与越界 Fail-Fast", async () => {
    const mergedTable = structuredClone(
      tableMergeFixture.nativeMergeSequence.finalCompacted.table,
    ) as JsonMlElement;
    // sample-table-1 (4×4): (1,1) 1×2, (2,1) 2×2, (2,3) 2×2, (4,4) 1×1
    const { server, run } = await setupDoc([keepParagraph, mergedTable]);

    // 1. 点中合并格内部非左上角坐标（(2,1) 为 2×2 合并格，点中 (3,2)）-> Fail-Fast 回报真实左上角 (2,1) 与跨度
    const nonTopLeft = await run([
      "update",
      nodeId,
      "--mode",
      "table-merge",
      "--block-id",
      "sample-table-1",
      "--content",
      JSON.stringify({ rules: [{ action: "split", cell: { row: 3, column: 2 } }] }),
      "--dry-run",
    ]);
    expect(nonTopLeft.exitCode).not.toBe(0);
    expect(nonTopLeft.response, nonTopLeft.stdout).toMatchObject({
      ok: false,
      errorCode: "INVALID_ARGUMENT",
      message: expect.stringMatching(/\(2, 1\).*2行×2列/),
      details: {
        field: "rules[0].cell",
        conflictCell: { row: 2, column: 1, rowSpan: 2, colSpan: 2 },
        originCell: { row: 2, column: 1 },
      },
    });

    // 2. 非法参数与越界坐标全部 Fail-Fast
    for (const badJson of [
      JSON.stringify({ rules: [{ action: "split" }] }),
      JSON.stringify({ rules: [{ action: "split", cell: { row: 0, column: 1 } }] }),
      JSON.stringify({ rules: [{ action: "split", cell: { row: 1, column: 1.5 } }] }),
      JSON.stringify({ rules: [{ action: "split", cell: { row: 1, column: 1, extra: true } }] }),
      JSON.stringify({
        rules: [{ action: "split", cell: { row: 1, column: 1 }, contentPolicy: "concat" }],
      }),
      JSON.stringify({ rules: [{ action: "split", cell: { row: 5, column: 1 } }] }),
      JSON.stringify({ rules: [{ action: "split", cell: { row: 1, column: 5 } }] }),
    ]) {
      const res = await run([
        "update",
        nodeId,
        "--mode",
        "table-merge",
        "--block-id",
        "sample-table-1",
        "--content",
        badJson,
        "--dry-run",
      ]);
      expect(res.exitCode, `${badJson} -> ${res.stdout}`).not.toBe(0);
      expect(res.response, res.stdout).toMatchObject({
        ok: false,
        errorCode: "INVALID_ARGUMENT",
      });
    }

    // 3. 点中已是 1×1 的普通单元格 -> 短路返回 noOp: true，applied: false，不递增版本，零 WS 建连
    const splitSingle = await run([
      "update",
      nodeId,
      "--mode",
      "table-merge",
      "--block-id",
      "sample-table-1",
      "--content",
      JSON.stringify({ rules: [{ action: "split", cell: { row: 4, column: 4 } }] }),
      "--revision",
      "10",
      "--yes",
    ]);
    expect(splitSingle.exitCode, splitSingle.stdout).toBe(0);
    expect(splitSingle.response, splitSingle.stdout).toMatchObject({
      ok: true,
      transport: "http",
      data: {
        applied: false,
        noOp: true,
        baseRevision: 10,
        newRevision: 10,
        verified: true,
        verificationStatus: "verified",
        operationCount: 0,
        tableMergeChange: {
          ruleCount: 1,
          appliedRuleCount: 0,
          noOpRuleCount: 1,
          noOp: true,
          rules: [
            expect.objectContaining({
              action: "split",
              cell: { row: 4, column: 4 },
              beforeOriginSpan: { rowSpan: 1, colSpan: 1 },
              afterOriginSpan: { rowSpan: 1, colSpan: 1 },
              splitCellCount: 1,
              changed: false,
              noOp: true,
            }),
          ],
        },
      },
    });

    // 4. 整批净零变化（先 split (2,1) 2×2 再按原边界 merge (2,1)-(3,2) 回原状）-> 短路 noOp: true，零 WS 建连
    const netZeroBatch = await run([
      "update",
      nodeId,
      "--mode",
      "table-merge",
      "--block-id",
      "sample-table-1",
      "--content",
      JSON.stringify({
        rules: [
          { action: "split", cell: { row: 2, column: 1 } },
          { action: "merge", range: { startRow: 2, endRow: 3, startColumn: 1, endColumn: 2 } },
        ],
      }),
      "--revision",
      "10",
      "--yes",
    ]);
    expect(netZeroBatch.exitCode, netZeroBatch.stdout).toBe(0);
    expect(netZeroBatch.response, netZeroBatch.stdout).toMatchObject({
      ok: true,
      transport: "http",
      data: {
        applied: false,
        noOp: true,
        baseRevision: 10,
        newRevision: 10,
        verified: true,
        verificationStatus: "verified",
        operationCount: 0,
        tableMergeChange: {
          noOp: true,
        },
      },
    });

    // 全程零 WS 建连
    expect(server.wsConnections).toHaveLength(0);
  });

  it("历史 vMerge:\"continue\" + 尾部零宽空单元格表全拆回 1×1 时清理 vMerge 与尾部占位并自动回归简单表格（可无损 GFM 往返），保留复杂表保护", async () => {
    // 1. 构造含 2×2 合并 + vMerge:"continue" + 尾部零宽空占位 tc，但无自定义底色/文字色/多块结构的历史表
    const legacyCleanableTable: JsonMlElement = [
      "table",
      { uuid: "tbl-legacy-cleanable", colsWidth: [120, 120, 120] },
      [
        "tr",
        { uuid: "tr-lc-1" },
        buildLeafCell("tc-lc-1-1", "p-lc-1-1", "表头合并", { colSpan: 2, rowSpan: 2 }, { bold: true }),
        buildLeafCell("tc-lc-1-3", "p-lc-1-3", "状态", {}, { bold: true }),
        ["tc", { uuid: "tc-lc-trailing-1" }, ["p", { uuid: "p-lc-t1" }, ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, ""]]]],
      ],
      [
        "tr",
        { uuid: "tr-lc-2" },
        buildLeafCell("tc-lc-2-1", "p-lc-2-1", "", { colSpan: 2, rowSpan: 1, vMerge: "continue" }),
        buildLeafCell("tc-lc-2-3", "p-lc-2-3", "进行中"),
        ["tc", { uuid: "tc-lc-trailing-2" }, ["p", { uuid: "p-lc-t2" }, ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, ""]]]],
      ],
      [
        "tr",
        { uuid: "tr-lc-3" },
        buildLeafCell("tc-lc-3-1", "p-lc-3-1", "模块甲"),
        buildLeafCell("tc-lc-3-2", "p-lc-3-2", "子项甲"),
        buildLeafCell("tc-lc-3-3", "p-lc-3-3", "完成"),
      ],
    ];

    // 2. 带富内容、底色、公式的历史复杂表（拆回全 1×1 后仍应保持保留块保护）
    const legacyRichTable = structuredClone(
      tableStyleFixture.complexTableAtomicStyling.before,
    ) as JsonMlElement;
    const legacyRichTableId = String((legacyRichTable[1] as Record<string, unknown>).uuid);

    const { run, readJson } = await setupDoc([
      keepParagraph,
      legacyCleanableTable,
      legacyRichTable,
    ]);

    // 拆分前确认两张表均为保留块（opaque: true）
    const beforeRead = await readJson(["--omit-raw"]);
    expect(beforeRead.response).toMatchObject({
      ok: true,
      data: {
        blocks: [
          { blockId: "p-untouched", opaque: false },
          { blockId: "tbl-legacy-cleanable", opaque: true },
          { blockId: legacyRichTableId, opaque: true },
        ],
      },
    });

    // 拆分 tbl-legacy-cleanable 的唯一合并格 (1,1)
    const splitClean = await run([
      "update",
      nodeId,
      "--mode",
      "table-merge",
      "--block-id",
      "tbl-legacy-cleanable",
      "--content",
      JSON.stringify({ rules: [{ action: "split", cell: { row: 1, column: 1 } }] }),
      "--revision",
      "10",
      "--yes",
    ]);
    expect(splitClean.exitCode, splitClean.stdout).toBe(0);
    expect(splitClean.response, splitClean.stdout).toMatchObject({
      ok: true,
      data: { newRevision: 11, verified: true, verificationStatus: "verified" },
    });

    // 拆分复杂历史表 legacyRichTable 的 (1,1)（2×2 合并格，无需 --force）
    const splitRich = await run([
      "update",
      nodeId,
      "--mode",
      "table-merge",
      "--block-id",
      legacyRichTableId,
      "--content",
      JSON.stringify({ rules: [{ action: "split", cell: { row: 1, column: 1 } }] }),
      "--revision",
      "11",
      "--yes",
    ]);
    expect(splitRich.exitCode, splitRich.stdout).toBe(0);
    expect(splitRich.response, splitRich.stdout).toMatchObject({
      ok: true,
      data: { newRevision: 12, verified: true, verificationStatus: "verified" },
    });

    // 回读校验：
    // - tbl-legacy-cleanable 自动恢复为简单表格（opaque: false），GFM Markdown 可读可往返
    // - legacyRichTable 虽全拆回 1×1 且清理了 vMerge 与尾部零宽占位，但因含多段落/公式/底色仍保持 opaque: true
    const afterOmitRaw = await readJson(["--omit-raw"]);
    expect(afterOmitRaw.response, afterOmitRaw.stdout).toMatchObject({
      ok: true,
      data: {
        blocks: [
          { blockId: "p-untouched", opaque: false },
          {
            blockId: "tbl-legacy-cleanable",
            type: "table",
            opaque: false,
            markdown: "| 表头合并 |  | 状态 |\n| --- | --- | --- |\n|  |  | 进行中 |\n| 模块甲 | 子项甲 | 完成 |",
            table: {
              rowCount: 3,
              columnCount: 3,
              cells: expect.arrayContaining([
                expect.objectContaining({ row: 1, column: 1, rowSpan: 1, colSpan: 1, textPreview: "表头合并" }),
                expect.objectContaining({ row: 1, column: 2, rowSpan: 1, colSpan: 1, textPreview: "" }),
                expect.objectContaining({ row: 2, column: 1, rowSpan: 1, colSpan: 1, textPreview: "" }),
                expect.objectContaining({ row: 2, column: 2, rowSpan: 1, colSpan: 1, textPreview: "" }),
              ]),
            },
          },
          {
            blockId: legacyRichTableId,
            type: "table",
            opaque: true,
            table: {
              rowCount: 3,
              columnCount: 3,
            },
          },
        ],
      },
    });

    // 校验 Raw JSONML：两张表均无 vMerge、无 hidden:true、无尾部多余零宽占位 tc（每行恰好 3 个 tc），通过 Schema 校验
    const afterRaw = await readJson();
    if (!afterRaw.response.ok) throw new Error(afterRaw.stdout);
    const rawBlocks = (afterRaw.response.data.blocks as Array<{ raw: JsonMlElement }>).map(
      (b) => b.raw,
    );
    expect(validateAdocBlocksSchema(rawBlocks)).toEqual([]);
    for (const rawTable of [rawBlocks[1]!, rawBlocks[2]!]) {
      expect(JSON.stringify(rawTable)).not.toContain('"vMerge"');
      expect(JSON.stringify(rawTable)).not.toContain('"hidden":true');
      const rows = rawTable.slice(2) as JsonMlElement[];
      expect(rows).toHaveLength(3);
      for (const row of rows) {
        expect(row.slice(2)).toHaveLength(3);
      }
    }

    // 验证回归为简单表格后可通过 doc update --mode replace 无损 GFM Markdown 往返（无需 --force）
    if (!afterOmitRaw.response.ok) throw new Error(afterOmitRaw.stdout);
    const cleanTableMd = (
      afterOmitRaw.response.data.blocks as Array<{ markdown: string }>
    )[1]!.markdown;
    const roundTrip = await run([
      "update",
      nodeId,
      "--mode",
      "replace",
      "--block-id",
      "tbl-legacy-cleanable",
      "--content",
      cleanTableMd,
      "--revision",
      "12",
      "--yes",
    ]);
    expect(roundTrip.exitCode, roundTrip.stdout).toBe(0);
    const afterRoundTrip = await readJson(["--omit-raw"]);
    expect(afterRoundTrip.response).toMatchObject({
      ok: true,
      data: {
        blocks: [
          { blockId: "p-untouched", opaque: false },
          { type: "table", opaque: false, markdown: cleanTableMd },
          { blockId: legacyRichTableId, opaque: true },
        ],
      },
    });
  });

  it("现代简单表格合并升格保留块后再全拆回 1×1 自动回归简单表格；含自定义底色、文字色或格内多块的表全拆后仍保持保留块保护", async () => {
    const simpleTable = buildSimple4x4Table("tbl-simple-cycle");
    // 含自定义文字色的合并表（无底色、单段，但 leaf 含自定义 color）
    const coloredTextMergedTable: JsonMlElement = [
      "table",
      { uuid: "tbl-textcolor-keep", colsWidth: [120, 120] },
      [
        "tr",
        { uuid: "tr-tc-1" },
        buildLeafCell("tc-tc-1-1", "p-tc-1-1", "彩色字", { colSpan: 2, rowSpan: 1 }, { color: "#1564DC" }),
        buildLeafCell("tc-tc-1-2", "p-tc-1-2", "", { hidden: true }),
      ],
      [
        "tr",
        { uuid: "tr-tc-2" },
        buildLeafCell("tc-tc-2-1", "p-tc-2-1", "底一"),
        buildLeafCell("tc-tc-2-2", "p-tc-2-2", "底二"),
      ],
    ];
    // 含格内多段落的合并表（无底色、无文字色）
    const multiBlockMergedTable: JsonMlElement = [
      "table",
      { uuid: "tbl-multiblock-keep", colsWidth: [120, 120] },
      [
        "tr",
        { uuid: "tr-mb-1" },
        [
          "tc",
          { uuid: "tc-mb-1-1", colSpan: 2, rowSpan: 1 },
          ["p", { uuid: "p-mb-1a" }, ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, "第一段"]]],
          ["p", { uuid: "p-mb-1b" }, ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, "第二段"]]],
        ],
        buildLeafCell("tc-mb-1-2", "p-mb-1-2", "", { hidden: true }),
      ],
      [
        "tr",
        { uuid: "tr-mb-2" },
        buildLeafCell("tc-mb-2-1", "p-mb-2-1", "底一"),
        buildLeafCell("tc-mb-2-2", "p-mb-2-2", "底二"),
      ],
    ];

    const { run, readJson } = await setupDoc([
      keepParagraph,
      simpleTable,
      coloredTextMergedTable,
      multiBlockMergedTable,
    ]);

    // 1. 先合并简单表格（横向 + 纵向 + 矩形）-> 自动升格 opaque: true
    const merged = await run([
      "update",
      nodeId,
      "--mode",
      "table-merge",
      "--block-id",
      "tbl-simple-cycle",
      "--content",
      JSON.stringify({
        rules: [
          { action: "merge", range: { startRow: 1, endRow: 1, startColumn: 1, endColumn: 2 } },
          { action: "merge", range: { startRow: 2, endRow: 3, startColumn: 1, endColumn: 1 } },
          { action: "merge", range: { startRow: 2, endRow: 3, startColumn: 3, endColumn: 4 } },
        ],
      }),
      "--revision",
      "10",
      "--yes",
    ]);
    expect(merged.exitCode, merged.stdout).toBe(0);

    const midRead = await readJson(["--omit-raw"]);
    expect(midRead.response).toMatchObject({
      ok: true,
      data: {
        blocks: [
          { blockId: "p-untouched" },
          { blockId: "tbl-simple-cycle", opaque: true },
          { blockId: "tbl-textcolor-keep", opaque: true },
          { blockId: "tbl-multiblock-keep", opaque: true },
        ],
      },
    });

    // 2. 将三张表的合并格全部拆回 1×1
    const splitSimple = await run([
      "update",
      nodeId,
      "--mode",
      "table-merge",
      "--block-id",
      "tbl-simple-cycle",
      "--content",
      JSON.stringify({
        rules: [
          { action: "split", cell: { row: 1, column: 1 } },
          { action: "split", cell: { row: 2, column: 1 } },
          { action: "split", cell: { row: 2, column: 3 } },
        ],
      }),
      "--revision",
      "11",
      "--yes",
    ]);
    expect(splitSimple.exitCode, splitSimple.stdout).toBe(0);

    const splitTextColor = await run([
      "update",
      nodeId,
      "--mode",
      "table-merge",
      "--block-id",
      "tbl-textcolor-keep",
      "--content",
      JSON.stringify({ rules: [{ action: "split", cell: { row: 1, column: 1 } }] }),
      "--revision",
      "12",
      "--yes",
    ]);
    expect(splitTextColor.exitCode, splitTextColor.stdout).toBe(0);

    const splitMultiBlock = await run([
      "update",
      nodeId,
      "--mode",
      "table-merge",
      "--block-id",
      "tbl-multiblock-keep",
      "--content",
      JSON.stringify({ rules: [{ action: "split", cell: { row: 1, column: 1 } }] }),
      "--revision",
      "13",
      "--yes",
    ]);
    expect(splitMultiBlock.exitCode, splitMultiBlock.stdout).toBe(0);

    // 3. 回读校验：仅 tbl-simple-cycle 自动回归 opaque: false 简单表格，其余两张继续保留块保护
    const afterRead = await readJson(["--omit-raw"]);
    expect(afterRead.response, afterRead.stdout).toMatchObject({
      ok: true,
      data: {
        blocks: [
          { blockId: "p-untouched", opaque: false },
          {
            blockId: "tbl-simple-cycle",
            type: "table",
            opaque: false,
            markdown: expect.stringContaining("| 分组表头 |  | 指标 | 备注 |"),
          },
          { blockId: "tbl-textcolor-keep", type: "table", opaque: true },
          { blockId: "tbl-multiblock-keep", type: "table", opaque: true },
        ],
      },
    });

    const afterRaw = await readJson();
    if (!afterRaw.response.ok) throw new Error(afterRaw.stdout);
    const rawBlocks = (afterRaw.response.data.blocks as Array<{ raw: JsonMlElement }>).map(
      (b) => b.raw,
    );
    expect(validateAdocBlocksSchema(rawBlocks)).toEqual([]);
  });

  it("单次原子批次跨动作顺序编排（先 split 后 merge 与多条混合规则）：现代 hidden 与历史 vMerge 模型均一次原子提交并完整保真未触及格与非主部件", async () => {
    const pluginPart = {
      id: "part-mixed-orchestration",
      type: "application/x-alidocs-plugin-whiteboard",
      version: 1,
      data: { elements: [{ id: "wb-mix", text: "混合编排期间保持原样" }] },
    };

    // 1. 现代 hidden:true 4×4 表（sample-table-1: (1,1) 1×2, (2,1) 2×2, (2,3) 2×2, (4,4) 1×1）
    //    单次原子批次按声明顺序执行：
    //    - 规则 0: split (4,4)（已是 1×1 -> 本条 no-op）
    //    - 规则 1: split (2,1)（拆开 2×2）
    //    - 规则 2: merge (2,1)-(2,2)（重组为横向 1×2）
    //    - 规则 3: merge (3,1)-(3,2)（重组为横向 1×2）
    //    - 规则 4: split (2,3)（拆开 2×2）
    //    - 规则 5: merge (2,3)-(3,3)（重组为纵向 2×1）
    const modernMergedTable = structuredClone(
      tableMergeFixture.nativeMergeSequence.finalCompacted.table,
    ) as JsonMlElement;
    // 2. 历史 vMerge:"continue" 3×3 表（含 (1,1) 2×2 与尾部零宽占位 tc）
    //    单次原子批次先 split (1,1) 再纵向重组为 (1,1)-(2,1) 与 (1,2)-(2,2)
    const legacyMergedTable = structuredClone(
      tableStyleFixture.complexTableAtomicStyling.before,
    ) as JsonMlElement;
    (legacyMergedTable[1] as Record<string, unknown>).uuid = "tbl-legacy-reorg";

    const { server, run, readJson } = await setupDoc(
      [keepParagraph, modernMergedTable, legacyMergedTable],
      {
        packageOptions: { extraParts: { [pluginPart.id]: pluginPart } },
      },
    );

    const modernMixedSpec = JSON.stringify({
      rules: [
        { action: "split", cell: { row: 4, column: 4 } },
        { action: "split", cell: { row: 2, column: 1 } },
        { action: "merge", range: { startRow: 2, endRow: 2, startColumn: 1, endColumn: 2 } },
        { action: "merge", range: { startRow: 3, endRow: 3, startColumn: 1, endColumn: 2 } },
        { action: "split", cell: { row: 2, column: 3 } },
        { action: "merge", range: { startRow: 2, endRow: 3, startColumn: 3, endColumn: 3 } },
      ],
    });

    // 预检校验：ruleCount=6, appliedRuleCount=5, noOpRuleCount=1，无损编排无需 --force
    const modernPreview = await run([
      "update",
      nodeId,
      "--mode",
      "table-merge",
      "--block-id",
      "sample-table-1",
      "--content",
      modernMixedSpec,
      "--dry-run",
    ]);
    expect(modernPreview.exitCode, modernPreview.stdout).toBe(0);
    expect(modernPreview.response, modernPreview.stdout).toMatchObject({
      ok: true,
      data: {
        riskSummary: {
          affectsOpaqueBlocks: false,
          level: "low",
          summary: expect.stringContaining("拆分 2 组、合并 3 组"),
        },
        tableMergeChange: {
          ruleCount: 6,
          appliedRuleCount: 5,
          noOpRuleCount: 1,
          noOp: false,
        },
      },
    });
    expect(server.wsConnections).toHaveLength(0);

    // 单次原子提交（仅 1 次 WS /s/delta，revision 10 -> 11）
    const modernCommit = await run([
      "update",
      nodeId,
      "--mode",
      "table-merge",
      "--block-id",
      "sample-table-1",
      "--content",
      modernMixedSpec,
      "--revision",
      "10",
      "--yes",
    ]);
    expect(modernCommit.exitCode, modernCommit.stdout).toBe(0);
    expect(modernCommit.response, modernCommit.stdout).toMatchObject({
      ok: true,
      data: {
        baseRevision: 10,
        newRevision: 11,
        verified: true,
        verificationStatus: "verified",
      },
    });
    expect(submittedDeltas(server)).toHaveLength(1);

    // 历史 vMerge 表的同批先 split 后纵向 merge 重组（revision 11 -> 12）
    const legacyMixedSpec = JSON.stringify({
      rules: [
        { action: "split", cell: { row: 1, column: 1 } },
        { action: "merge", range: { startRow: 1, endRow: 2, startColumn: 1, endColumn: 1 } },
        { action: "merge", range: { startRow: 1, endRow: 2, startColumn: 2, endColumn: 2 } },
      ],
    });
    const legacyCommit = await run([
      "update",
      nodeId,
      "--mode",
      "table-merge",
      "--block-id",
      "tbl-legacy-reorg",
      "--content",
      legacyMixedSpec,
      "--revision",
      "11",
      "--yes",
    ]);
    expect(legacyCommit.exitCode, legacyCommit.stdout).toBe(0);
    expect(legacyCommit.response, legacyCommit.stdout).toMatchObject({
      ok: true,
      data: {
        baseRevision: 11,
        newRevision: 12,
        verified: true,
        verificationStatus: "verified",
      },
    });
    expect(submittedDeltas(server)).toHaveLength(2);

    // 同批后半条规则冲突时整批 Fail-Fast 阻断，零 WS 建连
    server.clearWsConnections();
    const partialFailBatch = await run([
      "update",
      nodeId,
      "--mode",
      "table-merge",
      "--block-id",
      "sample-table-1",
      "--content",
      JSON.stringify({
        rules: [
          { action: "split", cell: { row: 1, column: 1 } },
          // (2,3) 现为 2×1，选区 (2,3)-(2,4) 部分横穿它
          { action: "merge", range: { startRow: 2, endRow: 2, startColumn: 3, endColumn: 4 } },
        ],
      }),
      "--revision",
      "12",
      "--yes",
    ]);
    expect(partialFailBatch.exitCode).not.toBe(0);
    expect(partialFailBatch.response, partialFailBatch.stdout).toMatchObject({
      ok: false,
      errorCode: "INVALID_ARGUMENT",
      details: {
        conflictCells: [{ row: 2, column: 3, rowSpan: 2, colSpan: 1 }],
      },
    });
    expect(server.wsConnections).toHaveLength(0);

    // 回读校验两张表的最终网格跨度、未触及单元格与非主文档部件完整保真
    const afterOmitRaw = await readJson(["--omit-raw"]);
    expect(afterOmitRaw.response, afterOmitRaw.stdout).toMatchObject({
      ok: true,
      data: {
        revision: 12,
        blocks: [
          { blockId: "p-untouched", text: "保留正文段落" },
          {
            blockId: "sample-table-1",
            table: {
              rowCount: 4,
              columnCount: 4,
              cells: expect.arrayContaining([
                // 未触及的 (1,1) 1×2 保持原样
                expect.objectContaining({ row: 1, column: 1, rowSpan: 1, colSpan: 2, background: "#E8F2FE" }),
                // (2,1) 拆后重组为两个横向 1×2
                expect.objectContaining({ row: 2, column: 1, rowSpan: 1, colSpan: 2, background: "#ECF9F0" }),
                expect.objectContaining({ row: 3, column: 1, rowSpan: 1, colSpan: 2 }),
                // (2,3) 拆后重组为纵向 2×1，右侧 (2,4)/(3,4) 恢复 1×1
                expect.objectContaining({ row: 2, column: 3, rowSpan: 2, colSpan: 1, background: "#F0EBF7" }),
                expect.objectContaining({ row: 2, column: 4, rowSpan: 1, colSpan: 1 }),
                expect.objectContaining({ row: 3, column: 4, rowSpan: 1, colSpan: 1 }),
                // 未触及的 (4,4) 保持原样
                expect.objectContaining({ row: 4, column: 4, rowSpan: 1, colSpan: 1 }),
              ]),
            },
          },
          {
            blockId: "tbl-legacy-reorg",
            table: {
              rowCount: 3,
              columnCount: 3,
              cells: expect.arrayContaining([
                expect.objectContaining({ row: 1, column: 1, rowSpan: 2, colSpan: 1 }),
                expect.objectContaining({ row: 1, column: 2, rowSpan: 2, colSpan: 1 }),
                expect.objectContaining({ row: 1, column: 3, rowSpan: 1, colSpan: 1, background: "#E8F2FE" }),
                expect.objectContaining({ row: 3, column: 3, rowSpan: 1, colSpan: 1, background: "#FFF3CE" }),
              ]),
            },
          },
        ],
      },
    });

    const afterRaw = await readJson();
    if (!afterRaw.response.ok) throw new Error(afterRaw.stdout);
    const rawBlocks = (afterRaw.response.data.blocks as Array<{ raw: JsonMlElement }>).map(
      (b) => b.raw,
    );
    expect(validateAdocBlocksSchema(rawBlocks)).toEqual([]);
    // 历史模型重排后仍绝不混用 hidden:true
    expect(JSON.stringify(rawBlocks[2])).not.toContain('"hidden":true');

    // 验证 doc update --help 已包含 split 用法说明
    const helpRes = await runCli(["doc", "update", "--help"]);
    expect(helpRes.exitCode).toBe(0);
    expect(helpRes.response).toMatchObject({
      ok: true,
      data: {
        examples: expect.arrayContaining([expect.stringContaining('"action":"split"')]),
      },
    });
  });

  it("净零变更的相互抵消规则（省略 span 的简单表、含异色告警或 hidden:false 的现代表、以及重建 UUID 的历史 legacy 表）返回 noOp:true、清空 warnings 且零 WS 建连", async () => {
    // 1. 省略 rowSpan/colSpan 且含异色底色与 hidden:false 的现代模型表：merge (1,1)-(1,2) 后立刻 split (1,1)
    const simpleOmitSpanTable: JsonMlElement = [
      "table",
      { uuid: "tbl-noop-modern", colsWidth: [120, 120] },
      [
        "tr",
        { uuid: "tr-m1" },
        [
          "tc",
          { uuid: "tc-m1", fill: "#E8F2FE", hidden: false },
          [
            "p",
            { uuid: "p-m1" },
            ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, "表头一"]],
          ],
        ],
        [
          "tc",
          { uuid: "tc-m2", fill: "#FFF3CE", hidden: false },
          [
            "p",
            { uuid: "p-m2" },
            ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, ""]],
          ],
        ],
      ],
      [
        "tr",
        { uuid: "tr-m2" },
        [
          "tc",
          { uuid: "tc-m3" },
          [
            "p",
            { uuid: "p-m3" },
            ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, "值一"]],
          ],
        ],
        [
          "tc",
          { uuid: "tc-m4" },
          [
            "p",
            { uuid: "p-m4" },
            ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, "值二"]],
          ],
        ],
      ],
    ];

    // 2. 历史 legacy 模型表（含 vMerge:"continue" 的其他合并格，对第 1 行 (1,1)-(1,2) 做 merge 后再 split，会重建 tc/p UUID）
    const legacyTable: JsonMlElement = [
      "table",
      { uuid: "tbl-noop-legacy", colsWidth: [120, 120] },
      [
        "tr",
        { uuid: "tr-l1" },
        [
          "tc",
          { uuid: "tc-l1" },
          [
            "p",
            { uuid: "p-l1" },
            ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, "左格"]],
          ],
        ],
        [
          "tc",
          { uuid: "tc-l2" },
          [
            "p",
            { uuid: "p-l2" },
            ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, ""]],
          ],
        ],
      ],
      [
        "tr",
        { uuid: "tr-l2" },
        [
          "tc",
          { uuid: "tc-l3", rowSpan: 2, colSpan: 1 },
          [
            "p",
            { uuid: "p-l3" },
            ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, "跨行格"]],
          ],
        ],
        [
          "tc",
          { uuid: "tc-l4", rowSpan: 1, colSpan: 1 },
          [
            "p",
            { uuid: "p-l4" },
            ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, "右二"]],
          ],
        ],
      ],
      [
        "tr",
        { uuid: "tr-l3" },
        [
          "tc",
          { uuid: "tc-l5", rowSpan: 1, colSpan: 1, vMerge: "continue" },
          [
            "p",
            { uuid: "p-l5" },
            ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, ""]],
          ],
        ],
        [
          "tc",
          { uuid: "tc-l6", rowSpan: 1, colSpan: 1 },
          [
            "p",
            { uuid: "p-l6" },
            ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, "右三"]],
          ],
        ],
      ],
    ];

    const { server, run } = await setupDoc([keepParagraph, simpleOmitSpanTable, legacyTable]);

    const cancelSpec = JSON.stringify({
      rules: [
        { action: "merge", range: { startRow: 1, endRow: 1, startColumn: 1, endColumn: 2 } },
        { action: "split", cell: { row: 1, column: 1 } },
      ],
    });

    const modernRes = await run([
      "update",
      nodeId,
      "--mode",
      "table-merge",
      "--block-id",
      "tbl-noop-modern",
      "--content",
      cancelSpec,
      "--revision",
      "10",
      "--yes",
    ]);
    expect(modernRes.exitCode, modernRes.stdout).toBe(0);
    expect(modernRes.response, modernRes.stdout).toMatchObject({
      ok: true,
      transport: "http",
      data: {
        applied: false,
        noOp: true,
        baseRevision: 10,
        newRevision: 10,
        operationCount: 0,
        verified: true,
        verificationStatus: "verified",
        tableMergeChange: {
          noOp: true,
          droppedCellCount: 0,
          droppedCells: [],
          warnings: [],
        },
      },
    });
    expect(server.wsConnections).toHaveLength(0);

    const legacyRes = await run([
      "update",
      nodeId,
      "--mode",
      "table-merge",
      "--block-id",
      "tbl-noop-legacy",
      "--content",
      cancelSpec,
      "--revision",
      "10",
      "--yes",
    ]);
    expect(legacyRes.exitCode, legacyRes.stdout).toBe(0);
    expect(legacyRes.response, legacyRes.stdout).toMatchObject({
      ok: true,
      transport: "http",
      data: {
        applied: false,
        noOp: true,
        baseRevision: 10,
        newRevision: 10,
        operationCount: 0,
        verified: true,
        verificationStatus: "verified",
        tableMergeChange: {
          noOp: true,
          droppedCellCount: 0,
          droppedCells: [],
          warnings: [],
        },
      },
    });
    expect(server.wsConnections).toHaveLength(0);
  });

  it("keep-top-left 丢弃含嵌套 p 子节点的纯文本 blockquote 或 code 单元格不误报 affectsOpaqueBlocks；但嵌套图片、公式或批注锚点时仍触发 OPAQUE_BLOCK_PROTECTED", async () => {
    const tableWithSafeAndOpaqueNestedBlocks: JsonMlElement = [
      "table",
      { uuid: "tbl-nested-block-opaque", colsWidth: [120, 120, 120] },
      [
        "tr",
        { uuid: "tr-nb-1" },
        buildLeafCell("tc-nb-1-1", "p-nb-1-1", "保留主格一"),
        [
          "tc",
          { uuid: "tc-nb-1-2", colSpan: 1, rowSpan: 1 },
          [
            "blockquote",
            { uuid: "bq-plain" },
            [
              "p",
              { uuid: "p-bq-plain" },
              ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, "纯文本引用"]],
            ],
          ],
        ],
        [
          "tc",
          { uuid: "tc-nb-1-3", colSpan: 1, rowSpan: 1 },
          [
            "code",
            { uuid: "code-plain", syntax: "ts" },
            [
              "p",
              { uuid: "p-code-plain" },
              ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, "const x = 1;"]],
            ],
          ],
        ],
      ],
      [
        "tr",
        { uuid: "tr-nb-2" },
        buildLeafCell("tc-nb-2-1", "p-nb-2-1", "保留主格二"),
        [
          "tc",
          { uuid: "tc-nb-2-2", colSpan: 1, rowSpan: 1 },
          [
            "blockquote",
            { uuid: "bq-with-img" },
            [
              "p",
              { uuid: "p-bq-img" },
              ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, ""]],
              [
                "img",
                {
                  uuid: "img-nested-1",
                  name: "demo.png",
                  size: 128,
                  width: 100,
                  height: 60,
                  src: "https://example.invalid/demo.png",
                  extraData: {
                    resourceId: "res-1",
                    metaData: {
                      size: 128,
                      originWidth: 100,
                      originHeight: 60,
                      format: "png",
                      ratio: 1,
                    },
                  },
                },
                ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, ""]],
              ],
              ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, ""]],
            ],
          ],
        ],
        [
          "tc",
          { uuid: "tc-nb-2-3", colSpan: 1, rowSpan: 1 },
          [
            "blockquote",
            { uuid: "bq-with-comment" },
            [
              "p",
              { uuid: "p-bq-comment", commentIds: ["comment-1"] },
              ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, "带批注引用"]],
            ],
          ],
        ],
      ],
      [
        "tr",
        { uuid: "tr-nb-3" },
        buildLeafCell("tc-nb-3-1", "p-nb-3-1", "保留主格三"),
        [
          "tc",
          { uuid: "tc-nb-3-2", colSpan: 1, rowSpan: 1 },
          [
            "blockquote",
            { uuid: "bq-with-formula" },
            [
              "p",
              { uuid: "p-bq-formula" },
              ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, ""]],
              [
                "tag",
                { uuid: "tag-formula-1", tagType: "formula" },
                ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, "x^2"]],
              ],
              ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, ""]],
            ],
          ],
        ],
        buildLeafCell("tc-nb-3-3", "p-nb-3-3", ""),
      ],
    ];

    const { server, run } = await setupDoc([keepParagraph, tableWithSafeAndOpaqueNestedBlocks]);

    // 1. 第 1 行丢弃纯文本 blockquote + code：affectsOpaqueBlocks 应为 false，无需 --force 直接落盘
    const safeCommit = await run([
      "update",
      nodeId,
      "--mode",
      "table-merge",
      "--block-id",
      "tbl-nested-block-opaque",
      "--content",
      JSON.stringify({
        rules: [
          {
            action: "merge",
            range: { startRow: 1, endRow: 1, startColumn: 1, endColumn: 3 },
            contentPolicy: "keep-top-left",
          },
        ],
      }),
      "--revision",
      "10",
      "--yes",
    ]);
    expect(safeCommit.exitCode, safeCommit.stdout).toBe(0);
    expect(safeCommit.response, safeCommit.stdout).toMatchObject({
      ok: true,
      data: {
        applied: true,
        verified: true,
        riskSummary: {
          level: "low",
          affectsOpaqueBlocks: false,
          affectedOpaqueBlocks: [],
        },
        tableMergeChange: {
          droppedCellCount: 2,
          droppedCells: [
            expect.objectContaining({ row: 1, column: 2, hasOpaqueContent: false }),
            expect.objectContaining({ row: 1, column: 3, hasOpaqueContent: false }),
          ],
        },
      },
    });
    expect(submittedDeltas(server)).toHaveLength(1);

    // 2. 第 2 行 blockquote 内含图片与批注锚点：未传 --force 时阻断 OPAQUE_BLOCK_PROTECTED
    server.clearWsConnections();
    const blockedImgAndComment = await run([
      "update",
      nodeId,
      "--mode",
      "table-merge",
      "--block-id",
      "tbl-nested-block-opaque",
      "--content",
      JSON.stringify({
        rules: [
          {
            action: "merge",
            range: { startRow: 2, endRow: 2, startColumn: 1, endColumn: 3 },
            contentPolicy: "keep-top-left",
          },
        ],
      }),
      "--revision",
      "11",
      "--yes",
    ]);
    expect(blockedImgAndComment.exitCode).not.toBe(0);
    expect(blockedImgAndComment.response, blockedImgAndComment.stdout).toMatchObject({
      ok: false,
      errorCode: "OPAQUE_BLOCK_PROTECTED",
      details: {
        droppedCells: [
          expect.objectContaining({ row: 2, column: 2, hasOpaqueContent: true, opaqueTypes: ["img"] }),
          expect.objectContaining({ row: 2, column: 3, hasOpaqueContent: true, opaqueTypes: ["comment"] }),
        ],
      },
    });
    expect(server.wsConnections).toHaveLength(0);

    // 3. 第 3 行 blockquote 内含公式：同样触发 OPAQUE_BLOCK_PROTECTED
    const blockedFormula = await run([
      "update",
      nodeId,
      "--mode",
      "table-merge",
      "--block-id",
      "tbl-nested-block-opaque",
      "--content",
      JSON.stringify({
        rules: [
          {
            action: "merge",
            range: { startRow: 3, endRow: 3, startColumn: 1, endColumn: 2 },
            contentPolicy: "keep-top-left",
          },
        ],
      }),
      "--revision",
      "11",
      "--yes",
    ]);
    expect(blockedFormula.exitCode).not.toBe(0);
    expect(blockedFormula.response, blockedFormula.stdout).toMatchObject({
      ok: false,
      errorCode: "OPAQUE_BLOCK_PROTECTED",
      details: {
        droppedCells: [
          expect.objectContaining({ row: 3, column: 2, hasOpaqueContent: true, opaqueTypes: ["formula"] }),
        ],
      },
    });
    expect(server.wsConnections).toHaveLength(0);
  });
});
