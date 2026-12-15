import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { JsonMlElement } from "../src/adapters/types.js";
import { CliError } from "../src/cli/errors.js";
import { runCli, type CliDependencies } from "../src/cli/run-cli.js";
import { resolveRuntimeConfig } from "../src/config/runtime.js";
import { executeDocumentUpdate } from "../src/doc/update-pipeline.js";
import { SecretRedactor } from "../src/security/redaction.js";
import { DingTalkHttpClient } from "../src/transport/http-client.js";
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

  it("CLI 帮助列出 table-style 更新模式、双维度着色示例与 doc read 表格元数据说明", async () => {
    const updateHelp = await runCli(["doc", "update", "--help"]);
    expect(updateHelp.exitCode).toBe(0);
    expect(updateHelp.response, updateHelp.stdout).toMatchObject({
      ok: true,
      data: {
        modes: expect.arrayContaining(["table-style"]),
        description: expect.stringContaining("textColor"),
        flags: expect.arrayContaining([
          expect.objectContaining({
            flag: "--revision <rev>",
            description: expect.stringMatching(/inline.*table-style.*必填/),
          }),
        ]),
        examples: expect.arrayContaining([
          expect.stringContaining('"background":"gray","textColor":"gray"'),
          expect.stringContaining('"background":"none","textColor":"none"'),
        ]),
      },
    });

    const readHelp = await runCli(["doc", "read", "--help"]);
    expect(readHelp.exitCode).toBe(0);
    expect(readHelp.response, readHelp.stdout).toMatchObject({
      ok: true,
      data: {
        description: expect.stringContaining("table 元数据"),
      },
    });
  });
});

