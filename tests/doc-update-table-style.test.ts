import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { JsonMlElement } from "../src/adapters/types.js";
import { runCli, type CliDependencies } from "../src/cli/run-cli.js";
import tableStyleFixture from "./fixtures/adoc-table-style-compaction.json";
import { validateAdocBlocksSchema } from "./helpers/adoc-jsonml-validator.js";
import { buildAdocPackage } from "./helpers/fake-alidocs-http.js";
import type { FakeAlidocsServer } from "./helpers/fake-alidocs-server.js";
import { createTestServerHarness } from "./helpers/test-env.js";

const harness = createTestServerHarness({
  tempDirPrefix: "dtdoc-table-style-test-",
  cookieHeader: "doc_atoken=TABLE_STYLE_COOKIE_SECRET; XSRF-TOKEN=TABLE_STYLE_XSRF_SECRET",
});
afterEach(() => harness.cleanup());

const nodeId = "nodeTableStyle01";
const simpleTableId = "tbl-simple-1";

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

function buildSimpleTable(): JsonMlElement {
  return [
    "table",
    { uuid: simpleTableId, colsWidth: [160, 180, 160] },
    [
      "tr",
      { uuid: "tr-1" },
      buildLeafCell("tc-1-1", "p-1-1", "模块", {}, { bold: true }),
      buildLeafCell("tc-1-2", "p-1-2", "负责人", {}, { bold: true }),
      buildLeafCell("tc-1-3", "p-1-3", "状态", {}, { bold: true }),
    ],
    [
      "tr",
      { uuid: "tr-2" },
      buildLeafCell("tc-2-1", "p-2-1", "鉴权服务"),
      buildLeafCell("tc-2-2", "p-2-2", "张三"),
      buildLeafCell("tc-2-3", "p-2-3", "进行中"),
    ],
    [
      "tr",
      { uuid: "tr-3" },
      buildLeafCell("tc-3-1", "p-3-1", "通知网关"),
      buildLeafCell("tc-3-2", "p-3-2", "李四"),
      buildLeafCell("tc-3-3", "p-3-3", "已完成"),
    ],
  ];
}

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
  blocks: JsonMlElement[] = [keepParagraph, buildSimpleTable()],
  options: {
    baseVersion?: number;
    packageOptions?: Parameters<typeof buildAdocPackage>[1];
  } = {},
) {
  const server = await harness.startServer();
  server.setDocument({
    nodeId,
    title: "表格着色测试文档",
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

describe("doc update --mode table-style 单元格底色原地着色与安全写回 (#52)", () => {
  it("支持简单表格单格设置底色（自动升格保留块）与清除底色（回归普通简单表格），并生成规范 t=9 pr.data 增量", async () => {
    const { server, run, readJson } = await setupDoc();
    const setBlueRules = JSON.stringify({
      rules: [{ cell: { row: 1, column: 1 }, background: "blue" }],
    });

    // 1. 写前 --dry-run 预检：零 WS 建连，输出受影响单元格明细与预期指纹
    const preview = await run([
      "update",
      nodeId,
      "--mode",
      "table-style",
      "--block-id",
      simpleTableId,
      "--content",
      setBlueRules,
      "--dry-run",
    ]);
    expect(preview.exitCode, preview.stdout).toBe(0);
    expect(preview.response, preview.stdout).toMatchObject({
      ok: true,
      transport: "http",
      data: {
        mode: "table-style",
        dryRun: true,
        applied: false,
        noOp: false,
        baseRevision: 10,
        operationCount: 1,
        riskSummary: { affectsOpaqueBlocks: false },
        tableStyleChange: {
          blockId: simpleTableId,
          rowCount: 3,
          columnCount: 3,
          ruleCount: 1,
          targetedCellCount: 1,
          changedCellCount: 1,
          noOp: false,
          affectedCells: [
            {
              row: 1,
              column: 1,
              rowSpan: 1,
              colSpan: 1,
              cellId: "tc-1-1",
              textPreview: "模块",
              beforeBackground: null,
              afterBackground: "#E8F2FE",
            },
          ],
          expectedContentFingerprint: expect.stringMatching(/^[a-f0-9]{64}$/),
        },
      },
    });
    expect(server.wsConnections).toHaveLength(0);

    // 2. 提交写入：原生 WS 发送 t=9 pr.data.fill，写后压缩回读返回 verified
    const written = await run([
      "update",
      nodeId,
      "--mode",
      "table-style",
      "--block-id",
      simpleTableId,
      "--content",
      setBlueRules,
      "--revision",
      "10",
      "--yes",
    ]);
    expect(written.exitCode, written.stdout).toBe(0);
    expect(written.response, written.stdout).toMatchObject({
      ok: true,
      transport: "ws",
      data: {
        mode: "table-style",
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

    const deltas = submittedDeltas(server);
    expect(deltas).toHaveLength(1);
    const ops = JSON.parse(deltas[0]!.operations) as Array<{ value: unknown }>;
    expect(ops.map((item) => item.value)).toEqual([
      {
        t: 9,
        p: [1, 0, 0],
        pr: { data: { uuid: "tc-1-1", colSpan: 1, rowSpan: 1, fill: "#E8F2FE" } },
        ppr: {
          data: { uuid: "tc-1-1", colSpan: 1, rowSpan: 1 },
          type: "table-cell",
        },
        v: 1,
        rt: "body",
      },
    ]);

    // 3. 回读：自动升格为带「自定义着色」摘要的保留块，并通过离线 JSONML Schema 校验
    const afterSetRaw = await readJson();
    expect(afterSetRaw.exitCode).toBe(0);
    if (!afterSetRaw.response.ok) throw new Error(afterSetRaw.stdout);
    const rawBlocks = (afterSetRaw.response.data.blocks as Array<{ raw: JsonMlElement }>).map(
      (b) => b.raw,
    );
    expect(validateAdocBlocksSchema(rawBlocks)).toEqual([]);

    const afterSet = await readJson(["--omit-raw"]);
    expect(afterSet.response, afterSet.stdout).toMatchObject({
      ok: true,
      data: {
        revision: 11,
        blocks: [
          { blockId: "p-untouched", opaque: false },
          {
            blockId: simpleTableId,
            type: "table",
            opaque: true,
            opaqueSubtype: "complex_table",
            opaqueSummary: expect.stringContaining("自定义着色"),
            table: {
              rowCount: 3,
              columnCount: 3,
              cells: expect.arrayContaining([
                expect.objectContaining({
                  row: 1,
                  column: 1,
                  background: "#E8F2FE",
                }),
              ]),
            },
          },
        ],
      },
    });

    // 4. 显式清除底色（"none"）：省略 pr.data.fill，回读自动回归普通简单表格
    const clearRules = JSON.stringify({
      rules: [{ cell: { row: 1, column: 1 }, background: "none" }],
    });
    const cleared = await run([
      "update",
      nodeId,
      "--mode",
      "table-style",
      "--block-id",
      simpleTableId,
      "--content",
      clearRules,
      "--revision",
      "11",
      "--yes",
    ]);
    expect(cleared.exitCode, cleared.stdout).toBe(0);
    expect(cleared.response, cleared.stdout).toMatchObject({
      ok: true,
      data: {
        applied: true,
        newRevision: 12,
        verified: true,
        verificationStatus: "verified",
        tableStyleChange: {
          affectedCells: [
            {
              row: 1,
              column: 1,
              beforeBackground: "#E8F2FE",
              afterBackground: null,
            },
          ],
        },
      },
    });

    const clearDeltas = submittedDeltas(server);
    expect(clearDeltas).toHaveLength(2);
    const clearOps = JSON.parse(clearDeltas[1]!.operations) as Array<{ value: unknown }>;
    expect(clearOps.map((item) => item.value)).toEqual([
      {
        t: 9,
        p: [1, 0, 0],
        pr: { data: { uuid: "tc-1-1", colSpan: 1, rowSpan: 1 } },
        ppr: {
          data: { uuid: "tc-1-1", colSpan: 1, rowSpan: 1, fill: "#E8F2FE" },
          type: "table-cell",
        },
        v: 1,
        rt: "body",
      },
    ]);

    const afterClear = await readJson(["--omit-raw"]);
    expect(afterClear.response, afterClear.stdout).toMatchObject({
      ok: true,
      data: {
        revision: 12,
        blocks: [
          { blockId: "p-untouched", opaque: false },
          {
            blockId: simpleTableId,
            type: "table",
            opaque: false,
            table: {
              rowCount: 3,
              columnCount: 3,
              cells: expect.arrayContaining([
                expect.objectContaining({
                  row: 1,
                  column: 1,
                  background: null,
                }),
              ]),
            },
          },
        ],
      },
    });
  });

  it("支持整行、整列、矩形区间与多条规则按声明顺序原子合并，覆盖全部 7 种语义底色与任意 #RRGGBB", async () => {
    const { server, run, readJson } = await setupDoc();
    // 规则：
    // 1) 第 1 行表头设为 blue (#E8F2FE)
    // 2) 第 2~3 行、第 1~2 列矩形区间设为 gray (#F5F6F7)
    // 3) 第 3 列设为 green (#ECF9F0)（覆盖 (1,3) 为 green）
    // 4) 单格 (3,3) 设为小写任意十六进制 #e6f7ff（归一化为 #E6F7FF）
    // 5) 单格 (1,1) 显式清除为 "none"（净变化为无变化，不发出该格 op）
    const combinedRules = JSON.stringify({
      rules: [
        { row: 1, background: "blue" },
        {
          range: { startRow: 2, endRow: 3, startColumn: 1, endColumn: 2 },
          background: "gray",
        },
        { column: 3, background: "green" },
        { cell: { row: 3, column: 3 }, background: "#e6f7ff" },
        { cell: { row: 1, column: 1 }, background: "none" },
      ],
    });

    const res = await run([
      "update",
      nodeId,
      "--mode",
      "table-style",
      "--block-id",
      simpleTableId,
      "--content",
      combinedRules,
      "--revision",
      "10",
      "--yes",
    ]);
    expect(res.exitCode, res.stdout).toBe(0);
    expect(res.response, res.stdout).toMatchObject({
      ok: true,
      data: {
        applied: true,
        newRevision: 11,
        operationCount: 8,
        verified: true,
        verificationStatus: "verified",
        tableStyleChange: {
          ruleCount: 5,
          targetedCellCount: 9,
          changedCellCount: 8,
          noOp: false,
        },
      },
    });
    // 单次原子 WS 提交
    expect(submittedDeltas(server)).toHaveLength(1);

    const after = await readJson(["--omit-raw"]);
    if (!after.response.ok) throw new Error(after.stdout);
    const tableMeta = (
      after.response.data.blocks as Array<{
        blockId: string;
        table: { cells: Array<{ row: number; column: number; background: string | null }> };
      }>
    ).find((b) => b.blockId === simpleTableId)!.table;

    expect(
      tableMeta.cells.map(({ row, column, background }) => ({ row, column, background })),
    ).toEqual([
      { row: 1, column: 1, background: null },
      { row: 1, column: 2, background: "#E8F2FE" },
      { row: 1, column: 3, background: "#ECF9F0" },
      { row: 2, column: 1, background: "#F5F6F7" },
      { row: 2, column: 2, background: "#F5F6F7" },
      { row: 2, column: 3, background: "#ECF9F0" },
      { row: 3, column: 1, background: "#F5F6F7" },
      { row: 3, column: 2, background: "#F5F6F7" },
      { row: 3, column: 3, background: "#E6F7FF" },
    ]);

    // 验证剩余 4 种语义底色（yellow / orange / red / purple）映射与 #50 原生色板一致
    const remainingSemantic = JSON.stringify({
      rules: [
        { cell: { row: 1, column: 1 }, background: "yellow" },
        { cell: { row: 1, column: 2 }, background: "orange" },
        { cell: { row: 2, column: 1 }, background: "red" },
        { cell: { row: 2, column: 2 }, background: "purple" },
      ],
    });
    const res2 = await run([
      "update",
      nodeId,
      "--mode",
      "table-style",
      "--block-id",
      simpleTableId,
      "--content",
      remainingSemantic,
      "--revision",
      "11",
      "--yes",
    ]);
    expect(res2.exitCode, res2.stdout).toBe(0);
    expect(res2.response, res2.stdout).toMatchObject({
      ok: true,
      data: {
        verified: true,
        tableStyleChange: {
          affectedCells: [
            {
              row: 1,
              column: 1,
              afterBackground: tableStyleFixture.nativePalettes.semanticMapping.yellow.background,
            },
            {
              row: 1,
              column: 2,
              afterBackground: tableStyleFixture.nativePalettes.semanticMapping.orange.background,
            },
            {
              row: 2,
              column: 1,
              afterBackground: tableStyleFixture.nativePalettes.semanticMapping.red.background,
            },
            {
              row: 2,
              column: 2,
              afterBackground: tableStyleFixture.nativePalettes.semanticMapping.purple.background,
            },
          ],
        },
      },
    });
  });

  it("支持 --content-file 与标准输入（stdin）传入声明式 JSON 规则", async () => {
    const { run } = await setupDoc();
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dtdoc-ts-rules-"));
    const rulesFile = path.join(tmpDir, "rules.json");
    try {
      fs.writeFileSync(
        rulesFile,
        JSON.stringify({ rules: [{ row: 2, background: "gray" }] }),
        "utf8",
      );

      const fromFile = await run([
        "update",
        nodeId,
        "--mode",
        "table-style",
        "--block-id",
        simpleTableId,
        "--content-file",
        rulesFile,
        "--revision",
        "10",
        "--yes",
      ]);
      expect(fromFile.exitCode, fromFile.stdout).toBe(0);
      expect(fromFile.response, fromFile.stdout).toMatchObject({
        ok: true,
        data: { applied: true, newRevision: 11, verified: true, operationCount: 3 },
      });

      const fromStdin = await run(
        [
          "update",
          nodeId,
          "--mode",
          "table-style",
          "--block-id",
          simpleTableId,
          "--revision",
          "11",
          "--yes",
        ],
        {
          stdin: JSON.stringify([{ cell: { row: 2, column: 1 }, background: "yellow" }]),
        },
      );
      expect(fromStdin.exitCode, fromStdin.stdout).toBe(0);
      expect(fromStdin.response, fromStdin.stdout).toMatchObject({
        ok: true,
        data: {
          applied: true,
          newRevision: 12,
          verified: true,
          tableStyleChange: {
            affectedCells: [
              { row: 2, column: 1, beforeBackground: "#F5F6F7", afterBackground: "#FFF3CE" },
            ],
          },
        },
      });
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("合并单元格非左上角单格点选及行/列/区间部分横穿均在预检阻断并列出冲突坐标与跨度（零 WS 连接）", async () => {
    const complexTable = structuredClone(
      tableStyleFixture.complexTableAtomicStyling.before,
    ) as JsonMlElement;
    const { server, run } = await setupDoc([keepParagraph, complexTable], { baseVersion: 219 });
    const complexTableId = "sample-table-1";

    const conflictCases: Array<{ label: string; rule: Record<string, unknown>; field: string }> = [
      { label: "单格命中(1,2)", rule: { cell: { row: 1, column: 2 }, background: "gray" }, field: "rules[0].cell" },
      { label: "单格命中(2,1)", rule: { cell: { row: 2, column: 1 }, background: "gray" }, field: "rules[0].cell" },
      { label: "单格命中(2,2)", rule: { cell: { row: 2, column: 2 }, background: "gray" }, field: "rules[0].cell" },
      { label: "整行1部分横穿2x2合并格", rule: { row: 1, background: "gray" }, field: "rules[0].row" },
      { label: "整行2部分横穿2x2合并格", rule: { row: 2, background: "gray" }, field: "rules[0].row" },
      { label: "整列1部分横穿2x2合并格", rule: { column: 1, background: "gray" }, field: "rules[0].column" },
      { label: "整列2部分横穿2x2合并格", rule: { column: 2, background: "gray" }, field: "rules[0].column" },
      {
        label: "矩形区间部分横穿2x2合并格",
        rule: { range: { startRow: 1, endRow: 3, startColumn: 2, endColumn: 3 }, background: "gray" },
        field: "rules[0].range",
      },
    ];

    for (const testCase of conflictCases) {
      const res = await run([
        "update",
        nodeId,
        "--mode",
        "table-style",
        "--block-id",
        complexTableId,
        "--content",
        JSON.stringify({ rules: [testCase.rule] }),
        "--dry-run",
      ]);
      expect(res.response, `${testCase.label}: ${res.stdout}`).toMatchObject({
        ok: false,
        errorCode: "INVALID_ARGUMENT",
        message: expect.stringContaining("(1, 1)"),
        details: {
          field: testCase.field,
          conflictCells: [{ row: 1, column: 1, rowSpan: 2, colSpan: 2 }],
        },
      });
    }
    expect(server.wsConnections).toHaveLength(0);
  });

  it("对复杂保留块表格执行完整覆盖或左上角点选着色无需 --force，完整保留合并结构、列宽、富文本、锚点与插件部件", async () => {
    const complexTable = structuredClone(
      tableStyleFixture.complexTableAtomicStyling.before,
    ) as JsonMlElement;
    // 在复杂表格目标格 (1,1) 上额外挂接批注与脚注锚点，并在 (3,2) 放入遗留 bgcolor 验证清理
    const firstRow = complexTable[2] as JsonMlElement;
    const mergedTc = firstRow[2] as JsonMlElement;
    const firstP = mergedTc[2] as JsonMlElement;
    firstP.push([
      "span",
      { "data-type": "text" },
      [
        "span",
        {
          "data-type": "leaf",
          commentIds: { value: ["comment-anchor-1"] },
          refs: { value: ["footnote-anchor-1"] },
        },
        "锚点文本",
      ],
    ]);
    const thirdRow = complexTable[4] as JsonMlElement;
    const legacyBgTc = thirdRow[3] as JsonMlElement;
    (legacyBgTc[1] as Record<string, unknown>).bgcolor = "#D9EAD3";

    const formulaPartId = "sample-formula-part-1";
    const formulaPart = {
      id: formulaPartId,
      type: "application/x-alidocs-plugin-formula",
      version: 1,
      data: { formula: "E=mc^2" },
    };

    const { server, run, readJson } = await setupDoc([keepParagraph, complexTable], {
      baseVersion: 219,
      packageOptions: { extraParts: { [formulaPartId]: formulaPart } },
    });
    const complexTableId = "sample-table-1";

    // 1) range 完整覆盖 2x2 合并格 (1..2, 1..2) + 空单元格 (2,3) + 清除 (3,2) 遗留 bgcolor
    const rules = JSON.stringify({
      rules: [
        {
          range: { startRow: 1, endRow: 2, startColumn: 1, endColumn: 2 },
          background: "gray",
        },
        { cell: { row: 2, column: 3 }, background: "red" },
        { cell: { row: 3, column: 2 }, background: "none" },
      ],
    });

    // 不传 --force 直接 --yes 提交复杂保留块表格
    const written = await run([
      "update",
      nodeId,
      "--mode",
      "table-style",
      "--block-id",
      complexTableId,
      "--content",
      rules,
      "--revision",
      "219",
      "--yes",
    ]);
    expect(written.exitCode, written.stdout).toBe(0);
    expect(written.response, written.stdout).toMatchObject({
      ok: true,
      data: {
        applied: true,
        newRevision: 220,
        verified: true,
        verificationStatus: "verified",
        riskSummary: { affectsOpaqueBlocks: false },
        tableStyleChange: {
          changedCellCount: 3,
          affectedCells: [
            {
              row: 1,
              column: 1,
              rowSpan: 2,
              colSpan: 2,
              beforeBackground: null,
              afterBackground: "#F5F6F7",
            },
            {
              row: 2,
              column: 3,
              rowSpan: 1,
              colSpan: 1,
              beforeBackground: null,
              afterBackground: "#FEF3F3",
            },
            {
              row: 3,
              column: 2,
              rowSpan: 1,
              colSpan: 1,
              beforeBackground: "#D9EAD3",
              afterBackground: null,
            },
          ],
        },
      },
    });

    // 验证离线 Schema 及合并结构、未触及单元格 (3,3) 底色、富文本、批注/脚注锚点完整保留
    const afterRaw = await readJson();
    if (!afterRaw.response.ok) throw new Error(afterRaw.stdout);
    const blocks = afterRaw.response.data.blocks as Array<{
      blockId: string;
      raw: JsonMlElement;
      table?: { cells: Array<{ row: number; column: number; background: string | null }> };
    }>;
    expect(validateAdocBlocksSchema(blocks.map((b) => b.raw))).toEqual([]);

    const updatedTable = blocks[1]!.raw;
    expect((updatedTable[1] as Record<string, unknown>).colsWidth).toEqual(
      (complexTable[1] as Record<string, unknown>).colsWidth,
    );
    const updatedMergedTc = (updatedTable[2] as JsonMlElement)[2] as JsonMlElement;
    expect(updatedMergedTc[1]).toEqual({
      uuid: "sample-tc-1",
      colSpan: 2,
      rowSpan: 2,
      fill: "#F5F6F7",
    });
    // 目标格内全部富文本、多段落、公式、批注/脚注锚点原样保留
    expect(updatedMergedTc.slice(2)).toEqual(mergedTc.slice(2));
    // 遗留 bgcolor 被彻底移除
    const clearedLegacyTc = (updatedTable[4] as JsonMlElement)[3] as JsonMlElement;
    expect(clearedLegacyTc[1]).not.toHaveProperty("bgcolor");
    expect(clearedLegacyTc[1]).not.toHaveProperty("fill");
    // 未触及的 (3,3) 保持原底色 #FFF3CE
    expect(blocks[1]!.table!.cells).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ row: 3, column: 3, background: "#FFF3CE" }),
      ]),
    );

    // 2) 显式按合并单元格左上角坐标 (1,1) 单格改色同样合法生效
    const topLeftOnly = await run([
      "update",
      nodeId,
      "--mode",
      "table-style",
      "--block-id",
      complexTableId,
      "--content",
      JSON.stringify({ rules: [{ cell: { row: 1, column: 1 }, background: "blue" }] }),
      "--revision",
      "220",
      "--yes",
    ]);
    expect(topLeftOnly.exitCode, topLeftOnly.stdout).toBe(0);
    expect(topLeftOnly.response, topLeftOnly.stdout).toMatchObject({
      ok: true,
      data: {
        applied: true,
        newRevision: 221,
        verified: true,
        tableStyleChange: {
          affectedCells: [
            {
              row: 1,
              column: 1,
              rowSpan: 2,
              colSpan: 2,
              beforeBackground: "#F5F6F7",
              afterBackground: "#E8F2FE",
            },
          ],
        },
      },
    });

    // 同一复杂表格在 replace / delete / overwrite 下仍受保留块门禁保护（未传 --force 阻断）
    const wsBeforeGuards = server.wsConnections.length;
    for (const guardMode of ["replace", "delete", "overwrite"] as const) {
      const blocked = await run([
        "update",
        nodeId,
        "--mode",
        guardMode,
        "--yes",
        ...(guardMode === "overwrite" ? [] : ["--block-id", complexTableId]),
        ...(guardMode === "delete" ? [] : ["--content", "覆盖正文"]),
      ]);
      expect(blocked.response, blocked.stdout).toMatchObject({
        ok: false,
        errorCode:
          guardMode === "overwrite" ? "UNSUPPORTED_OVERWRITE_RISK" : "OPAQUE_BLOCK_PROTECTED",
      });
    }
    expect(server.wsConnections).toHaveLength(wsBeforeGuards);
  });

  it("写前 Fail-Fast 校验拒绝非法 CLI 参数与非法 JSON 规则并返回字段路径（零 HTTP 与零 WS）", async () => {
    const { server, run } = await setupDoc();
    const httpBefore = server.requests.length;
    const validContent = JSON.stringify({
      rules: [{ cell: { row: 1, column: 1 }, background: "blue" }],
    });

    // 1. CLI 参数限制：拒绝 --match / --row / --column / --start-block-id / --position / 未知快捷 flag / 缺失或非法 --block-id
    const invalidFlagCases: Array<{ label: string; args: string[] }> = [
      {
        label: "拒绝 --match",
        args: ["--block-id", simpleTableId, "--match", "模块", "--content", validContent],
      },
      {
        label: "拒绝 --row/--column",
        args: ["--block-id", simpleTableId, "--row", "1", "--column", "1", "--content", validContent],
      },
      {
        label: "拒绝 --start-block-id",
        args: ["--start-block-id", simpleTableId, "--end-block-id", simpleTableId, "--content", validContent],
      },
      {
        label: "拒绝 --position",
        args: ["--block-id", simpleTableId, "--position", "after", "--content", validContent],
      },
      {
        label: "拒绝未知快捷参数 --after-block-id",
        args: ["--block-id", simpleTableId, "--after-block-id", "x", "--content", validContent],
      },
      {
        label: "拒绝未知快捷参数 --background",
        args: ["--block-id", simpleTableId, "--background", "blue", "--content", validContent],
      },
      {
        label: "缺少 --block-id",
        args: ["--content", validContent],
      },
      {
        label: "逗号分隔多个 --block-id",
        args: ["--block-id", "a,b", "--content", validContent],
      },
    ];

    for (const testCase of invalidFlagCases) {
      const res = await run(["update", nodeId, "--mode", "table-style", ...testCase.args, "--dry-run"]);
      expect(res.response, `${testCase.label}: ${res.stdout}`).toMatchObject({
        ok: false,
        errorCode: "INVALID_ARGUMENT",
      });
    }

    // 2. 声明式 JSON 规则 Fail-Fast：携带 details.field，零 HTTP / 零 WS
    const invalidJsonCases: Array<{ label: string; content: string; expectedField: string }> = [
      { label: "空内容", content: "   ", expectedField: "rules" },
      { label: "非法 JSON", content: "{bad json", expectedField: "rules" },
      { label: "空 rules 数组", content: JSON.stringify({ rules: [] }), expectedField: "rules" },
      { label: "顶层未知字段", content: JSON.stringify({ rules: [], extra: 1 }), expectedField: "extra" },
      { label: "规则缺少目标字段", content: JSON.stringify({ rules: [{ background: "blue" }] }), expectedField: "rules[0]" },
      {
        label: "互斥目标字段 cell + row",
        content: JSON.stringify({ rules: [{ cell: { row: 1, column: 1 }, row: 1, background: "blue" }] }),
        expectedField: "rules[0]",
      },
      {
        label: "互斥目标字段 row + column",
        content: JSON.stringify({ rules: [{ row: 1, column: 1, background: "blue" }] }),
        expectedField: "rules[0]",
      },
      {
        label: "缺省颜色字段",
        content: JSON.stringify({ rules: [{ row: 1 }] }),
        expectedField: "rules[0]",
      },
      {
        label: "未知字段 borderColor",
        content: JSON.stringify({ rules: [{ row: 1, borderColor: "#000000" }] }),
        expectedField: "rules[0].borderColor",
      },
      {
        label: "非法颜色值 null",
        content: JSON.stringify({ rules: [{ row: 1, background: null }] }),
        expectedField: "rules[0].background",
      },
      {
        label: "非法颜色名 pink",
        content: JSON.stringify({ rules: [{ row: 1, background: "pink" }] }),
        expectedField: "rules[0].background",
      },
      {
        label: "非法短十六进制 #fff",
        content: JSON.stringify({ rules: [{ row: 1, background: "#fff" }] }),
        expectedField: "rules[0].background",
      },
      {
        label: "非正整数行号 0",
        content: JSON.stringify({ rules: [{ row: 0, background: "gray" }] }),
        expectedField: "rules[0].row",
      },
      {
        label: "小数列号 1.5",
        content: JSON.stringify({ rules: [{ column: 1.5, background: "gray" }] }),
        expectedField: "rules[0].column",
      },
      {
        label: "倒置区间 startRow > endRow",
        content: JSON.stringify({
          rules: [
            { range: { startRow: 3, endRow: 1, startColumn: 1, endColumn: 2 }, background: "gray" },
          ],
        }),
        expectedField: "rules[0].range",
      },
      {
        label: "倒置区间 startColumn > endColumn",
        content: JSON.stringify({
          rules: [
            { range: { startRow: 1, endRow: 2, startColumn: 3, endColumn: 1 }, background: "gray" },
          ],
        }),
        expectedField: "rules[0].range",
      },
    ];

    for (const testCase of invalidJsonCases) {
      const res = await run([
        "update",
        nodeId,
        "--mode",
        "table-style",
        "--block-id",
        simpleTableId,
        "--content",
        testCase.content,
        "--dry-run",
      ]);
      expect(res.response, `${testCase.label}: ${res.stdout}`).toMatchObject({
        ok: false,
        errorCode: "INVALID_ARGUMENT",
        details: { field: testCase.expectedField },
      });
    }

    expect(server.requests.length).toBe(httpBefore);
    expect(server.wsConnections).toHaveLength(0);
  });

  it("读后预检拒绝非表格块、分栏布局（sr:true）、越界行列、修订冲突与未传 --yes（零 WS 连接）", async () => {
    const columnsBlock: JsonMlElement = [
      "table",
      { uuid: "tbl-columns", sr: true, colsWidth: [300, 300] },
      [
        "tr",
        { uuid: "tr-col-1" },
        buildLeafCell("tc-col-1", "p-col-1", "左栏"),
        buildLeafCell("tc-col-2", "p-col-2", "右栏"),
      ],
    ];
    const { server, run } = await setupDoc([keepParagraph, buildSimpleTable(), columnsBlock], {
      baseVersion: 10,
    });
    const blueCell = JSON.stringify({
      rules: [{ cell: { row: 1, column: 1 }, background: "blue" }],
    });

    // 非表格块
    const nonTable = await run([
      "update",
      nodeId,
      "--mode",
      "table-style",
      "--block-id",
      "p-untouched",
      "--content",
      blueCell,
      "--dry-run",
    ]);
    expect(nonTable.response, nonTable.stdout).toMatchObject({
      ok: false,
      errorCode: "INVALID_ARGUMENT",
      details: { field: "blockId" },
    });

    // 分栏布局 sr: true
    const columnsRes = await run([
      "update",
      nodeId,
      "--mode",
      "table-style",
      "--block-id",
      "tbl-columns",
      "--content",
      blueCell,
      "--dry-run",
    ]);
    expect(columnsRes.response, columnsRes.stdout).toMatchObject({
      ok: false,
      errorCode: "INVALID_ARGUMENT",
      message: expect.stringContaining("分栏布局"),
    });

    // 块不存在
    const missingBlock = await run([
      "update",
      nodeId,
      "--mode",
      "table-style",
      "--block-id",
      "tbl-missing",
      "--content",
      blueCell,
      "--dry-run",
    ]);
    expect(missingBlock.response, missingBlock.stdout).toMatchObject({
      ok: false,
      errorCode: "TARGET_NOT_FOUND",
    });

    // 越界行列
    const outOfBoundsCases = [
      { rule: { cell: { row: 4, column: 1 }, background: "blue" }, field: "rules[0].cell.row" },
      { rule: { cell: { row: 1, column: 4 }, background: "blue" }, field: "rules[0].cell.column" },
      { rule: { row: 4, background: "blue" }, field: "rules[0].row" },
      { rule: { column: 4, background: "blue" }, field: "rules[0].column" },
      {
        rule: { range: { startRow: 1, endRow: 4, startColumn: 1, endColumn: 2 }, background: "blue" },
        field: "rules[0].range.endRow",
      },
      {
        rule: { range: { startRow: 1, endRow: 2, startColumn: 1, endColumn: 4 }, background: "blue" },
        field: "rules[0].range.endColumn",
      },
    ];
    for (const item of outOfBoundsCases) {
      const res = await run([
        "update",
        nodeId,
        "--mode",
        "table-style",
        "--block-id",
        simpleTableId,
        "--content",
        JSON.stringify({ rules: [item.rule] }),
        "--dry-run",
      ]);
      expect(res.response, res.stdout).toMatchObject({
        ok: false,
        errorCode: "INVALID_ARGUMENT",
        details: { field: item.field, rowCount: 3, columnCount: 3 },
      });
    }

    // 修订版本冲突（即使携带 --force 也不可绕过）
    const conflict = await run([
      "update",
      nodeId,
      "--mode",
      "table-style",
      "--block-id",
      simpleTableId,
      "--content",
      blueCell,
      "--revision",
      "9",
      "--force",
      "--yes",
    ]);
    expect(conflict.response, conflict.stdout).toMatchObject({
      ok: false,
      errorCode: "REVISION_CONFLICT",
      details: { expectedRevision: 9, currentRevision: 10 },
    });

    // 未传 --yes 拒绝写入
    const unconfirmed = await run([
      "update",
      nodeId,
      "--mode",
      "table-style",
      "--block-id",
      simpleTableId,
      "--content",
      blueCell,
      "--revision",
      "10",
    ]);
    expect(unconfirmed.response, unconfirmed.stdout).toMatchObject({
      ok: false,
      errorCode: "CONFIRMATION_REQUIRED",
      details: {
        tableStyleChange: {
          blockId: simpleTableId,
          changedCellCount: 1,
        },
      },
    });

    expect(server.wsConnections).toHaveLength(0);
  });

  it("目标单元格底色已与期望一致时短路返回 no-op（applied: false, noOp: true，零 WS 连接且修订版本不变）", async () => {
    const preColoredTable: JsonMlElement = [
      "table",
      { uuid: simpleTableId, colsWidth: [160, 160] },
      [
        "tr",
        { uuid: "tr-1" },
        buildLeafCell("tc-1-1", "p-1-1", "已蓝底", { fill: "#E8F2FE" }),
        buildLeafCell("tc-1-2", "p-1-2", "网页已清色", { fill: null }),
      ],
    ];
    const { server, run, readJson } = await setupDoc([keepParagraph, preColoredTable], {
      baseVersion: 15,
    });

    const noOpRules = JSON.stringify({
      rules: [
        { cell: { row: 1, column: 1 }, background: "blue" },
        { cell: { row: 1, column: 2 }, background: "none" },
      ],
    });

    const dryRunRes = await run([
      "update",
      nodeId,
      "--mode",
      "table-style",
      "--block-id",
      simpleTableId,
      "--content",
      noOpRules,
      "--dry-run",
    ]);
    expect(dryRunRes.exitCode, dryRunRes.stdout).toBe(0);
    expect(dryRunRes.response, dryRunRes.stdout).toMatchObject({
      ok: true,
      transport: "http",
      data: {
        dryRun: true,
        applied: false,
        noOp: true,
        baseRevision: 15,
        operationCount: 0,
        tableStyleChange: {
          targetedCellCount: 2,
          changedCellCount: 0,
          noOp: true,
          affectedCells: [],
        },
      },
    });

    const commitRes = await run([
      "update",
      nodeId,
      "--mode",
      "table-style",
      "--block-id",
      simpleTableId,
      "--content",
      noOpRules,
      "--revision",
      "15",
      "--yes",
    ]);
    expect(commitRes.exitCode, commitRes.stdout).toBe(0);
    expect(commitRes.response, commitRes.stdout).toMatchObject({
      ok: true,
      transport: "http",
      data: {
        dryRun: false,
        applied: false,
        noOp: true,
        baseRevision: 15,
        newRevision: 15,
        operationCount: 0,
        verified: true,
        verificationStatus: "verified",
      },
    });
    expect(server.wsConnections).toHaveLength(0);

    const afterRead = await readJson(["--omit-raw"]);
    expect(afterRead.response).toMatchObject({ ok: true, data: { revision: 15 } });
  });

  it("三态写后核验：快照未压缩返回已提交待核验（pending），随后压缩回读与预期指纹一致", async () => {
    const { server, run, readJson } = await setupDoc();
    server.setWsBehavior({ kind: "ack_pending_compaction" });
    const blueRules = JSON.stringify({
      rules: [{ cell: { row: 1, column: 1 }, background: "blue" }],
    });

    const pendingRes = await run([
      "update",
      nodeId,
      "--mode",
      "table-style",
      "--block-id",
      simpleTableId,
      "--content",
      blueRules,
      "--revision",
      "10",
      "--yes",
    ]);
    expect(pendingRes.exitCode, pendingRes.stdout).toBe(0);
    expect(pendingRes.response, pendingRes.stdout).toMatchObject({
      ok: true,
      transport: "ws",
      data: {
        applied: true,
        ackVersion: 11,
        verified: false,
        verificationStatus: "pending",
        message: expect.stringContaining("已提交，待核验"),
        verification: {
          snapshotCompacted: false,
          readBackBaseVersion: 10,
          readBackAppliedDeltaCount: 1,
        },
        tableStyleChange: {
          expectedContentFingerprint: expect.stringMatching(/^[a-f0-9]{64}$/),
        },
      },
    });
    if (!pendingRes.response.ok) throw new Error(pendingRes.stdout);
    const expectedFingerprint = (
      pendingRes.response.data.tableStyleChange as { expectedContentFingerprint: string }
    ).expectedContentFingerprint;

    // 压缩前纯 HTTP 回读：delta-folder 正确展平未压缩 t=9 pr.data，且 appliedDeltaCount 为 1
    const uncompactedRead = await readJson(["--omit-raw"]);
    expect(uncompactedRead.response, uncompactedRead.stdout).toMatchObject({
      ok: true,
      data: {
        revision: 11,
        baseVersion: 10,
        appliedDeltaCount: 1,
        blocks: [
          { blockId: "p-untouched" },
          {
            blockId: simpleTableId,
            table: {
              cells: expect.arrayContaining([
                expect.objectContaining({ row: 1, column: 1, background: "#E8F2FE" }),
              ]),
            },
          },
        ],
      },
    });

    // 模拟服务端随后完成快照压缩，纯 HTTP 回读确认指纹一致且未重复提交
    const expectedTable = buildSimpleTable();
    ((expectedTable[2] as JsonMlElement)[2] as JsonMlElement)[1] = {
      uuid: "tc-1-1",
      colSpan: 1,
      rowSpan: 1,
      fill: "#E8F2FE",
    };
    server.setDocument({
      nodeId,
      title: "表格着色测试文档",
      baseVersion: 11,
      packageContent: buildAdocPackage([keepParagraph, expectedTable]),
    });

    const compactedRead = await readJson(["--omit-raw"]);
    expect(compactedRead.response, compactedRead.stdout).toMatchObject({
      ok: true,
      data: {
        revision: 11,
        baseVersion: 11,
        appliedDeltaCount: 0,
        contentFingerprint: expectedFingerprint,
      },
    });
    expect(server.wsConnections).toHaveLength(1);
  });

  it("三态写后核验：压缩快照丢失目标底色或篡改非目标块/插件部件时返回核验失败（WRITE_VERIFICATION_FAILED）", async () => {
    const formulaPartId = "formula-part-verify";
    const { server, run } = await setupDoc([keepParagraph, buildSimpleTable()], {
      baseVersion: 10,
      packageOptions: {
        extraParts: {
          [formulaPartId]: {
            id: formulaPartId,
            type: "application/x-alidocs-plugin-formula",
            version: 1,
            data: { formula: "a+b" },
          },
        },
      },
    });
    const blueRules = JSON.stringify({
      rules: [{ cell: { row: 1, column: 1 }, background: "blue" }],
    });

    // 场景 A：服务端压缩时静默丢弃了目标单元格 fill
    server.setWsBehavior({
      kind: "ack_mutate_persisted_document",
      mutateDocument({ body }) {
        const table = body[3] as JsonMlElement;
        const firstTc = (table[2] as JsonMlElement)[2] as JsonMlElement;
        delete (firstTc[1] as Record<string, unknown>).fill;
      },
    });
    const droppedFill = await run([
      "update",
      nodeId,
      "--mode",
      "table-style",
      "--block-id",
      simpleTableId,
      "--content",
      blueRules,
      "--revision",
      "10",
      "--yes",
    ]);
    expect(droppedFill.exitCode).toBe(6);
    expect(droppedFill.response, droppedFill.stdout).toMatchObject({
      ok: false,
      errorCode: "WRITE_VERIFICATION_FAILED",
      details: {
        snapshotCompacted: true,
        reasons: expect.arrayContaining([expect.stringContaining("回读底色不匹配")]),
      },
    });

    // 场景 B：目标格底色正确，但服务端篡改了无关插件部件
    server.setWsBehavior({
      kind: "ack_mutate_persisted_document",
      mutateDocument({ parts }) {
        parts[formulaPartId]!.data = { formula: "tampered" };
      },
    });
    const tamperedPart = await run([
      "update",
      nodeId,
      "--mode",
      "table-style",
      "--block-id",
      simpleTableId,
      "--content",
      blueRules,
      "--revision",
      "11",
      "--yes",
    ]);
    expect(tamperedPart.exitCode).toBe(6);
    expect(tamperedPart.response, tamperedPart.stdout).toMatchObject({
      ok: false,
      errorCode: "WRITE_VERIFICATION_FAILED",
      details: {
        snapshotCompacted: true,
        reasons: expect.arrayContaining([expect.stringContaining(formulaPartId)]),
      },
    });
  });

  it("WebSocket 持久化后断连返回 submissionStatus=unknown 并引导先回读", async () => {
    const { server, run } = await setupDoc();
    server.setWsBehavior({ kind: "persist_then_disconnect" });
    const res = await run([
      "update",
      nodeId,
      "--mode",
      "table-style",
      "--block-id",
      simpleTableId,
      "--content",
      JSON.stringify({ rules: [{ cell: { row: 1, column: 1 }, background: "blue" }] }),
      "--revision",
      "10",
      "--yes",
    ]);
    expect(res.response, res.stdout).toMatchObject({
      ok: false,
      message: expect.stringContaining("提交结果不明确"),
      details: {
        submissionStatus: "unknown",
        mode: "table-style",
        tableStyleChange: {
          blockId: simpleTableId,
          expectedContentFingerprint: expect.stringMatching(/^[a-f0-9]{64}$/),
        },
      },
    });
  });

  it("CLI 帮助列出 table-style 更新模式与规则契约", async () => {
    const res = await runCli(["doc", "update", "--help"]);
    expect(res.exitCode).toBe(0);
    expect(res.response, res.stdout).toMatchObject({
      ok: true,
      data: {
        modes: expect.arrayContaining(["table-style"]),
        description: expect.stringContaining("table-style"),
      },
    });
  });
});
