import { afterEach, describe, expect, it } from "vitest";
import { runCli } from "../src/cli/run-cli.js";
import tableStyleFixture from "./fixtures/adoc-table-style-compaction.json";
import { buildAdocPackage } from "./helpers/fake-alidocs-http.js";
import { createTestServerHarness } from "./helpers/test-env.js";

const harness = createTestServerHarness({
  tempDirPrefix: "dtdoc-table-metadata-test-",
  cookieHeader:
    "doc_atoken=TABLE_META_COOKIE_SECRET_1122; XSRF-TOKEN=TABLE_META_XSRF_SECRET_3344",
});
const createTestEnv = harness.createTestEnv;

function buildLeafCell(
  tcUuid: string,
  pUuid: string,
  text: string,
  options: {
    tcAttrs?: Record<string, unknown>;
    leafAttrs?: Record<string, unknown>;
  } = {},
): unknown[] {
  return [
    "tc",
    { uuid: tcUuid, ...(options.tcAttrs ?? {}) },
    [
      "p",
      { uuid: pUuid },
      [
        "span",
        { "data-type": "text" },
        ["span", { "data-type": "leaf", ...(options.leafAttrs ?? {}) }, text],
      ],
    ],
  ];
}

afterEach(async () => {
  await harness.cleanup();
});