describe("doc update --mode table-style 单元格文字颜色、富文本保真与边界处理 (#53)", () => {
  it("支持 7 组语义前景色与任意 #RRGGBB 设置/覆盖/清除文字颜色，纯文字着色自动升格保留块且清色后回归简单表格", async () => {
    const { server, run, readJson } = await setupDoc();

    // 1. Fail-Fast 校验非法 textColor 字段并返回准确字段路径（零 HTTP 与零 WS）
    const httpBefore = server.requests.length;
    for (const [label, content, expectedField] of [
      ["非法语义色名", JSON.stringify({ rules: [{ row: 1, textColor: "cyan" }] }), "rules[0].textColor"],
      ["非法短十六进制", JSON.stringify({ rules: [{ row: 1, textColor: "#abc" }] }), "rules[0].textColor"],
      ["空字符串", JSON.stringify({ rules: [{ row: 1, textColor: "  " }] }), "rules[0].textColor"],
      ["null 值", JSON.stringify({ rules: [{ row: 1, textColor: null }] }), "rules[0].textColor"],
    ] as const) {
      const bad = await run([
        "update",
        nodeId,
        "--mode",
        "table-style",
        "--block-id",
        simpleTableId,
        "--content",
        content,
        "--dry-run",
      ]);
      expect(bad.response, `${label}: ${bad.stdout}`).toMatchObject({
        ok: false,
        errorCode: "INVALID_ARGUMENT",
        details: { field: expectedField },
      });
    }
    expect(server.requests.length).toBe(httpBefore);
    expect(server.wsConnections).toHaveLength(0);

    // 2. 仅设置 textColor（使用 7 组语义前景色 + 小写任意 #RRGGBB）：预检 -> 提交 -> 升格保留块
    const semanticAndHexRules = JSON.stringify({
      rules: [
        { cell: { row: 1, column: 1 }, textColor: "gray" },
        { cell: { row: 1, column: 2 }, textColor: "blue" },
        { cell: { row: 1, column: 3 }, textColor: "green" },
        { cell: { row: 2, column: 1 }, textColor: "yellow" },
        { cell: { row: 2, column: 2 }, textColor: "orange" },
        { cell: { row: 2, column: 3 }, textColor: "red" },
        { cell: { row: 3, column: 1 }, textColor: "purple" },
        { cell: { row: 3, column: 2 }, textColor: "#1234ab" },
      ],
    });

    const dryRun = await run([
      "update",
      nodeId,
      "--mode",
      "table-style",
      "--block-id",
      simpleTableId,
      "--content",
      semanticAndHexRules,
      "--dry-run",
    ]);
    expect(dryRun.exitCode, dryRun.stdout).toBe(0);
    expect(dryRun.response, dryRun.stdout).toMatchObject({
      ok: true,
      transport: "http",
      data: {
        dryRun: true,
        noOp: false,
        operationCount: 8,
        riskSummary: { affectsOpaqueBlocks: false },
        tableStyleChange: {
          targetedCellCount: 8,
          changedCellCount: 8,
          skippedTextColorCellCount: 0,
          affectedCells: [
            expect.objectContaining({
              row: 1,
              column: 1,
              beforeTextColor: null,
              afterTextColor: "#646568",
              before: expect.objectContaining({ textColor: null, textColors: [], hasMixedTextColors: false }),
              after: expect.objectContaining({ textColor: "#646568", textColors: ["#646568"], hasMixedTextColors: false }),
            }),
            expect.objectContaining({ row: 1, column: 2, afterTextColor: "#1564DC" }),
            expect.objectContaining({ row: 1, column: 3, afterTextColor: "#0F7B6C" }),
            expect.objectContaining({ row: 2, column: 1, afterTextColor: "#7F6100" }),
            expect.objectContaining({ row: 2, column: 2, afterTextColor: "#C65A14" }),
            expect.objectContaining({ row: 2, column: 3, afterTextColor: "#BB2626" }),
            expect.objectContaining({ row: 3, column: 1, afterTextColor: "#6940A5" }),
            expect.objectContaining({ row: 3, column: 2, afterTextColor: "#1234AB" }),
          ],
        },
      },
    });
    expect(server.wsConnections).toHaveLength(0);

    const written = await run([
      "update",
      nodeId,
      "--mode",
      "table-style",
      "--block-id",
      simpleTableId,
      "--content",
      semanticAndHexRules,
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
        newRevision: 11,
        verified: true,
        verificationStatus: "verified",
      },
    });

    // 校验发出的 WS t=0 线协议形态
    const sentOps = JSON.parse(submittedDeltas(server)[0]!.operations) as Array<{
      value: Record<string, unknown>;
    }>;
    expect(sentOps).toHaveLength(8);
    expect(sentOps[0]!.value).toEqual({
      t: 0,
      p: [1, 0, 0, 0, 0],
      o: 0,
      l: 2,
      m: { t: "color", d: { value: "#646568" } },
      v: 1,
      rt: "body",
    });
    expect(sentOps[7]!.value).toEqual({
      t: 0,
      p: [1, 2, 1, 0, 0],
      o: 0,
      l: 2,
      m: { t: "color", d: { value: "#1234AB" } },
      v: 1,
      rt: "body",
    });

    // 回读确认：纯文字着色表格自动升格为带「自定义着色」的保留块，且通过离线 Schema 校验
    const afterSet = await readJson();
    expect(afterSet.exitCode, afterSet.stdout).toBe(0);
    expect(afterSet.response, afterSet.stdout).toMatchObject({
      ok: true,
      data: {
        revision: 11,
        hasOpaqueBlocks: true,
        blocks: [
          { blockId: "p-untouched" },
          {
            blockId: simpleTableId,
            opaque: true,
            opaqueSubtype: "complex_table",
            opaqueSummary: expect.stringContaining("自定义着色"),
            table: {
              cells: expect.arrayContaining([
                expect.objectContaining({ row: 1, column: 1, background: null, textColor: "#646568" }),
                expect.objectContaining({ row: 3, column: 2, background: null, textColor: "#1234AB" }),
              ]),
            },
          },
        ],
      },
    });
    if (!afterSet.response.ok) throw new Error(afterSet.stdout);
    const blocksAfterSet = (afterSet.response.data.blocks as Array<{ raw: JsonMlElement }>).map(
      (b) => b.raw,
    );
    expect(validateAdocBlocksSchema(blocksAfterSet)).toEqual([]);

    // 3. 单步覆盖文字颜色（#1234AB -> #654321）
    const overwriteText = await run([
      "update",
      nodeId,
      "--mode",
      "table-style",
      "--block-id",
      simpleTableId,
      "--content",
      JSON.stringify({ rules: [{ cell: { row: 3, column: 2 }, textColor: "#654321" }] }),
      "--revision",
      "11",
      "--yes",
    ]);
    expect(overwriteText.exitCode, overwriteText.stdout).toBe(0);
    expect(overwriteText.response, overwriteText.stdout).toMatchObject({
      ok: true,
      data: {
        applied: true,
        newRevision: 12,
        verified: true,
        verificationStatus: "verified",
        tableStyleChange: {
          affectedCells: [
            expect.objectContaining({
              row: 3,
              column: 2,
              beforeTextColor: "#1234AB",
              afterTextColor: "#654321",
            }),
          ],
        },
      },
    });

    // 4. 整表清除文字颜色（textColor: "none"）-> 发出精确 t=5 并彻底删除 leaf.color，恢复为普通简单表格
    const clearAll = await run([
      "update",
      nodeId,
      "--mode",
      "table-style",
      "--block-id",
      simpleTableId,
      "--content",
      JSON.stringify({
        rules: [
          {
            range: { startRow: 1, endRow: 3, startColumn: 1, endColumn: 3 },
            textColor: "none",
          },
        ],
      }),
      "--revision",
      "12",
      "--yes",
    ]);
    expect(clearAll.exitCode, clearAll.stdout).toBe(0);
    expect(clearAll.response, clearAll.stdout).toMatchObject({
      ok: true,
      data: {
        applied: true,
        newRevision: 13,
        verified: true,
        verificationStatus: "verified",
        tableStyleChange: {
          targetedCellCount: 9,
          changedCellCount: 8,
        },
      },
    });

    const clearOps = JSON.parse(submittedDeltas(server)[2]!.operations) as Array<{
      value: Record<string, unknown>;
    }>;
    expect(clearOps).toHaveLength(8);
    expect(clearOps[0]!.value).toEqual({
      t: 5,
      p: [1, 0, 0, 0, 0],
      o: 0,
      l: 2,
      m: { t: "color", d: { value: "#646568" } },
      v: 1,
      rt: "body",
    });
    expect(clearOps[7]!.value).toEqual({
      t: 5,
      p: [1, 2, 1, 0, 0],
      o: 0,
      l: 2,
      m: { t: "color", d: { value: "#654321" } },
      v: 1,
      rt: "body",
    });

    const afterClear = await readJson();
    expect(afterClear.exitCode, afterClear.stdout).toBe(0);
    expect(afterClear.response, afterClear.stdout).toMatchObject({
      ok: true,
      data: {
        revision: 13,
        hasOpaqueBlocks: false,
        blocks: [
          { blockId: "p-untouched" },
          {
            blockId: simpleTableId,
            opaque: false,
            table: {
              cells: expect.arrayContaining([
                expect.objectContaining({ row: 1, column: 1, textColor: null, textColors: [] }),
                expect.objectContaining({ row: 3, column: 2, textColor: null, textColors: [] }),
              ]),
            },
          },
        ],
      },
    });
    if (!afterClear.response.ok) throw new Error(afterClear.stdout);
    const blocksAfterClear = (afterClear.response.data.blocks as Array<{ raw: JsonMlElement }>).map(
      (b) => b.raw,
    );
    expect(validateAdocBlocksSchema(blocksAfterClear)).toEqual([]);
  });

  it("支持双维度组合着色（表头蓝底蓝字 + 整行灰底灰字置灰）与多规则色维隔离（后规则不洗掉前规则设定的另一色维）", async () => {
    const { server, run, readJson } = await setupDoc();
    const comboRules = JSON.stringify({
      rules: [
        // 规则 0：第 1 行表头设为蓝底 + 蓝字
        { row: 1, background: "blue", textColor: "blue" },
        // 规则 1：第 3 行整行置灰（灰底 + 灰字）
        { row: 3, background: "gray", textColor: "gray" },
        // 规则 2：仅覆盖 (1, 2) 文字颜色为红字，必须保留规则 0 设定的蓝底 #E8F2FE
        { cell: { row: 1, column: 2 }, textColor: "red" },
        // 规则 3：仅覆盖 (1, 3) 底色为黄底，必须保留规则 0 设定的蓝字 #1564DC
        { cell: { row: 1, column: 3 }, background: "yellow" },
        // 规则 4：仅清除 (1, 1) 文字颜色，必须保留规则 0 设定的蓝底 #E8F2FE
        { cell: { row: 1, column: 1 }, textColor: "none" },
      ],
    });

    const written = await run([
      "update",
      nodeId,
      "--mode",
      "table-style",
      "--block-id",
      simpleTableId,
      "--content",
      comboRules,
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
        newRevision: 11,
        verified: true,
        verificationStatus: "verified",
        tableStyleChange: {
          ruleCount: 5,
          targetedCellCount: 6,
          changedCellCount: 6,
          skippedTextColorCellCount: 0,
        },
      },
    });
    // 单次原子提交，修订版本只递增一次
    expect(submittedDeltas(server)).toHaveLength(1);

    const after = await readJson();
    expect(after.exitCode, after.stdout).toBe(0);
    expect(after.response, after.stdout).toMatchObject({
      ok: true,
      data: {
        revision: 11,
        blocks: [
          { blockId: "p-untouched" },
          {
            blockId: simpleTableId,
            opaque: true,
            table: {
              cells: [
                expect.objectContaining({ row: 1, column: 1, background: "#E8F2FE", textColor: null }),
                expect.objectContaining({ row: 1, column: 2, background: "#E8F2FE", textColor: "#BB2626" }),
                expect.objectContaining({ row: 1, column: 3, background: "#FFF3CE", textColor: "#1564DC" }),
                expect.objectContaining({ row: 2, column: 1, background: null, textColor: null }),
                expect.objectContaining({ row: 2, column: 2, background: null, textColor: null }),
                expect.objectContaining({ row: 2, column: 3, background: null, textColor: null }),
                expect.objectContaining({ row: 3, column: 1, background: "#F5F6F7", textColor: "#646568" }),
                expect.objectContaining({ row: 3, column: 2, background: "#F5F6F7", textColor: "#646568" }),
                expect.objectContaining({ row: 3, column: 3, background: "#F5F6F7", textColor: "#646568" }),
              ],
            },
          },
        ],
      },
    });
    if (!after.response.ok) throw new Error(after.stdout);
    const blocks = (after.response.data.blocks as Array<{ raw: JsonMlElement }>).map((b) => b.raw);
    expect(validateAdocBlocksSchema(blocks)).toEqual([]);

    // 二次局部修改：仅改 (3, 1) 底色为绿底，不触及既有灰字 #646568
    const secondWrite = await run([
      "update",
      nodeId,
      "--mode",
      "table-style",
      "--block-id",
      simpleTableId,
      "--content",
      JSON.stringify({ rules: [{ cell: { row: 3, column: 1 }, background: "green" }] }),
      "--revision",
      "11",
      "--yes",
    ]);
    expect(secondWrite.exitCode, secondWrite.stdout).toBe(0);
    expect(secondWrite.response, secondWrite.stdout).toMatchObject({
      ok: true,
      data: {
        verified: true,
        tableStyleChange: {
          affectedCells: [
            expect.objectContaining({
              row: 3,
              column: 1,
              beforeBackground: "#F5F6F7",
              afterBackground: "#ECF9F0",
              beforeTextColor: "#646568",
              afterTextColor: "#646568",
            }),
          ],
        },
      },
    });
  });

  it("富文本保真：对含加粗/斜体/删除线/下划线、多段落、列表、批注与脚注锚点、inlineCode、公式与链接的复杂合并单元格原子着色与清色", async () => {
    const richTableId = "tbl-rich-fidelity";
    const formulaPartId = "formula-part-rich";
    const richTable: JsonMlElement = [
      "table",
      { uuid: richTableId, colsWidth: [240, 200], styleId: 0, tblLook: 0 },
      [
        "tr",
        { uuid: "tr-rich-1" },
        [
          "tc",
          { uuid: "tc-rich-1", colSpan: 1, rowSpan: 2 },
          [
            "p",
            { uuid: "p-rich-marks" },
            [
              "span",
              { "data-type": "text" },
              ["span", { "data-type": "leaf", bold: true }, "加粗"],
              ["span", { "data-type": "leaf", italic: true }, "斜体"],
              ["span", { "data-type": "leaf", strike: true }, "删除线"],
              ["span", { "data-type": "leaf", underline: { value: "single" } }, "下划线"],
              ["span", { "data-type": "leaf", commentIds: { value: ["cmt-1"] } }, "批注词"],
              ["span", { "data-type": "leaf", refs: { value: ["fn-1"] } }, "脚注词"],
            ],
          ],
          [
            "p",
            { uuid: "p-rich-list", list: { type: "bullet", level: 0, listId: "lst-1" } },
            [
              "span",
              { "data-type": "text" },
              ["span", { "data-type": "leaf" }, "列表项 "],
            ],
            [
              "inlineCode",
              { uuid: "ic-rich-1" },
              ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, "v3.0"]],
            ],
            [
              "span",
              { "data-type": "text" },
              ["span", { "data-type": "leaf" }, " 公式 "],
            ],
            [
              "tag",
              {
                tagType: "hetu",
                height: 28,
                width: 90,
                metadata: { id: formulaPartId, type: "application/x-alidocs-plugin-formula" },
                uuid: "tag-rich-1",
              },
              ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, ""]],
            ],
            [
              "span",
              { "data-type": "text" },
              ["span", { "data-type": "leaf" }, " 链接 "],
            ],
            [
              "a",
              { href: "https://example.com/rich-spec", uuid: "a-rich-1" },
              ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, "规范文档"]],
            ],
            [
              "span",
              { "data-type": "text" },
              ["span", { "data-type": "leaf" }, ""],
            ],
          ],
        ],
        buildLeafCell("tc-rich-2", "p-rich-2", "保留格", { fill: "#FFF3CE" }),
      ],
      [
        "tr",
        { uuid: "tr-rich-2" },
        [
          "tc",
          { uuid: "tc-rich-vmerge", colSpan: 1, rowSpan: 1, vMerge: "continue" },
          [
            "p",
            { uuid: "p-rich-vmerge" },
            ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, ""]],
          ],
        ],
        buildLeafCell("tc-rich-3", "p-rich-3", "普通单元格"),
      ],
    ];

    const { server, run, readJson } = await setupDoc([keepParagraph, richTable], {
      baseVersion: 20,
      packageOptions: {
        extraParts: {
          [formulaPartId]: {
            id: formulaPartId,
            type: "application/x-alidocs-plugin-formula",
            version: 1,
            data: { formula: "E=mc^2" },
          },
        },
      },
    });

    // 1. 对合并单元格左上角 (1, 1) 原子设置灰底 + 灰字（复杂保留块无需 --force）
    const styleRes = await run([
      "update",
      nodeId,
      "--mode",
      "table-style",
      "--block-id",
      richTableId,
      "--content",
      JSON.stringify({
        rules: [{ cell: { row: 1, column: 1 }, background: "gray", textColor: "gray" }],
      }),
      "--revision",
      "20",
      "--yes",
    ]);
    expect(styleRes.exitCode, styleRes.stdout).toBe(0);
    expect(styleRes.response, styleRes.stdout).toMatchObject({
      ok: true,
      data: {
        applied: true,
        newRevision: 21,
        verified: true,
        verificationStatus: "verified",
        riskSummary: { affectsOpaqueBlocks: false },
      },
    });

    // 确认未对公式 tag 或尾部空 span 发出任何脏 t=0 操作
    const sentOps = JSON.parse(submittedDeltas(server)[0]!.operations) as Array<{
      value: { t: number; p: number[]; o?: number; l?: number };
    }>;
    // 1 条 t=9 + 6 条 t=0（p-rich-marks + 列表项/inlineCode/公式/链接/a；跳过 tag 与尾空 span）
    expect(sentOps.filter((op) => op.value.t === 9)).toHaveLength(1);
    const textColorOps = sentOps.filter((op) => op.value.t === 0);
    expect(textColorOps).toHaveLength(6);
    expect(textColorOps.map((op) => op.value.p)).toEqual([
      [1, 0, 0, 0, 0],
      [1, 0, 0, 1, 0],
      [1, 0, 0, 1, 1, 0],
      [1, 0, 0, 1, 2],
      [1, 0, 0, 1, 4],
      [1, 0, 0, 1, 5, 0],
    ]);

    const afterStyle = await readJson();
    expect(afterStyle.exitCode, afterStyle.stdout).toBe(0);
    if (!afterStyle.response.ok) throw new Error(afterStyle.stdout);
    const blocksAfterStyle = afterStyle.response.data.blocks as Array<{
      blockId: string;
      raw: JsonMlElement;
      table?: { cells: Array<Record<string, unknown>> };
    }>;
    expect(validateAdocBlocksSchema(blocksAfterStyle.map((b) => b.raw))).toEqual([]);

    const styledTableRaw = blocksAfterStyle[1]!.raw;
    const styledCell = (styledTableRaw[2] as JsonMlElement)[2] as JsonMlElement;
    // 校验所有富文本标记、列表、锚点、inlineCode、公式与链接 href 完整保留
    expect(styledCell[1]).toEqual({
      uuid: "tc-rich-1",
      colSpan: 1,
      rowSpan: 2,
      fill: "#F5F6F7",
    });
    const p1 = styledCell[2] as JsonMlElement;
    const p1Span = p1[2] as JsonMlElement;
    expect(p1Span.slice(2)).toEqual([
      ["span", { "data-type": "leaf", bold: true, color: "#646568" }, "加粗"],
      ["span", { "data-type": "leaf", italic: true, color: "#646568" }, "斜体"],
      ["span", { "data-type": "leaf", strike: true, color: "#646568" }, "删除线"],
      ["span", { "data-type": "leaf", underline: { value: "single" }, color: "#646568" }, "下划线"],
      ["span", { "data-type": "leaf", commentIds: { value: ["cmt-1"] }, color: "#646568" }, "批注词"],
      ["span", { "data-type": "leaf", refs: { value: ["fn-1"] }, color: "#646568" }, "脚注词"],
    ]);
    const p2 = styledCell[3] as JsonMlElement;
    expect(p2[1]).toEqual({
      uuid: "p-rich-list",
      list: { type: "bullet", level: 0, listId: "lst-1" },
    });
    // inlineCode、公式 tag、链接 href 与尾部空 span 完整保真
    expect(p2[3]).toEqual([
      "inlineCode",
      { uuid: "ic-rich-1" },
      ["span", { "data-type": "text" }, ["span", { "data-type": "leaf", color: "#646568" }, "v3.0"]],
    ]);
    expect(p2[5]).toEqual([
      "tag",
      {
        tagType: "hetu",
        height: 28,
        width: 90,
        metadata: { id: formulaPartId, type: "application/x-alidocs-plugin-formula" },
        uuid: "tag-rich-1",
      },
      ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, ""]],
    ]);
    expect(p2[7]).toEqual([
      "a",
      { href: "https://example.com/rich-spec", uuid: "a-rich-1" },
      ["span", { "data-type": "text" }, ["span", { "data-type": "leaf", color: "#646568" }, "规范文档"]],
    ]);
    expect(p2[8]).toEqual([
      "span",
      { "data-type": "text" },
      ["span", { "data-type": "leaf" }, ""],
    ]);

    // 2. 清除 (1, 1) 底色与文字色：彻底恢复原富文本树且未触及保留格 (1, 2)
    const clearRes = await run([
      "update",
      nodeId,
      "--mode",
      "table-style",
      "--block-id",
      richTableId,
      "--content",
      JSON.stringify({
        rules: [{ cell: { row: 1, column: 1 }, background: "none", textColor: "none" }],
      }),
      "--revision",
      "21",
      "--yes",
    ]);
    expect(clearRes.exitCode, clearRes.stdout).toBe(0);
    expect(clearRes.response, clearRes.stdout).toMatchObject({
      ok: true,
      data: { applied: true, newRevision: 22, verified: true, verificationStatus: "verified" },
    });

    const afterClear = await readJson();
    expect(afterClear.exitCode, afterClear.stdout).toBe(0);
    if (!afterClear.response.ok) throw new Error(afterClear.stdout);
    const restoredTableRaw = (
      afterClear.response.data.blocks as Array<{ raw: JsonMlElement }>
    )[1]!.raw;
    expect(restoredTableRaw).toEqual(richTable);
  });

  it("空单元格边界：改底色正常生效、改文字色跳过并在预检与摘要明确提示；仅对空单元格改文字色短路为 no-op（零 WS）", async () => {
    const emptyTestTableId = "tbl-empty-cells";
    const emptyTestTable: JsonMlElement = [
      "table",
      { uuid: emptyTestTableId, colsWidth: [160, 160] },
      [
        "tr",
        { uuid: "tr-ec-1" },
        buildLeafCell("tc-ec-1", "p-ec-1", "正常文字"),
        buildLeafCell("tc-ec-2", "p-ec-2", ""),
      ],
      [
        "tr",
        { uuid: "tr-ec-3" },
        buildLeafCell("tc-ec-3", "p-ec-3", ""),
        buildLeafCell("tc-ec-4", "p-ec-4", "末尾格"),
      ],
    ];
    const { server, run, readJson } = await setupDoc([keepParagraph, emptyTestTable], {
      baseVersion: 30,
    });

    // 1. 仅对空单元格设置 textColor -> 短路返回 noOp: true（零 WS），并显式报告 skippedTextColor
    const onlyEmptyTextColor = JSON.stringify({
      rules: [{ cell: { row: 1, column: 2 }, textColor: "red" }],
    });
    const emptyDryRun = await run([
      "update",
      nodeId,
      "--mode",
      "table-style",
      "--block-id",
      emptyTestTableId,
      "--content",
      onlyEmptyTextColor,
      "--dry-run",
    ]);
    expect(emptyDryRun.exitCode, emptyDryRun.stdout).toBe(0);
    expect(emptyDryRun.response, emptyDryRun.stdout).toMatchObject({
      ok: true,
      transport: "http",
      data: {
        dryRun: true,
        noOp: true,
        operationCount: 0,
        tableStyleChange: {
          targetedCellCount: 1,
          changedCellCount: 0,
          skippedTextColorCellCount: 1,
          warnings: [expect.stringContaining("(1, 2)")],
          affectedCells: [
            expect.objectContaining({
              row: 1,
              column: 2,
              changed: false,
              skippedTextColor: true,
              skippedTextColorReason: expect.stringContaining("无文本"),
            }),
          ],
        },
      },
    });

    const emptyNoOpCommit = await run([
      "update",
      nodeId,
      "--mode",
      "table-style",
      "--block-id",
      emptyTestTableId,
      "--content",
      onlyEmptyTextColor,
      "--revision",
      "30",
      "--yes",
    ]);
    expect(emptyNoOpCommit.exitCode, emptyNoOpCommit.stdout).toBe(0);
    expect(emptyNoOpCommit.response, emptyNoOpCommit.stdout).toMatchObject({
      ok: true,
      transport: "http",
      data: {
        applied: false,
        noOp: true,
        baseRevision: 30,
        newRevision: 30,
        operationCount: 0,
        tableStyleChange: {
          changedCellCount: 0,
          skippedTextColorCellCount: 1,
          warnings: [expect.stringContaining("(1, 2)")],
        },
      },
    });
    expect(server.wsConnections).toHaveLength(0);

    // 2. 整行同时设底色与文字色（包含正常格 + 空单元格）：空单元格底色生效、文字色跳过且零脏 t=0
    const rowGray = JSON.stringify({
      rules: [{ row: 1, background: "red", textColor: "red" }],
    });
    const rowWrite = await run([
      "update",
      nodeId,
      "--mode",
      "table-style",
      "--block-id",
      emptyTestTableId,
      "--content",
      rowGray,
      "--revision",
      "30",
      "--yes",
    ]);
    expect(rowWrite.exitCode, rowWrite.stdout).toBe(0);
    expect(rowWrite.response, rowWrite.stdout).toMatchObject({
      ok: true,
      transport: "ws",
      data: {
        applied: true,
        newRevision: 31,
        verified: true,
        verificationStatus: "verified",
        tableStyleChange: {
          targetedCellCount: 2,
          changedCellCount: 2,
          skippedTextColorCellCount: 1,
          warnings: [expect.stringContaining("(1, 2)")],
          affectedCells: [
            expect.objectContaining({
              row: 1,
              column: 1,
              changed: true,
              afterBackground: "#FEF3F3",
              afterTextColor: "#BB2626",
            }),
            expect.objectContaining({
              row: 1,
              column: 2,
              changed: true,
              afterBackground: "#FEF3F3",
              afterTextColor: null,
              skippedTextColor: true,
              skippedTextColorReason: expect.stringContaining("无文本"),
            }),
          ],
        },
      },
    });

    // 2 条 t=9 底色 + 仅 1 条 t=0 文字色（空单元格未发出 t=0）
    const sentOps = JSON.parse(submittedDeltas(server)[0]!.operations) as Array<{
      value: { t: number; p: number[] };
    }>;
    expect(sentOps.filter((op) => op.value.t === 9)).toHaveLength(2);
    expect(sentOps.filter((op) => op.value.t === 0)).toHaveLength(1);
    expect(sentOps.find((op) => op.value.t === 0)!.value.p).toEqual([1, 0, 0, 0, 0]);

    const after = await readJson();
    expect(after.exitCode, after.stdout).toBe(0);
    if (!after.response.ok) throw new Error(after.stdout);
    expect(
      validateAdocBlocksSchema(
        (after.response.data.blocks as Array<{ raw: JsonMlElement }>).map((b) => b.raw),
      ),
    ).toEqual([]);
  });

  it("混合文字色与网页端 color:\"\" 残留：--dry-run 回显变更前颜色分布，支持统一覆盖、按段精确 t=5 清色与无变化 no-op 短路", async () => {
    const mixedTableId = "tbl-mixed-colors";
    const mixedTable: JsonMlElement = [
      "table",
      { uuid: mixedTableId, colsWidth: [200, 200] },
      [
        "tr",
        { uuid: "tr-mc-1" },
        [
          "tc",
          { uuid: "tc-mc-1", colSpan: 1, rowSpan: 1 },
          [
            "p",
            { uuid: "p-mc-1" },
            [
              "span",
              { "data-type": "text" },
              ["span", { "data-type": "leaf" }, "状态："],
              ["span", { "data-type": "leaf", color: "#BB2626" }, "红"],
              ["span", { "data-type": "leaf", color: "#1564DC" }, "蓝"],
              ["span", { "data-type": "leaf", color: "" }, "残留"],
            ],
          ],
        ],
        [
          "tc",
          { uuid: "tc-mc-2", colSpan: 1, rowSpan: 1 },
          [
            "p",
            { uuid: "p-mc-2" },
            [
              "span",
              { "data-type": "text" },
              ["span", { "data-type": "leaf", color: "" }, "仅网页清色残留"],
            ],
          ],
        ],
      ],
    ];
    const { server, run, readJson } = await setupDoc([keepParagraph, mixedTable], {
      baseVersion: 40,
    });

    // 1. 仅含网页端 color:"" 残留的单元格执行 textColor: "none" -> 视为已无自定义色，短路为 no-op
    const residueClear = await run([
      "update",
      nodeId,
      "--mode",
      "table-style",
      "--block-id",
      mixedTableId,
      "--content",
      JSON.stringify({ rules: [{ cell: { row: 1, column: 2 }, textColor: "none" }] }),
      "--revision",
      "40",
      "--yes",
    ]);
    expect(residueClear.exitCode, residueClear.stdout).toBe(0);
    expect(residueClear.response, residueClear.stdout).toMatchObject({
      ok: true,
      transport: "http",
      data: { applied: false, noOp: true, newRevision: 40, operationCount: 0 },
    });
    expect(server.wsConnections).toHaveLength(0);

    // 2. --dry-run 预览混合文字色整格覆盖：回显 before.textColors 与 before.hasMixedTextColors
    const previewMixed = await run([
      "update",
      nodeId,
      "--mode",
      "table-style",
      "--block-id",
      mixedTableId,
      "--content",
      JSON.stringify({ rules: [{ cell: { row: 1, column: 1 }, textColor: "gray" }] }),
      "--dry-run",
    ]);
    expect(previewMixed.exitCode, previewMixed.stdout).toBe(0);
    expect(previewMixed.response, previewMixed.stdout).toMatchObject({
      ok: true,
      data: {
        dryRun: true,
        noOp: false,
        tableStyleChange: {
          affectedCells: [
            expect.objectContaining({
              row: 1,
              column: 1,
              before: {
                background: null,
                textColor: null,
                textColors: ["#BB2626", "#1564DC"],
                hasMixedTextColors: true,
              },
              after: {
                background: null,
                textColor: "#646568",
                textColors: ["#646568"],
                hasMixedTextColors: false,
              },
            }),
          ],
        },
      },
    });

    // 3. 对混合文字色直接清除 textColor: "none"：按带色叶子分段发出精确 t=5（保留原文与偏移，跳过默认文字与 color:""）
    const clearMixed = await run([
      "update",
      nodeId,
      "--mode",
      "table-style",
      "--block-id",
      mixedTableId,
      "--content",
      JSON.stringify({ rules: [{ cell: { row: 1, column: 1 }, textColor: "none" }] }),
      "--revision",
      "40",
      "--yes",
    ]);
    expect(clearMixed.exitCode, clearMixed.stdout).toBe(0);
    expect(clearMixed.response, clearMixed.stdout).toMatchObject({
      ok: true,
      data: { applied: true, newRevision: 41, verified: true, verificationStatus: "verified" },
    });

    const clearOps = JSON.parse(submittedDeltas(server)[0]!.operations) as Array<{
      value: Record<string, unknown>;
    }>;
    expect(clearOps.map((op) => op.value)).toEqual([
      {
        t: 5,
        p: [1, 0, 0, 0, 0],
        o: 3,
        l: 1,
        m: { t: "color", d: { value: "#BB2626" } },
        v: 1,
        rt: "body",
      },
      {
        t: 5,
        p: [1, 0, 0, 0, 0],
        o: 4,
        l: 1,
        m: { t: "color", d: { value: "#1564DC" } },
        v: 1,
        rt: "body",
      },
    ]);

    // 4. 覆盖写入 (1, 1) 与 (1, 2)（含覆盖 color:"" 残留），再重复写入相同色值触发 no-op 短路
    const setBoth = await run([
      "update",
      nodeId,
      "--mode",
      "table-style",
      "--block-id",
      mixedTableId,
      "--content",
      JSON.stringify({ rules: [{ row: 1, textColor: "blue" }] }),
      "--revision",
      "41",
      "--yes",
    ]);
    expect(setBoth.exitCode, setBoth.stdout).toBe(0);
    expect(setBoth.response, setBoth.stdout).toMatchObject({
      ok: true,
      data: { applied: true, newRevision: 42, verified: true },
    });

    const repeatNoOp = await run([
      "update",
      nodeId,
      "--mode",
      "table-style",
      "--block-id",
      mixedTableId,
      "--content",
      JSON.stringify({ rules: [{ row: 1, textColor: "#1564dc" }] }),
      "--revision",
      "42",
      "--yes",
    ]);
    expect(repeatNoOp.exitCode, repeatNoOp.stdout).toBe(0);
    expect(repeatNoOp.response, repeatNoOp.stdout).toMatchObject({
      ok: true,
      transport: "http",
      data: { applied: false, noOp: true, newRevision: 42, operationCount: 0 },
    });
    expect(server.wsConnections).toHaveLength(2);

    const finalRead = await readJson();
    expect(finalRead.exitCode, finalRead.stdout).toBe(0);
    expect(finalRead.response, finalRead.stdout).toMatchObject({
      ok: true,
      data: {
        revision: 42,
        blocks: [
          { blockId: "p-untouched" },
          {
            blockId: mixedTableId,
            table: {
              cells: [
                expect.objectContaining({
                  row: 1,
                  column: 1,
                  textColor: "#1564DC",
                  textColors: ["#1564DC"],
                  hasMixedTextColors: false,
                }),
                expect.objectContaining({
                  row: 1,
                  column: 2,
                  textColor: "#1564DC",
                  textColors: ["#1564DC"],
                  hasMixedTextColors: false,
                }),
              ],
            },
          },
        ],
      },
    });
  });

  it("文字颜色三态写后核验：未压缩增量由 delta-folder 正确折叠 t=0 并返回 pending；服务端丢弃 leaf.color 时返回 WRITE_VERIFICATION_FAILED", async () => {
    const { server, run, readJson } = await setupDoc();
    const textRules = JSON.stringify({
      rules: [{ cell: { row: 1, column: 1 }, textColor: "blue" }],
    });

    // 场景 A：延迟压缩 -> 返回 pending，未压缩 HTTP 回读通过 delta-folder 折叠 t=0 展示 #1564DC
    server.setWsBehavior({ kind: "ack_pending_compaction" });
    const pending = await run([
      "update",
      nodeId,
      "--mode",
      "table-style",
      "--block-id",
      simpleTableId,
      "--content",
      textRules,
      "--revision",
      "10",
      "--yes",
    ]);
    expect(pending.exitCode, pending.stdout).toBe(0);
    expect(pending.response, pending.stdout).toMatchObject({
      ok: true,
      transport: "ws",
      data: {
        applied: true,
        ackVersion: 11,
        verified: false,
        verificationStatus: "pending",
        verification: { snapshotCompacted: false, readBackAppliedDeltaCount: 1 },
      },
    });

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
                expect.objectContaining({ row: 1, column: 1, textColor: "#1564DC" }),
              ]),
            },
          },
        ],
      },
    });

    // 场景 B：压缩快照丢失目标单元格 leaf.color -> 返回 WRITE_VERIFICATION_FAILED（退出码 6）
    server.setDocument({
      nodeId,
      title: "表格着色测试文档",
      baseVersion: 12,
      packageContent: buildAdocPackage([keepParagraph, buildSimpleTable()]),
    });
    server.setWsBehavior({
      kind: "ack_mutate_persisted_document",
      mutateDocument({ body }) {
        const table = body[3] as JsonMlElement;
        const firstTc = (table[2] as JsonMlElement)[2] as JsonMlElement;
        const firstP = firstTc[2] as JsonMlElement;
        const firstSpan = firstP[2] as JsonMlElement;
        const firstLeaf = firstSpan[2] as JsonMlElement;
        delete (firstLeaf[1] as Record<string, unknown>).color;
      },
    });

    const tampered = await run([
      "update",
      nodeId,
      "--mode",
      "table-style",
      "--block-id",
      simpleTableId,
      "--content",
      textRules,
      "--revision",
      "12",
      "--yes",
    ]);
    expect(tampered.exitCode).toBe(6);
    expect(tampered.response, tampered.stdout).toMatchObject({
      ok: false,
      errorCode: "WRITE_VERIFICATION_FAILED",
      details: {
        snapshotCompacted: true,
        reasons: expect.arrayContaining([expect.stringContaining("回读文字颜色不匹配")]),
      },
    });
  });

  it("提交 table-style --yes 时缺少 --revision 必须 Fail-Fast 拒绝（零 HTTP 与零 WS）", async () => {
    const { server, run } = await setupDoc();
    const httpBefore = server.requests.length;
    const validRules = JSON.stringify({
      rules: [{ cell: { row: 1, column: 1 }, background: "blue" }],
    });

    const missingRevision = await run([
      "update",
      nodeId,
      "--mode",
      "table-style",
      "--block-id",
      simpleTableId,
      "--content",
      validRules,
      "--yes",
    ]);
    expect(missingRevision.exitCode).toBe(2);
    expect(missingRevision.response, missingRevision.stdout).toMatchObject({
      ok: false,
      errorCode: "INVALID_ARGUMENT",
      message: expect.stringContaining("--revision"),
      details: { field: "revision" },
    });
    expect(server.requests.length).toBe(httpBefore);
    expect(server.wsConnections).toHaveLength(0);
  });

  it("零长度带色叶子不会导致单元格被误判为混合色或永久锁死为保留块，清除可见文字色后自动回归简单表格", async () => {
    const zeroLenColoredTable: JsonMlElement = [
      "table",
      { uuid: simpleTableId, colsWidth: [180, 180] },
      [
        "tr",
        { uuid: "tr-zl-1" },
        buildLeafCell("tc-zl-1-1", "p-zl-1-1", "列一", {}, { bold: true }),
        buildLeafCell("tc-zl-1-2", "p-zl-1-2", "列二", {}, { bold: true }),
      ],
      [
        "tr",
        { uuid: "tr-zl-2" },
        [
          "tc",
          { uuid: "tc-zl-2-1", colSpan: 1, rowSpan: 1 },
          [
            "p",
            { uuid: "p-zl-2-1" },
            [
              "span",
              { "data-type": "text" },
              ["span", { "data-type": "leaf", color: "#BB2626" }, ""],
              ["span", { "data-type": "leaf", color: "#1564DC" }, "可见蓝字"],
            ],
          ],
        ],
        [
          "tc",
          { uuid: "tc-zl-2-2", colSpan: 1, rowSpan: 1 },
          [
            "p",
            { uuid: "p-zl-2-2" },
            [
              "span",
              { "data-type": "text" },
              ["span", { "data-type": "leaf", color: "#BB2626" }, ""],
              ["span", { "data-type": "leaf" }, "正常文本"],
            ],
          ],
        ],
      ],
    ];

    const { run, readJson } = await setupDoc([zeroLenColoredTable], { baseVersion: 20 });

    // 1. 读侧元数据：零长度带色叶子不计入 textColors，也不误报混合色
    const beforeRead = await readJson(["--omit-raw"]);
    expect(beforeRead.exitCode, beforeRead.stdout).toBe(0);
    expect(beforeRead.response, beforeRead.stdout).toMatchObject({
      ok: true,
      data: {
        opaqueBlockCount: 1,
        blocks: [
          {
            blockId: simpleTableId,
            opaque: true,
            table: {
              cells: [
                expect.objectContaining({ row: 1, column: 1, textColor: null, textColors: [], hasMixedTextColors: false }),
                expect.objectContaining({ row: 1, column: 2, textColor: null, textColors: [], hasMixedTextColors: false }),
                expect.objectContaining({
                  row: 2,
                  column: 1,
                  textPreview: "可见蓝字",
                  textColor: "#1564DC",
                  textColors: ["#1564DC"],
                  hasMixedTextColors: false,
                }),
                expect.objectContaining({
                  row: 2,
                  column: 2,
                  textPreview: "正常文本",
                  textColor: null,
                  textColors: [],
                  hasMixedTextColors: false,
                }),
              ],
            },
          },
        ],
      },
    });

    // 2. 清除 (2,1) 可见蓝字后，零长度带色叶子残留不会把表格永久锁死在保留块状态
    const cleared = await run([
      "update",
      nodeId,
      "--mode",
      "table-style",
      "--block-id",
      simpleTableId,
      "--content",
      JSON.stringify({ rules: [{ cell: { row: 2, column: 1 }, textColor: "none" }] }),
      "--revision",
      "20",
      "--yes",
    ]);
    expect(cleared.exitCode, cleared.stdout).toBe(0);
    expect(cleared.response, cleared.stdout).toMatchObject({
      ok: true,
      data: {
        applied: true,
        verified: true,
        verificationStatus: "verified",
        tableStyleChange: {
          changedCellCount: 1,
          affectedCells: [
            {
              row: 2,
              column: 1,
              before: { textColor: "#1564DC", textColors: ["#1564DC"], hasMixedTextColors: false },
              after: { textColor: null, textColors: [], hasMixedTextColors: false },
            },
          ],
        },
      },
    });

    // 3. 回读验证自动回归普通简单表格，且无混合色误报
    const afterRead = await readJson(["--omit-raw"]);
    expect(afterRead.exitCode, afterRead.stdout).toBe(0);
    expect(afterRead.response, afterRead.stdout).toMatchObject({
      ok: true,
      data: {
        opaqueBlockCount: 0,
        hasOpaqueBlocks: false,
        blocks: [
          {
            blockId: simpleTableId,
            opaque: false,
            table: {
              cells: [
                expect.objectContaining({ row: 1, column: 1, textColor: null, textColors: [], hasMixedTextColors: false }),
                expect.objectContaining({ row: 1, column: 2, textColor: null, textColors: [], hasMixedTextColors: false }),
                expect.objectContaining({ row: 2, column: 1, textColor: null, textColors: [], hasMixedTextColors: false }),
                expect.objectContaining({ row: 2, column: 2, textColor: null, textColors: [], hasMixedTextColors: false }),
              ],
            },
          },
        ],
      },
    });
  });

  it("十六进制色值大小写不敏感：#1564dc 与 #1564DC 统一归一化为大写，无误报混合色、同色短路 no-op 且清色精确移除", async () => {
    const mixedCaseTable: JsonMlElement = [
      "table",
      { uuid: simpleTableId, colsWidth: [200, 200] },
      [
        "tr",
        { uuid: "tr-case-1" },
        [
          "tc",
          { uuid: "tc-case-1-1", colSpan: 1, rowSpan: 1, fill: "#e8f2fe" },
          [
            "p",
            { uuid: "p-case-1-1" },
            [
              "span",
              { "data-type": "text" },
              ["span", { "data-type": "leaf", color: "#1564dc" }, "前段"],
              ["span", { "data-type": "leaf", color: "#1564DC" }, "后段"],
            ],
          ],
        ],
        buildLeafCell("tc-case-1-2", "p-case-1-2", "无色"),
      ],
    ];

    const { server, run, readJson } = await setupDoc([mixedCaseTable], { baseVersion: 30 });

    // 1. 读侧元数据：大小写不同的相同十六进制色值归一化为大写，不误报 hasMixedTextColors
    const readRes = await readJson(["--omit-raw"]);
    expect(readRes.exitCode, readRes.stdout).toBe(0);
    expect(readRes.response, readRes.stdout).toMatchObject({
      ok: true,
      data: {
        blocks: [
          {
            blockId: simpleTableId,
            table: {
              cells: [
                expect.objectContaining({
                  row: 1,
                  column: 1,
                  background: "#E8F2FE",
                  textColor: "#1564DC",
                  textColors: ["#1564DC"],
                  hasMixedTextColors: false,
                }),
                expect.objectContaining({
                  row: 1,
                  column: 2,
                  background: null,
                  textColor: null,
                  textColors: [],
                  hasMixedTextColors: false,
                }),
              ],
            },
          },
        ],
      },
    });

    // 2. 设置相同语义色 blue（#E8F2FE / #1564DC）命中 no-op 短路（零 WS）
    const noOpRes = await run([
      "update",
      nodeId,
      "--mode",
      "table-style",
      "--block-id",
      simpleTableId,
      "--content",
      JSON.stringify({
        rules: [{ cell: { row: 1, column: 1 }, background: "blue", textColor: "blue" }],
      }),
      "--revision",
      "30",
      "--yes",
    ]);
    expect(noOpRes.exitCode, noOpRes.stdout).toBe(0);
    expect(noOpRes.response, noOpRes.stdout).toMatchObject({
      ok: true,
      transport: "http",
      data: {
        applied: false,
        noOp: true,
        operationCount: 0,
        newRevision: 30,
      },
    });
    expect(server.wsConnections).toHaveLength(0);

    // 3. 清除底色与文字色：按各自原始大小写精确发出 t=5 并完整清色恢复简单表格
    const clearRes = await run([
      "update",
      nodeId,
      "--mode",
      "table-style",
      "--block-id",
      simpleTableId,
      "--content",
      JSON.stringify({
        rules: [{ cell: { row: 1, column: 1 }, background: "none", textColor: "none" }],
      }),
      "--revision",
      "30",
      "--yes",
    ]);
    expect(clearRes.exitCode, clearRes.stdout).toBe(0);
    expect(clearRes.response, clearRes.stdout).toMatchObject({
      ok: true,
      data: {
        applied: true,
        verified: true,
        verificationStatus: "verified",
        tableStyleChange: {
          affectedCells: [
            {
              row: 1,
              column: 1,
              before: {
                background: "#E8F2FE",
                textColor: "#1564DC",
                textColors: ["#1564DC"],
                hasMixedTextColors: false,
              },
              after: {
                background: null,
                textColor: null,
                textColors: [],
                hasMixedTextColors: false,
              },
            },
          ],
        },
      },
    });
  });

  it("编程式调用 executeDocumentUpdate 传入 match 时拒绝并返回 INVALID_ARGUMENT（field: match）", async () => {
    const { server } = await setupDoc();
    const redactor = new SecretRedactor();
    const config = resolveRuntimeConfig({
      DTDOC_ALIDOCS_BASE_URL: server.baseUrl,
      DTDOC_COLLAB_BASE_URL: server.baseUrl,
      DTDOC_COLLAB_WS_URL: server.wsBaseUrl,
    });
    const httpClient = new DingTalkHttpClient({
      config,
      session: {
        source: "env",
        cookieHeader: "doc_atoken=TABLE_STYLE_COOKIE_SECRET; XSRF-TOKEN=TABLE_STYLE_XSRF_SECRET",
        xsrfToken: "TABLE_STYLE_XSRF_SECRET",
        cookieCount: 2,
      },
      redactor,
    });

    let caught: unknown;
    try {
      await executeDocumentUpdate({
        nodeId,
        mode: "table-style",
        blockId: simpleTableId,
        match: "模块",
        markdownContent: JSON.stringify({
          rules: [{ cell: { row: 1, column: 1 }, background: "blue" }],
        }),
        dryRun: true,
        yes: false,
        force: false,
        httpClient,
      });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(CliError);
    expect(caught).toMatchObject({
      errorCode: "INVALID_ARGUMENT",
      details: { field: "match" },
    });
    expect(server.wsConnections).toHaveLength(0);
  });

  it("--dry-run 预检输出的 textPreview 在截断前完成敏感信息脱敏，与 doc read 保持一致", async () => {
    const secretTable: JsonMlElement = [
      "table",
      { uuid: simpleTableId, colsWidth: [320] },
      [
        "tr",
        { uuid: "tr-sec-1" },
        buildLeafCell(
          "tc-sec-1-1",
          "p-sec-1-1",
          `凭据 ${".".repeat(85)} TABLE_STYLE_COOKIE_SECRET`,
        ),
      ],
    ];
    const { run } = await setupDoc([secretTable], { baseVersion: 40 });

    const preview = await run([
      "update",
      nodeId,
      "--mode",
      "table-style",
      "--block-id",
      simpleTableId,
      "--content",
      JSON.stringify({ rules: [{ cell: { row: 1, column: 1 }, background: "gray" }] }),
      "--dry-run",
    ]);
    expect(preview.exitCode, preview.stdout).toBe(0);
    expect(preview.stdout).not.toContain("TABLE_STYLE_COOKIE_SECRET");
    expect(preview.stdout).not.toContain("TABLE_ST");
    expect(preview.response, preview.stdout).toMatchObject({
      ok: true,
      data: {
        tableStyleChange: {
          affectedCells: [
            expect.objectContaining({
              row: 1,
              column: 1,
              textPreview: expect.stringContaining("<REDACTED>"),
            }),
          ],
        },
      },
    });
  });
});