describe("表格读侧结构化元数据与文字色保留块保护 (#51)", () => {
  it("doc read --format json --omit-raw 为普通简单表格输出结构化 table 元数据，并排除 sr:true 分栏布局与非表格块", async () => {
    const server = await harness.startServer();
    const nodeId = "nodeTableMetaSimple01";
    server.setDocument({
      nodeId,
      title: "表格读侧元数据测试",
      baseVersion: 3,
      packageContent: buildAdocPackage([
        [
          "p",
          { uuid: "blk-intro" },
          ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, "说明段落"]],
        ],
        [
          "table",
          { uuid: "blk-simple-table", colsWidth: [160, 220] },
          [
            "tr",
            { uuid: "tr-1" },
            buildLeafCell("tc-1-1", "p-1-1", "模块", { leafAttrs: { bold: true } }),
            buildLeafCell("tc-1-2", "p-1-2", "状态", { leafAttrs: { bold: true } }),
          ],
          [
            "tr",
            { uuid: "tr-2" },
            buildLeafCell("tc-2-1", "p-2-1", "鉴权服务"),
            buildLeafCell("tc-2-2", "p-2-2", "进行中"),
          ],
        ],
        [
          "table",
          { uuid: "blk-columns", sr: true, colsWidth: [300, 300] },
          [
            "tr",
            { uuid: "tr-col-1" },
            buildLeafCell("tc-col-1", "p-col-1", "左栏"),
            buildLeafCell("tc-col-2", "p-col-2", "右栏"),
          ],
        ],
      ]),
    });

    const env = createTestEnv(server);
    const res = await runCli(
      ["doc", "read", nodeId, "--format", "json", "--omit-raw"],
      { env },
    );

    expect(res.exitCode, res.stdout).toBe(0);
    const body = JSON.parse(res.stdout);
    expect(body.ok).toBe(true);
    expect(body.data.omitRaw).toBe(true);

    const [introBlock, simpleTableBlock, columnsBlock] = body.data.blocks;
    expect(introBlock).not.toHaveProperty("raw");
    expect(introBlock).not.toHaveProperty("table");

    expect(simpleTableBlock).toMatchObject({
      blockId: "blk-simple-table",
      type: "table",
      opaque: false,
      table: {
        rowCount: 2,
        columnCount: 2,
        cells: [
          {
            row: 1,
            column: 1,
            rowSpan: 1,
            colSpan: 1,
            textPreview: "模块",
            background: null,
            textColor: null,
            textColors: [],
            hasMixedTextColors: false,
          },
          {
            row: 1,
            column: 2,
            rowSpan: 1,
            colSpan: 1,
            textPreview: "状态",
            background: null,
            textColor: null,
            textColors: [],
            hasMixedTextColors: false,
          },
          {
            row: 2,
            column: 1,
            rowSpan: 1,
            colSpan: 1,
            textPreview: "鉴权服务",
            background: null,
            textColor: null,
            textColors: [],
            hasMixedTextColors: false,
          },
          {
            row: 2,
            column: 2,
            rowSpan: 1,
            colSpan: 1,
            textPreview: "进行中",
            background: null,
            textColor: null,
            textColors: [],
            hasMixedTextColors: false,
          },
        ],
      },
    });
    expect(simpleTableBlock).not.toHaveProperty("raw");

    expect(columnsBlock).toMatchObject({
      blockId: "blk-columns",
      type: "columns",
      opaque: true,
      opaqueSubtype: "columns",
    });
    expect(columnsBlock).not.toHaveProperty("raw");
    expect(columnsBlock).not.toHaveProperty("table");
  });

  it("为真实压缩复杂表格（合并单元格、vMerge、尾部零宽空格、公式/链接/多段落、fill 底色）及混合文字色/legacy bgcolor/脱敏预览输出一致的 table 元数据", async () => {
    const server = await harness.startServer();
    const nodeId = "nodeTableMetaComplex01";
    const FORMULA_PLUGIN_TYPE = "application/x-alidocs-plugin-formula";

    const mixedAndLegacyTable = [
      "table",
      { uuid: "blk-mixed-legacy", colsWidth: [200, 200] },
      [
        "tr",
        { uuid: "tr-ml-1" },
        [
          "tc",
          { uuid: "tc-ml-1", fill: "#E8F2FE", bgcolor: "#FFF2CC" },
          [
            "p",
            { uuid: "p-ml-1" },
            [
              "span",
              { "data-type": "text" },
              ["span", { "data-type": "leaf" }, "状态："],
              ["span", { "data-type": "leaf", color: "#BB2626" }, "阻塞"],
            ],
          ],
        ],
        [
          "tc",
          { uuid: "tc-ml-2", bgcolor: "#FFF2CC" },
          [
            "p",
            { uuid: "p-ml-2" },
            [
              "span",
              { "data-type": "text" },
              ["span", { "data-type": "leaf", color: "#BB2626" }, "红"],
              ["span", { "data-type": "leaf", color: "#1564DC" }, "蓝"],
              ["span", { "data-type": "leaf", color: "#BB2626" }, "重现"],
            ],
          ],
        ],
      ],
      [
        "tr",
        { uuid: "tr-ml-2" },
        buildLeafCell(
          "tc-ml-3",
          "p-ml-3",
          `凭据 ${".".repeat(85)} TABLE_META_COOKIE_SECRET_1122`,
          { tcAttrs: { backgroundColor: "#ECF9F0" } },
        ),
        buildLeafCell("tc-ml-4", "p-ml-4", ""),
      ],
    ];

    server.setDocument({
      nodeId,
      title: "复杂表格结构化元数据测试",
      baseVersion: 220,
      packageContent: buildAdocPackage(
        [tableStyleFixture.complexTableAtomicStyling.after, mixedAndLegacyTable],
        {
          extraParts: {
            "sample-formula-part-1": {
              id: "sample-formula-part-1",
              type: FORMULA_PLUGIN_TYPE,
              version: 1,
              data: { formula: "E=mc^2" },
            },
          },
        },
      ),
    });

    const env = createTestEnv(server);
    const res = await runCli(
      ["doc", "read", nodeId, "--format", "json", "--omit-raw"],
      { env },
    );

    expect(res.exitCode, res.stdout).toBe(0);
    expect(res.stdout).not.toContain("TABLE_META_COOKIE_SECRET_1122");
    expect(res.stdout).not.toContain("TABLE_META_C");

    const body = JSON.parse(res.stdout);
    const [realComplexBlock, mixedLegacyBlock] = body.data.blocks;

    expect(realComplexBlock).not.toHaveProperty("raw");
    expect(realComplexBlock).toMatchObject({
      blockId: "sample-table-1",
      type: "table",
      opaque: true,
      opaqueSubtype: "complex_table",
      opaqueSummary: expect.stringContaining("3行×3列，含合并单元格、自定义着色、单元格多块"),
      table: {
        rowCount: 3,
        columnCount: 3,
        cells: [
          {
            row: 1,
            column: 1,
            rowSpan: 2,
            colSpan: 2,
            textPreview:
              "DTDOC50 合并格 加粗 斜体 删除线 代码 v2.1 公式 E=mc^2 链接 设计文档 尾段",
            background: "#F5F6F7",
            textColor: "#646568",
            textColors: ["#646568"],
            hasMixedTextColors: false,
          },
          {
            row: 1,
            column: 3,
            rowSpan: 1,
            colSpan: 1,
            textPreview: "状态：待评审",
            background: "#E6F7FF",
            textColor: "#123456",
            textColors: ["#123456"],
            hasMixedTextColors: false,
          },
          {
            row: 2,
            column: 3,
            rowSpan: 1,
            colSpan: 1,
            textPreview: "",
            background: "#FEF3F3",
            textColor: null,
            textColors: [],
            hasMixedTextColors: false,
          },
          {
            row: 3,
            column: 1,
            rowSpan: 1,
            colSpan: 1,
            textPreview: "查看 参考规范 详情",
            background: "#E8F2FE",
            textColor: "#BB2626",
            textColors: ["#BB2626"],
            hasMixedTextColors: false,
          },
          {
            row: 3,
            column: 2,
            rowSpan: 1,
            colSpan: 1,
            textPreview: "普通数据",
            background: "#ECF9F0",
            textColor: "#0F7B6C",
            textColors: ["#0F7B6C"],
            hasMixedTextColors: false,
          },
          {
            row: 3,
            column: 3,
            rowSpan: 1,
            colSpan: 1,
            textPreview: "保留底色",
            background: "#FFF3CE",
            textColor: null,
            textColors: [],
            hasMixedTextColors: false,
          },
        ],
      },
    });

    expect(mixedLegacyBlock).toMatchObject({
      blockId: "blk-mixed-legacy",
      type: "table",
      opaque: true,
      opaqueSubtype: "complex_table",
      table: {
        rowCount: 2,
        columnCount: 2,
        cells: [
          {
            row: 1,
            column: 1,
            rowSpan: 1,
            colSpan: 1,
            textPreview: "状态：阻塞",
            background: "#E8F2FE",
            textColor: null,
            textColors: ["#BB2626"],
            hasMixedTextColors: true,
          },
          {
            row: 1,
            column: 2,
            rowSpan: 1,
            colSpan: 1,
            textPreview: "红蓝重现",
            background: "#FFF2CC",
            textColor: null,
            textColors: ["#BB2626", "#1564DC"],
            hasMixedTextColors: true,
          },
          {
            row: 2,
            column: 1,
            rowSpan: 1,
            colSpan: 1,
            textPreview: expect.stringContaining("<REDACTED>"),
            background: "#ECF9F0",
            textColor: null,
            textColors: [],
            hasMixedTextColors: false,
          },
          {
            row: 2,
            column: 2,
            rowSpan: 1,
            colSpan: 1,
            textPreview: "",
            background: null,
            textColor: null,
            textColors: [],
            hasMixedTextColors: false,
          },
        ],
      },
    });
  });

  it("仅设置单元格文字颜色（无底色）的表格归类为带「自定义着色」摘要的复杂表格保留块，并阻断未传 --force 的覆写/替换/删除", async () => {
    const server = await harness.startServer();
    const nodeId = "nodeTableTextColorOpaque01";
    server.setDocument({
      nodeId,
      title: "纯文字着色表格保护测试",
      baseVersion: 9,
      packageContent: buildAdocPackage([
        [
          "table",
          { uuid: "blk-text-color-table", colsWidth: [160, 200] },
          [
            "tr",
            { uuid: "tr-tc-1" },
            buildLeafCell("tc-tc-1", "p-tc-1", "项目", { leafAttrs: { bold: true } }),
            buildLeafCell("tc-tc-2", "p-tc-2", "风险等级", { leafAttrs: { bold: true } }),
          ],
          [
            "tr",
            { uuid: "tr-tc-2" },
            buildLeafCell("tc-tc-3", "p-tc-3", "核心链路"),
            buildLeafCell("tc-tc-4", "p-tc-4", "高风险", {
              leafAttrs: { color: "#BB2626" },
            }),
          ],
        ],
        [
          "table",
          { uuid: "blk-link-text-color-table", colsWidth: [240] },
          [
            "tr",
            { uuid: "tr-ltc-1" },
            [
              "tc",
              { uuid: "tc-ltc-1" },
              [
                "p",
                { uuid: "p-ltc-1" },
                ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, ""]],
                [
                  "a",
                  { href: "https://example.com/spec", uuid: "a-ltc-1" },
                  [
                    "span",
                    { "data-type": "text" },
                    ["span", { "data-type": "leaf", color: "#1564DC" }, "蓝字链接"],
                  ],
                ],
                ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, ""]],
              ],
            ],
          ],
        ],
      ]),
    });

    const env = createTestEnv(server);
    const readRes = await runCli(
      ["doc", "read", nodeId, "--format", "json", "--omit-raw"],
      { env },
    );
    expect(readRes.exitCode, readRes.stdout).toBe(0);
    const readData = JSON.parse(readRes.stdout).data;
    expect(readData.opaqueBlockCount).toBe(2);
    expect(readData.hasOpaqueBlocks).toBe(true);

    const [textColorBlock, linkColorBlock] = readData.blocks;
    expect(textColorBlock).toMatchObject({
      blockId: "blk-text-color-table",
      type: "table",
      opaque: true,
      opaqueReason: "block_table",
      opaqueSubtype: "complex_table",
      opaqueSummary: "2行×2列，自定义着色 · 首行：项目 | 风险等级",
      table: {
        rowCount: 2,
        columnCount: 2,
        cells: [
          expect.objectContaining({
            row: 1,
            column: 1,
            background: null,
            textColor: null,
            textColors: [],
          }),
          expect.objectContaining({
            row: 1,
            column: 2,
            background: null,
            textColor: null,
            textColors: [],
          }),
          expect.objectContaining({
            row: 2,
            column: 1,
            background: null,
            textColor: null,
            textColors: [],
          }),
          expect.objectContaining({
            row: 2,
            column: 2,
            textPreview: "高风险",
            background: null,
            textColor: "#BB2626",
            textColors: ["#BB2626"],
            hasMixedTextColors: false,
          }),
        ],
      },
    });

    expect(linkColorBlock).toMatchObject({
      blockId: "blk-link-text-color-table",
      type: "table",
      opaque: true,
      opaqueReason: "block_table",
      opaqueSubtype: "complex_table",
      opaqueSummary: "1行×1列，自定义着色 · 首行：蓝字链接",
      table: {
        rowCount: 1,
        columnCount: 1,
        cells: [
          {
            row: 1,
            column: 1,
            rowSpan: 1,
            colSpan: 1,
            textPreview: "蓝字链接",
            background: null,
            textColor: "#1564DC",
            textColors: ["#1564DC"],
            hasMixedTextColors: false,
          },
        ],
      },
    });

    const overwriteRes = await runCli(
      [
        "doc",
        "update",
        nodeId,
        "--mode",
        "overwrite",
        "--revision",
        "9",
        "--content",
        "尝试覆写纯文字着色表格",
        "--yes",
      ],
      { env },
    );
    expect(overwriteRes.exitCode).toBe(4);
    expect(JSON.parse(overwriteRes.stdout)).toMatchObject({
      ok: false,
      errorCode: "UNSUPPORTED_OVERWRITE_RISK",
      details: { opaqueBlockCount: 2 },
    });

    const replaceRes = await runCli(
      [
        "doc",
        "update",
        nodeId,
        "--mode",
        "replace",
        "--block-id",
        "blk-text-color-table",
        "--revision",
        "9",
        "--content",
        "替换为普通段落",
        "--yes",
      ],
      { env },
    );
    expect(replaceRes.exitCode).toBe(4);
    expect(JSON.parse(replaceRes.stdout)).toMatchObject({
      ok: false,
      errorCode: "OPAQUE_BLOCK_PROTECTED",
    });

    const deleteRes = await runCli(
      [
        "doc",
        "update",
        nodeId,
        "--mode",
        "delete",
        "--block-id",
        "blk-text-color-table",
        "--revision",
        "9",
        "--yes",
      ],
      { env },
    );
    expect(deleteRes.exitCode).toBe(4);
    expect(JSON.parse(deleteRes.stdout)).toMatchObject({
      ok: false,
      errorCode: "OPAQUE_BLOCK_PROTECTED",
    });

    expect(server.wsConnections).toHaveLength(0);
  });

  it("清除全部自定义底色与文字颜色（含网页端清色残留 fill:null / fill:'' / color:'' / color:null）后自动恢复为无损简单表格，且合并格清色后摘要不再误报「自定义着色」", async () => {
    const server = await harness.startServer();
    const simpleRestoredNodeId = "nodeTableClearedSimple01";
    server.setDocument({
      nodeId: simpleRestoredNodeId,
      title: "清色后恢复简单表格测试",
      baseVersion: 12,
      packageContent: buildAdocPackage([
        [
          "table",
          { uuid: "blk-cleared-table", colsWidth: [180, 180] },
          [
            "tr",
            { uuid: "tr-clr-1" },
            buildLeafCell("tc-clr-1", "p-clr-1", "列一", {
              tcAttrs: { colSpan: 1, rowSpan: 1, fill: "" },
              leafAttrs: { bold: true, color: "" },
            }),
            buildLeafCell("tc-clr-2", "p-clr-2", "列二", {
              tcAttrs: { colSpan: 1, rowSpan: 1, fill: null },
              leafAttrs: { bold: true, color: null },
            }),
          ],
          [
            "tr",
            { uuid: "tr-clr-2" },
            tableStyleFixture.nativeWebUiClearArtifacts.compactedCell,
            buildLeafCell("tc-clr-4", "p-clr-4", "已清除", {
              tcAttrs: { colSpan: 1, rowSpan: 1 },
            }),
          ],
        ],
      ]),
    });

    const env = createTestEnv(server);
    const jsonRes = await runCli(
      ["doc", "read", simpleRestoredNodeId, "--format", "json", "--omit-raw"],
      { env },
    );
    expect(jsonRes.exitCode, jsonRes.stdout).toBe(0);
    const jsonData = JSON.parse(jsonRes.stdout).data;
    expect(jsonData.opaqueBlockCount).toBe(0);
    expect(jsonData.hasOpaqueBlocks).toBe(false);
    expect(jsonData.markdown).toBe(
      ["| 列一 | 列二 |", "| --- | --- |", "| 状态：待评审 | 已清除 |"].join("\n"),
    );
    expect(jsonData.blocks[0]).toMatchObject({
      blockId: "blk-cleared-table",
      type: "table",
      opaque: false,
      table: {
        rowCount: 2,
        columnCount: 2,
        cells: [
          {
            row: 1,
            column: 1,
            rowSpan: 1,
            colSpan: 1,
            textPreview: "列一",
            background: null,
            textColor: null,
            textColors: [],
            hasMixedTextColors: false,
          },
          {
            row: 1,
            column: 2,
            rowSpan: 1,
            colSpan: 1,
            textPreview: "列二",
            background: null,
            textColor: null,
            textColors: [],
            hasMixedTextColors: false,
          },
          {
            row: 2,
            column: 1,
            rowSpan: 1,
            colSpan: 1,
            textPreview: "状态：待评审",
            background: null,
            textColor: null,
            textColors: [],
            hasMixedTextColors: false,
          },
          {
            row: 2,
            column: 2,
            rowSpan: 1,
            colSpan: 1,
            textPreview: "已清除",
            background: null,
            textColor: null,
            textColors: [],
            hasMixedTextColors: false,
          },
        ],
      },
    });

    // 验证恢复为普通简单表格后 Markdown 往返无损且无需 --force
    const roundtripRes = await runCli(
      [
        "doc",
        "update",
        simpleRestoredNodeId,
        "--mode",
        "overwrite",
        "--revision",
        "12",
        "--content",
        jsonData.markdown,
        "--yes",
      ],
      { env },
    );
    expect(roundtripRes.exitCode, roundtripRes.stdout).toBe(0);
    expect(JSON.parse(roundtripRes.stdout)).toMatchObject({
      ok: true,
      data: { applied: true, verified: true, requiresForce: false },
    });
    const afterRoundtripRes = await runCli(
      ["doc", "read", simpleRestoredNodeId, "--format", "markdown"],
      { env },
    );
    expect(afterRoundtripRes.exitCode).toBe(0);
    expect(JSON.parse(afterRoundtripRes.stdout).data.markdown).toBe(
      jsonData.markdown,
    );

    // 合并单元格保留清色残留（fill:null / color:""）时，不误报「自定义着色」；不规则表格安全省略 table 元数据
    const mergedClearedNodeId = "nodeTableClearedMerged02";
    server.setDocument({
      nodeId: mergedClearedNodeId,
      title: "合并表格清色残留与不规则表格测试",
      baseVersion: 5,
      packageContent: buildAdocPackage([
        [
          "table",
          { uuid: "blk-merged-cleared", colsWidth: [200, 200] },
          [
            "tr",
            { uuid: "tr-mc-1" },
            buildLeafCell("tc-mc-1", "p-mc-1", "合并头", {
              tcAttrs: { colSpan: 2, rowSpan: 1, fill: null },
              leafAttrs: { color: "" },
            }),
          ],
          [
            "tr",
            { uuid: "tr-mc-2" },
            buildLeafCell("tc-mc-2", "p-mc-2", "左"),
            buildLeafCell("tc-mc-3", "p-mc-3", "右"),
          ],
        ],
        [
          "table",
          { uuid: "blk-ragged-table" },
          [
            "tr",
            { uuid: "tr-rg-1" },
            buildLeafCell("tc-rg-1", "p-rg-1", "A"),
            buildLeafCell("tc-rg-2", "p-rg-2", "B"),
          ],
          [
            "tr",
            { uuid: "tr-rg-2" },
            buildLeafCell("tc-rg-3", "p-rg-3", "仅一列"),
          ],
        ],
      ]),
    });

    const mergedRes = await runCli(
      ["doc", "read", mergedClearedNodeId, "--format", "json", "--omit-raw"],
      { env },
    );
    expect(mergedRes.exitCode, mergedRes.stdout).toBe(0);
    const [mergedBlock, raggedBlock] = JSON.parse(mergedRes.stdout).data.blocks;
    expect(mergedBlock).toMatchObject({
      blockId: "blk-merged-cleared",
      opaque: true,
      opaqueSubtype: "complex_table",
      opaqueSummary: "2行×2列，含合并单元格 · 首行：合并头",
      table: {
        rowCount: 2,
        columnCount: 2,
        cells: [
          expect.objectContaining({
            row: 1,
            column: 1,
            colSpan: 2,
            rowSpan: 1,
            background: null,
            textColor: null,
            textColors: [],
            hasMixedTextColors: false,
          }),
          expect.objectContaining({ row: 2, column: 1, background: null }),
          expect.objectContaining({ row: 2, column: 2, background: null }),
        ],
      },
    });
    expect(mergedBlock.opaqueSummary).not.toContain("自定义着色");

    expect(raggedBlock).toMatchObject({
      blockId: "blk-ragged-table",
      type: "table",
      opaque: true,
      opaqueSubtype: "complex_table",
    });
    expect(raggedBlock).not.toHaveProperty("table");
  });

  it("严格白名单拦截单元格叶子上的未建模样式（underline / backgroundColor / fontSize），未传 --force 阻断覆写，清除后恢复简单表格", async () => {
    const server = await harness.startServer();
    const styledNodeId = "nodeTableLeafWhitelist01";
    server.setDocument({
      nodeId: styledNodeId,
      title: "单元格叶子样式严格白名单测试",
      baseVersion: 6,
      packageContent: buildAdocPackage([
        [
          "table",
          { uuid: "blk-underline-table", colsWidth: [160, 200] },
          [
            "tr",
            { uuid: "tr-ul-1" },
            buildLeafCell("tc-ul-1", "p-ul-1", "字段", { leafAttrs: { bold: true } }),
            buildLeafCell("tc-ul-2", "p-ul-2", "说明", { leafAttrs: { bold: true } }),
          ],
          [
            "tr",
            { uuid: "tr-ul-2" },
            buildLeafCell("tc-ul-3", "p-ul-3", "下划线项"),
            buildLeafCell("tc-ul-4", "p-ul-4", "重点核对", {
              leafAttrs: { underline: { value: "single" } },
            }),
          ],
        ],
        [
          "table",
          { uuid: "blk-bg-leaf-table", colsWidth: [160, 200] },
          [
            "tr",
            { uuid: "tr-bg-1" },
            buildLeafCell("tc-bg-1", "p-bg-1", "项", { leafAttrs: { bold: true } }),
            buildLeafCell("tc-bg-2", "p-bg-2", "高亮文字", { leafAttrs: { bold: true } }),
          ],
          [
            "tr",
            { uuid: "tr-bg-2" },
            buildLeafCell("tc-bg-3", "p-bg-3", "A"),
            buildLeafCell("tc-bg-4", "p-bg-4", "荧光底色", {
              leafAttrs: { backgroundColor: "#FFF3CE" },
            }),
          ],
        ],
        [
          "table",
          { uuid: "blk-fontsize-table", colsWidth: [160, 200] },
          [
            "tr",
            { uuid: "tr-fs-1" },
            buildLeafCell("tc-fs-1", "p-fs-1", "项", { leafAttrs: { bold: true } }),
            buildLeafCell("tc-fs-2", "p-fs-2", "字号", { leafAttrs: { bold: true } }),
          ],
          [
            "tr",
            { uuid: "tr-fs-2" },
            buildLeafCell("tc-fs-3", "p-fs-3", "B"),
            buildLeafCell("tc-fs-4", "p-fs-4", "大字强调", {
              leafAttrs: { fontSize: 18 },
            }),
          ],
        ],
      ]),
    });

    const env = createTestEnv(server);
    const readRes = await runCli(
      ["doc", "read", styledNodeId, "--format", "json", "--omit-raw"],
      { env },
    );
    expect(readRes.exitCode, readRes.stdout).toBe(0);
    const readData = JSON.parse(readRes.stdout).data;
    expect(readData.opaqueBlockCount).toBe(3);
    expect(readData.hasOpaqueBlocks).toBe(true);

    const [ulBlock, bgLeafBlock, fsBlock] = readData.blocks;
    expect(ulBlock).toMatchObject({
      blockId: "blk-underline-table",
      type: "table",
      opaque: true,
      opaqueSubtype: "complex_table",
      opaqueSummary: "2行×2列，自定义文字样式 · 首行：字段 | 说明",
    });
    expect(bgLeafBlock).toMatchObject({
      blockId: "blk-bg-leaf-table",
      type: "table",
      opaque: true,
      opaqueSubtype: "complex_table",
      opaqueSummary: "2行×2列，自定义文字样式 · 首行：项 | 高亮文字",
    });
    expect(fsBlock).toMatchObject({
      blockId: "blk-fontsize-table",
      type: "table",
      opaque: true,
      opaqueSubtype: "complex_table",
      opaqueSummary: "2行×2列，自定义文字样式 · 首行：项 | 字号",
    });

    const overwriteRes = await runCli(
      [
        "doc",
        "update",
        styledNodeId,
        "--mode",
        "overwrite",
        "--revision",
        "6",
        "--content",
        "尝试覆写含未建模叶子样式的表格",
        "--yes",
      ],
      { env },
    );
    expect(overwriteRes.exitCode).toBe(4);
    expect(JSON.parse(overwriteRes.stdout)).toMatchObject({
      ok: false,
      errorCode: "UNSUPPORTED_OVERWRITE_RISK",
      details: { opaqueBlockCount: 3 },
    });
    expect(server.wsConnections).toHaveLength(0);

    // 清除或移除非白名单叶子样式后，仅保留 bold/italic/strike 与空残留时自动恢复为无损简单表格
    const clearedNodeId = "nodeTableLeafWhitelistCleared02";
    server.setDocument({
      nodeId: clearedNodeId,
      title: "单元格叶子样式清除恢复测试",
      baseVersion: 7,
      packageContent: buildAdocPackage([
        [
          "table",
          { uuid: "blk-cleared-leaf-style", colsWidth: [160, 200] },
          [
            "tr",
            { uuid: "tr-cl-1" },
            buildLeafCell("tc-cl-1", "p-cl-1", "字段", {
              leafAttrs: { bold: true, underline: false, color: "" },
            }),
            buildLeafCell("tc-cl-2", "p-cl-2", "说明", {
              leafAttrs: { bold: true, backgroundColor: "", fontSize: null },
            }),
          ],
          [
            "tr",
            { uuid: "tr-cl-2" },
            buildLeafCell("tc-cl-3", "p-cl-3", "普通", {
              leafAttrs: { italic: true, strike: false, color: null },
            }),
            buildLeafCell("tc-cl-4", "p-cl-4", "已清除", {
              leafAttrs: { bold: null, italic: null, strike: null },
            }),
          ],
        ],
      ]),
    });

    const clearedReadRes = await runCli(
      ["doc", "read", clearedNodeId, "--format", "json", "--omit-raw"],
      { env },
    );
    expect(clearedReadRes.exitCode, clearedReadRes.stdout).toBe(0);
    const clearedData = JSON.parse(clearedReadRes.stdout).data;
    expect(clearedData.opaqueBlockCount).toBe(0);
    expect(clearedData.hasOpaqueBlocks).toBe(false);
    expect(clearedData.blocks[0]).toMatchObject({
      blockId: "blk-cleared-leaf-style",
      type: "table",
      opaque: false,
    });
    expect(clearedData.markdown).toBe(
      ["| 字段 | 说明 |", "| --- | --- |", "| *普通* | 已清除 |"].join("\n"),
    );

    const clearedOverwriteRes = await runCli(
      [
        "doc",
        "update",
        clearedNodeId,
        "--mode",
        "overwrite",
        "--revision",
        "7",
        "--content",
        clearedData.markdown,
        "--yes",
      ],
      { env },
    );
    expect(clearedOverwriteRes.exitCode, clearedOverwriteRes.stdout).toBe(0);
    expect(JSON.parse(clearedOverwriteRes.stdout)).toMatchObject({
      ok: true,
      data: { applied: true, verified: true, requiresForce: false },
    });

    // wrapper span[data-type="text"] 上的非颜色样式属性（如 fontSize）也应一致触发自定义文字样式保护
    const wrapperStyledNodeId = "nodeTableWrapperSpanStyle03";
    server.setDocument({
      nodeId: wrapperStyledNodeId,
      title: "文本包裹 span 非颜色样式保护测试",
      baseVersion: 8,
      packageContent: buildAdocPackage([
        [
          "table",
          { uuid: "blk-wrapper-style-table", colsWidth: [160, 200] },
          [
            "tr",
            { uuid: "tr-ws-1" },
            buildLeafCell("tc-ws-1", "p-ws-1", "项", { leafAttrs: { bold: true } }),
            buildLeafCell("tc-ws-2", "p-ws-2", "值", { leafAttrs: { bold: true } }),
          ],
          [
            "tr",
            { uuid: "tr-ws-2" },
            buildLeafCell("tc-ws-3", "p-ws-3", "包裹字号"),
            [
              "tc",
              { uuid: "tc-ws-4" },
              [
                "p",
                { uuid: "p-ws-4" },
                [
                  "span",
                  { "data-type": "text", fontSize: 18 },
                  ["span", { "data-type": "leaf" }, "大字包裹"],
                ],
              ],
            ],
          ],
        ],
      ]),
    });

    const wrapperReadRes = await runCli(
      ["doc", "read", wrapperStyledNodeId, "--format", "json", "--omit-raw"],
      { env },
    );
    expect(wrapperReadRes.exitCode, wrapperReadRes.stdout).toBe(0);
    const wrapperData = JSON.parse(wrapperReadRes.stdout).data;
    expect(wrapperData.opaqueBlockCount).toBe(1);
    expect(wrapperData.blocks[0]).toMatchObject({
      blockId: "blk-wrapper-style-table",
      type: "table",
      opaque: true,
      opaqueSubtype: "complex_table",
      opaqueSummary: "2行×2列，自定义文字样式 · 首行：项 | 值",
    });
  });
});
