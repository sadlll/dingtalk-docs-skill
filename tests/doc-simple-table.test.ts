import { afterEach, describe, expect, it } from "vitest";
import { runCli } from "../src/cli/run-cli.js";
import { buildAdocPackage } from "./helpers/fake-alidocs-http.js";
import { createTestServerHarness } from "./helpers/test-env.js";

const harness = createTestServerHarness({
  tempDirPrefix: "dtdoc-simple-table-test-",
  cookieHeader:
    "doc_atoken=DOC_ATOKEN_TABLE_SECRET_112233; XSRF-TOKEN=XSRF_TABLE_SECRET_445566",
});
const createTestEnv = harness.createTestEnv;

function buildTextCell(
  tcUuid: string,
  pUuid: string,
  text: string,
  options: { bold?: boolean; tcAttrs?: Record<string, unknown> } = {},
): unknown[] {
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

afterEach(async () => {
  await harness.cleanup();
});

describe("简单表格（GFM ↔ 原生 table/tr/tc）双向读写与复杂表格白名单保护 (#11)", () => {
  it("读取原生简单表格（含表头加粗、行内格式、<br> 换行与竖线转义）还原为标准 GFM 表格并附带稳定 blockId", async () => {
    const server = await harness.startServer();

    const nodeId = "nodeReadSimpleTable001";
    server.setDocument({
      nodeId,
      title: "迭代验收表格",
      baseVersion: 5,
      packageContent: buildAdocPackage([
        [
          "h1",
          { uuid: "blk-title" },
          ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, "验收清单"]],
        ],
        [
          "table",
          { uuid: "blk-simple-table", colsWidth: [160, 260, 240] },
          [
            "tr",
            { uuid: "tr-head" },
            buildTextCell("tc-h1", "p-h1", "模块", {
              bold: true,
              tcAttrs: { colSpan: 1, rowSpan: 1 },
            }),
            buildTextCell("tc-h2", "p-h2", "规则说明", { bold: true }),
            buildTextCell("tc-h3", "p-h3", "参考链接", { bold: true }),
          ],
          [
            "tr",
            { uuid: "tr-row1" },
            [
              "tc",
              { uuid: "tc-r1c1" },
              [
                "p",
                { uuid: "p-r1c1" },
                [
                  "span",
                  { "data-type": "text" },
                  ["span", { "data-type": "leaf", bold: true }, "认证"],
                  ["span", { "data-type": "leaf" }, " & "],
                  ["span", { "data-type": "leaf", italic: true }, "会话"],
                ],
              ],
            ],
            [
              "tc",
              { uuid: "tc-r1c2" },
              [
                "p",
                { uuid: "p-r1c2" },
                ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, "支持 A | B"]],
                ["br", {}],
                ["inlineCode", {}, "a|b"],
                [
                  "span",
                  { "data-type": "text" },
                  ["span", { "data-type": "leaf" }, " 与 "],
                  ["span", { "data-type": "leaf", strike: true }, "旧规则"],
                ],
              ],
            ],
            [
              "tc",
              { uuid: "tc-r1c3" },
              [
                "p",
                { uuid: "p-r1c3" },
                ["a", { href: "https://example.com/spec" }, "设计文档"],
              ],
            ],
          ],
        ],
      ]),
    });

    const env = createTestEnv(server);

    const mdRes = await runCli(["doc", "read", nodeId, "--format", "markdown"], {
      env,
    });
    expect(mdRes.exitCode).toBe(0);
    const mdBody = JSON.parse(mdRes.stdout);
    expect(mdBody.ok).toBe(true);
    expect(mdBody.data.opaqueBlockCount).toBe(0);
    expect(mdBody.data.hasOpaqueBlocks).toBe(false);
    expect(mdBody.data.markdown).toBe(
      [
        "# 验收清单",
        "",
        "| 模块 | 规则说明 | 参考链接 |",
        "| --- | --- | --- |",
        "| **认证** & *会话* | 支持 A \\| B<br>`a\\|b` 与 ~~旧规则~~ | [设计文档](https://example.com/spec) |",
      ].join("\n"),
    );

    const withIdsRes = await runCli(
      ["doc", "read", nodeId, "--format", "markdown", "--with-ids"],
      { env },
    );
    expect(withIdsRes.exitCode).toBe(0);
    const withIdsBody = JSON.parse(withIdsRes.stdout);
    expect(withIdsBody.data.markdown).toContain(
      "<!-- block:blk-simple-table type:table -->\n| 模块 | 规则说明 | 参考链接 |",
    );

    const jsonRes = await runCli(["doc", "read", nodeId, "--format", "json"], {
      env,
    });
    expect(jsonRes.exitCode).toBe(0);
    const jsonBody = JSON.parse(jsonRes.stdout);
    const tableBlock = jsonBody.data.blocks[1];
    expect(tableBlock).toMatchObject({
      index: 1,
      blockId: "blk-simple-table",
      tag: "table",
      type: "table",
      opaque: false,
    });
    expect(tableBlock.text).toContain("模块 | 规则说明 | 参考链接");
    expect(tableBlock.text).toContain("认证 & 会话");
  });

  it("严格白名单保护复杂表格（合并单元格、着色/样式、多段落/列表/代码块/图片/批注、不一致列数与 sr:true 分栏），读侧输出占位注释且 overwrite 返回 UNSUPPORTED_OVERWRITE_RISK", async () => {
    const server = await harness.startServer();

    const nodeId = "nodeReadComplexTables001";
    server.setDocument({
      nodeId,
      title: "复杂表格白名单保护测试",
      baseVersion: 3,
      packageContent: buildAdocPackage([
        // 1. 合并单元格（colSpan: 2）
        [
          "table",
          { uuid: "tbl-colspan", colsWidth: [200, 200] },
          [
            "tr",
            { uuid: "tr-cs-1" },
            buildTextCell("tc-cs-1", "p-cs-1", "合并表头", {
              tcAttrs: { colSpan: 2 },
            }),
          ],
          [
            "tr",
            { uuid: "tr-cs-2" },
            buildTextCell("tc-cs-2a", "p-cs-2a", "左"),
            buildTextCell("tc-cs-2b", "p-cs-2b", "右"),
          ],
        ],
        // 2. 合并单元格（rowSpan: 2 / vMerge）
        [
          "table",
          { uuid: "tbl-rowspan", colsWidth: [200, 200] },
          [
            "tr",
            { uuid: "tr-rs-1" },
            buildTextCell("tc-rs-1a", "p-rs-1a", "纵向合并", {
              tcAttrs: { rowSpan: 2 },
            }),
            buildTextCell("tc-rs-1b", "p-rs-1b", "第一行"),
          ],
          [
            "tr",
            { uuid: "tr-rs-2" },
            buildTextCell("tc-rs-2a", "p-rs-2a", "", {
              tcAttrs: { vMerge: "continue" },
            }),
            buildTextCell("tc-rs-2b", "p-rs-2b", "第二行"),
          ],
        ],
        // 3. 单元格自定义背景色 / 样式
        [
          "table",
          { uuid: "tbl-bgcolor", colsWidth: [200, 200] },
          [
            "tr",
            { uuid: "tr-bg-1" },
            buildTextCell("tc-bg-1a", "p-bg-1a", "带底色", {
              tcAttrs: { bgcolor: "#FFF2CC" },
            }),
            buildTextCell("tc-bg-1b", "p-bg-1b", "普通"),
          ],
        ],
        // 4. 单元格内多段落
        [
          "table",
          { uuid: "tbl-multi-p", colsWidth: [200, 200] },
          [
            "tr",
            { uuid: "tr-mp-1" },
            [
              "tc",
              { uuid: "tc-mp-1a" },
              ["p", { uuid: "p-mp-1" }, ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, "第一段"]]],
              ["p", { uuid: "p-mp-2" }, ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, "第二段"]]],
            ],
            buildTextCell("tc-mp-1b", "p-mp-1b", "单段"),
          ],
        ],
        // 5. 单元格内嵌套列表
        [
          "table",
          { uuid: "tbl-nested-list", colsWidth: [200, 200] },
          [
            "tr",
            { uuid: "tr-nl-1" },
            [
              "tc",
              { uuid: "tc-nl-1a" },
              [
                "p",
                {
                  uuid: "p-nl-1",
                  list: { listId: "lst-1", level: 0, isOrdered: false },
                },
                ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, "列表项"]],
              ],
            ],
            buildTextCell("tc-nl-1b", "p-nl-1b", "普通"),
          ],
        ],
        // 6. 单元格内代码块
        [
          "table",
          { uuid: "tbl-nested-code", colsWidth: [200, 200] },
          [
            "tr",
            { uuid: "tr-nc-1" },
            [
              "tc",
              { uuid: "tc-nc-1a" },
              ["code", { uuid: "code-in-tc", syntax: "ts", code: "const x = 1;" }],
            ],
            buildTextCell("tc-nc-1b", "p-nc-1b", "普通"),
          ],
        ],
        // 7. 单元格内图片
        [
          "table",
          { uuid: "tbl-nested-img", colsWidth: [200, 200] },
          [
            "tr",
            { uuid: "tr-ni-1" },
            [
              "tc",
              { uuid: "tc-ni-1a" },
              [
                "p",
                { uuid: "p-ni-1" },
                ["img", { uuid: "img-in-tc", src: "https://example.com/a.png" }],
              ],
            ],
            buildTextCell("tc-ni-1b", "p-ni-1b", "普通"),
          ],
        ],
        // 8. 单元格内批注锚点
        [
          "table",
          { uuid: "tbl-comment", colsWidth: [200, 200] },
          [
            "tr",
            { uuid: "tr-cm-1" },
            [
              "tc",
              { uuid: "tc-cm-1a" },
              [
                "p",
                { uuid: "p-cm-1" },
                [
                  "span",
                  { "data-type": "text" },
                  ["span", { "data-type": "leaf", commentIds: ["cmt-1"] }, "带批注"],
                ],
              ],
            ],
            buildTextCell("tc-cm-1b", "p-cm-1b", "普通"),
          ],
        ],
        // 9. sr: true 分栏布局
        [
          "table",
          { uuid: "tbl-columns", sr: true, colsWidth: [300, 300] },
          [
            "tr",
            { uuid: "tr-col-1" },
            buildTextCell("tc-col-1a", "p-col-1a", "左栏"),
            buildTextCell("tc-col-1b", "p-col-1b", "右栏"),
          ],
        ],
        // 10. 各行列数不一致
        [
          "table",
          { uuid: "tbl-ragged" },
          [
            "tr",
            { uuid: "tr-rag-1" },
            buildTextCell("tc-rag-1a", "p-rag-1a", "A"),
            buildTextCell("tc-rag-1b", "p-rag-1b", "B"),
          ],
          [
            "tr",
            { uuid: "tr-rag-2" },
            buildTextCell("tc-rag-2a", "p-rag-2a", "仅一列"),
          ],
        ],
      ]),
    });

    const env = createTestEnv(server);

    const readRes = await runCli(["doc", "read", nodeId, "--format", "markdown"], {
      env,
    });
    expect(readRes.exitCode).toBe(0);
    const readData = JSON.parse(readRes.stdout).data;
    expect(readData.blockCount).toBe(10);
    expect(readData.opaqueBlockCount).toBe(10);
    expect(readData.hasOpaqueBlocks).toBe(true);
    expect(readData.markdown).toBe(
      [
        '<!-- block:tbl-colspan type:table subtype:complex_table summary:"2行×2列，含合并单元格 · 首行：合并表头" -->',
        '<!-- block:tbl-rowspan type:table subtype:complex_table summary:"2行×2列，含合并单元格 · 首行：纵向合并 | 第一行" -->',
        '<!-- block:tbl-bgcolor type:table subtype:complex_table summary:"1行×2列，自定义着色 · 首行：带底色 | 普通" -->',
        '<!-- block:tbl-multi-p type:table subtype:complex_table summary:"1行×2列，单元格多块 · 首行：第一段 第二段 | 单段" -->',
        '<!-- block:tbl-nested-list type:table subtype:complex_table summary:"1行×2列，含复杂样式、结构或内容 · 首行：列表项 | 普通" -->',
        '<!-- block:tbl-nested-code type:table subtype:complex_table summary:"1行×2列，含复杂样式、结构或内容 · 首行：const x = 1; | 普通" -->',
        '<!-- block:tbl-nested-img type:table subtype:complex_table summary:"1行×2列，含复杂样式、结构或内容 · 首行：普通" -->',
        '<!-- block:tbl-comment type:table subtype:complex_table summary:"1行×2列，含复杂样式、结构或内容 · 首行：带批注 | 普通" -->',
        '<!-- block:tbl-columns type:columns subtype:columns summary:"1行×2列，分栏布局 · 首行：左栏 | 右栏" -->',
        '<!-- block:tbl-ragged type:table subtype:complex_table summary:"2行×2列，含复杂样式、结构或内容 · 首行：A | B" -->',
      ].join("\n\n"),
    );

    const overwriteRes = await runCli(
      [
        "doc",
        "update",
        nodeId,
        "--mode",
        "overwrite",
        "--revision",
        "3",
        "--content",
        "尝试覆写复杂表格文档",
        "--yes",
      ],
      { env },
    );
    expect(overwriteRes.exitCode).toBe(4);
    const overwriteBody = JSON.parse(overwriteRes.stdout);
    expect(overwriteBody).toMatchObject({
      ok: false,
      errorCode: "UNSUPPORTED_OVERWRITE_RISK",
      details: {
        opaqueBlockCount: 10,
      },
    });
    expect(server.wsConnections).toHaveLength(0);
  });

  it("doc update --mode append 将标准 GFM 表格写入为原生 table/tr/tc（含自动估算 colsWidth、表头加粗、行内格式、<br> 与 \\| 转义），并通过写后纯 HTTP 回读校验与无损读回", async () => {
    const server = await harness.startServer();

    const nodeId = "nodeAppendSimpleTable001";
    server.setDocument({
      nodeId,
      title: "方案设计",
      baseVersion: 2,
      packageContent: buildAdocPackage([
        [
          "h1",
          { uuid: "blk-h1" },
          ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, "背景"]],
        ],
      ]),
    });

    const env = createTestEnv(server);
    const markdown = [
      "以下为字段映射表：",
      "| 字段 | 详细说明与约束规则（含较长描述用于测试列宽估算） | 示例 |",
      "| --- | :--- | ---: |",
      "| **id** | 主键，支持 A \\| B<br>行内代码 `x\\|y` 与 `<br>` | *u_01* |",
      "| ~~old~~ | 参考 [接口规范](https://example.com/api) | `v2` |",
    ].join("\n");

    const updateRes = await runCli(
      [
        "doc",
        "update",
        nodeId,
        "--mode",
        "append",
        "--revision",
        "2",
        "--content",
        markdown,
        "--yes",
      ],
      { env },
    );

    expect(updateRes.exitCode).toBe(0);
    const updateBody = JSON.parse(updateRes.stdout);
    expect(updateBody.ok).toBe(true);
    expect(updateBody.data.baseRevision).toBe(2);
    expect(updateBody.data.newRevision).toBe(3);
    expect(updateBody.data.verified).toBe(true);
    expect(updateBody.data.addedBlocks).toHaveLength(2);
    expect(updateBody.data.addedBlocks[0].type).toBe("paragraph");
    expect(updateBody.data.addedBlocks[1]).toMatchObject({
      type: "table",
      opaque: false,
    });

    // 验证 WebSocket /s/delta 帧中写入的原生 table/tr/tc/p 结构、colsWidth 与表头加粗
    expect(server.wsConnections).toHaveLength(1);
    const deltaFrame = server.wsConnections[0]!.frames
      .filter((f) => f.direction === "inbound")
      .map((f) => f.frame)
      .find((f) => f.path === "/s/delta");
    expect(deltaFrame).toBeDefined();
    const deltaPayload = deltaFrame!.payload as Record<string, unknown>;
    const ops = JSON.parse(String(deltaPayload.operations)) as Array<{
      value: { t: number; p: number[]; n: unknown[] };
    }>;
    expect(ops).toHaveLength(2);

    const tableNode = ops[1]!.value.n;
    expect(tableNode[0]).toBe("table");
    const tableAttrs = tableNode[1] as { uuid: string; colsWidth: number[] };
    expect(typeof tableAttrs.uuid).toBe("string");
    expect(tableAttrs.colsWidth).toHaveLength(3);
    for (const width of tableAttrs.colsWidth) {
      expect(typeof width).toBe("number");
      expect(width).toBeGreaterThanOrEqual(80);
    }
    // 第二列内容最长，自动估算列宽应大于第一列和第三列
    expect(tableAttrs.colsWidth[1]!).toBeGreaterThan(tableAttrs.colsWidth[0]!);
    expect(tableAttrs.colsWidth[1]!).toBeGreaterThan(tableAttrs.colsWidth[2]!);

    // 验证行标签 tr、单元格标签 tc（非 td）及表头行默认加粗
    const rows = tableNode.slice(2) as unknown[][];
    expect(rows).toHaveLength(3);
    for (const row of rows) {
      expect(row[0]).toBe("tr");
      const cells = row.slice(2) as unknown[][];
      expect(cells).toHaveLength(3);
      for (const cell of cells) {
        expect(cell[0]).toBe("tc");
        const cellChildren = cell.slice(2) as unknown[][];
        expect(cellChildren).toHaveLength(1);
        expect(cellChildren[0]![0]).toBe("p");
      }
    }
    const firstHeaderCellP = (rows[0]![2] as unknown[])[2] as unknown[];
    const firstHeaderSpanText = firstHeaderCellP[2] as unknown[];
    const firstHeaderLeaf = firstHeaderSpanText[2] as unknown[];
    expect(firstHeaderLeaf[1]).toMatchObject({
      "data-type": "leaf",
      bold: true,
    });
    expect(firstHeaderLeaf[2]).toBe("字段");

    // 纯 HTTP 回读验证双向无损往返
    const readRes = await runCli(["doc", "read", nodeId, "--format", "markdown"], {
      env,
    });
    expect(readRes.exitCode).toBe(0);
    const readData = JSON.parse(readRes.stdout).data;
    expect(readData.opaqueBlockCount).toBe(0);
    expect(readData.markdown).toBe(
      [
        "# 背景",
        "",
        "以下为字段映射表：",
        "",
        "| 字段 | 详细说明与约束规则（含较长描述用于测试列宽估算） | 示例 |",
        "| --- | --- | --- |",
        "| **id** | 主键，支持 A \\| B<br>行内代码 `x\\|y` 与 `<br>` | *u_01* |",
        "| ~~old~~ | 参考 [接口规范](https://example.com/api) | `v2` |",
      ].join("\n"),
    );
  });

  it("写入简单表格后若服务端 ack 但未落盘，写后纯 HTTP 回读校验返回 WRITE_VERIFICATION_FAILED", async () => {
    const server = await harness.startServer();

    const nodeId = "nodeAppendTableVerifyFail001";
    server.setDocument({
      nodeId,
      title: "回读失败测试",
      baseVersion: 4,
      packageContent: buildAdocPackage([
        [
          "p",
          { uuid: "blk-p1" },
          ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, "正文"]],
        ],
      ]),
    });
    server.setWsBehavior({
      kind: "ack_without_persist",
      bumpRevisionOnly: true,
    });

    const env = createTestEnv(server);
    const res = await runCli(
      [
        "doc",
        "update",
        nodeId,
        "--mode",
        "append",
        "--revision",
        "4",
        "--content",
        "| 列A | 列B |\n| --- | --- |\n| 1 | 2 |",
        "--yes",
      ],
      { env },
    );

    expect(res.exitCode).not.toBe(0);
    const body = JSON.parse(res.stdout);
    expect(body).toMatchObject({
      ok: false,
      errorCode: "WRITE_VERIFICATION_FAILED",
    });
  });

  it("仅含普通文本与简单表格的文档执行 --mode overwrite --yes 无需 --force 直接放行并写入新表格", async () => {
    const server = await harness.startServer();

    const nodeId = "nodeOverwriteSimpleTable001";
    server.setDocument({
      nodeId,
      title: "可整篇覆写的简单表格文档",
      baseVersion: 6,
      packageContent: buildAdocPackage([
        [
          "h1",
          { uuid: "blk-old-h1" },
          ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, "旧标题"]],
        ],
        [
          "table",
          { uuid: "blk-old-simple-table", colsWidth: [180, 320] },
          [
            "tr",
            { uuid: "tr-old-1" },
            buildTextCell("tc-old-1", "p-old-1", "旧列A", { bold: true }),
            buildTextCell("tc-old-2", "p-old-2", "旧列B", { bold: true }),
          ],
          [
            "tr",
            { uuid: "tr-old-2" },
            buildTextCell("tc-old-3", "p-old-3", "旧值1"),
            buildTextCell("tc-old-4", "p-old-4", "旧值2"),
          ],
        ],
      ]),
    });

    const env = createTestEnv(server);
    const replacementMd = [
      "# 新版排期",
      "",
      "| 阶段 | 交付物 |",
      "| --- | --- |",
      "| Phase 1 | 简单表格双向支持 |",
    ].join("\n");

    const overwriteRes = await runCli(
      [
        "doc",
        "update",
        nodeId,
        "--mode",
        "overwrite",
        "--revision",
        "6",
        "--content",
        replacementMd,
        "--yes",
      ],
      { env },
    );

    expect(overwriteRes.exitCode).toBe(0);
    const overwriteBody = JSON.parse(overwriteRes.stdout);
    expect(overwriteBody).toMatchObject({
      ok: true,
      data: {
        mode: "overwrite",
        applied: true,
        baseRevision: 6,
        newRevision: 7,
        verified: true,
        opaqueBlockCount: 0,
        requiresForce: false,
      },
    });

    const readRes = await runCli(["doc", "read", nodeId, "--format", "markdown"], {
      env,
    });
    expect(readRes.exitCode).toBe(0);
    expect(JSON.parse(readRes.stdout).data.markdown).toBe(replacementMd);
  });

  it("doc update --mode replace（--block-id 与 --match）精准替换简单表格，周围复杂表格与分栏保留块 100% 原样无损", async () => {
    const server = await harness.startServer();

    const complexMergedTableRaw = [
      "table",
      { uuid: "blk-complex-before", colsWidth: [200, 200] },
      [
        "tr",
        { uuid: "tr-cb-1" },
        buildTextCell("tc-cb-1", "p-cb-1", "跨列汇总", {
          tcAttrs: { colSpan: 2, bgcolor: "#E6F4FF" },
        }),
      ],
      [
        "tr",
        { uuid: "tr-cb-2" },
        buildTextCell("tc-cb-2a", "p-cb-2a", "指标A"),
        buildTextCell("tc-cb-2b", "p-cb-2b", "指标B"),
      ],
    ];

    const simpleTableRaw = [
      "table",
      { uuid: "blk-simple-target", colsWidth: [180, 260] },
      [
        "tr",
        { uuid: "tr-st-1" },
        buildTextCell("tc-st-1a", "p-st-1a", "服务", { bold: true }),
        buildTextCell("tc-st-1b", "p-st-1b", "状态", { bold: true }),
      ],
      [
        "tr",
        { uuid: "tr-st-2" },
        buildTextCell("tc-st-2a", "p-st-2a", "网关服务"),
        buildTextCell("tc-st-2b", "p-st-2b", "待上线"),
      ],
    ];

    const columnsAfterRaw = [
      "table",
      { uuid: "blk-columns-after", sr: true, colsWidth: [300, 300] },
      [
        "tr",
        { uuid: "tr-ca-1" },
        buildTextCell("tc-ca-1a", "p-ca-1a", "左分栏"),
        buildTextCell("tc-ca-1b", "p-ca-1b", "右分栏"),
      ],
    ];

    const nodeId = "nodeReplaceSimpleTable001";
    server.setDocument({
      nodeId,
      title: "简单表格与复杂表格混排文档",
      baseVersion: 10,
      packageContent: buildAdocPackage([
        complexMergedTableRaw,
        simpleTableRaw,
        columnsAfterRaw,
      ]),
    });

    const env = createTestEnv(server);

    // 1. 混排文档未带 --force 执行 overwrite：只列出复杂表格与分栏，不包含简单表格
    const blockedOverwrite = await runCli(
      [
        "doc",
        "update",
        nodeId,
        "--mode",
        "overwrite",
        "--revision",
        "10",
        "--content",
        "尝试全量覆写",
        "--yes",
      ],
      { env },
    );
    expect(blockedOverwrite.exitCode).toBe(4);
    const blockedBody = JSON.parse(blockedOverwrite.stdout);
    expect(blockedBody.errorCode).toBe("UNSUPPORTED_OVERWRITE_RISK");
    expect(
      blockedBody.details.affectedOpaqueBlocks.map(
        (b: { blockId: string }) => b.blockId,
      ),
    ).toEqual(["blk-complex-before", "blk-columns-after"]);

    // 2. 通过 --block-id 整块替换中间的简单表格
    const updatedTableMdV1 = [
      "| 服务 | 状态 | 备注 |",
      "| --- | --- | --- |",
      "| 网关服务 | 已上线 | 支持灰度 |",
    ].join("\n");

    const replaceByIdRes = await runCli(
      [
        "doc",
        "update",
        nodeId,
        "--mode",
        "replace",
        "--block-id",
        "blk-simple-target",
        "--revision",
        "10",
        "--content",
        updatedTableMdV1,
        "--yes",
      ],
      { env },
    );
    expect(replaceByIdRes.exitCode).toBe(0);
    const replaceByIdBody = JSON.parse(replaceByIdRes.stdout);
    expect(replaceByIdBody).toMatchObject({
      ok: true,
      data: {
        mode: "replace",
        baseRevision: 10,
        newRevision: 11,
        verified: true,
        preservedOpaqueBlockCount: 2,
      },
    });

    // 3. 通过 --match 命中表格单元格文本并二次替换
    const updatedTableMdV2 = [
      "| 服务 | 状态 |",
      "| --- | --- |",
      "| 网关服务 | 稳定运行 |",
    ].join("\n");

    const replaceByMatchRes = await runCli(
      [
        "doc",
        "update",
        nodeId,
        "--mode",
        "replace",
        "--match",
        "支持灰度",
        "--revision",
        "11",
        "--content",
        updatedTableMdV2,
        "--yes",
      ],
      { env },
    );
    expect(replaceByMatchRes.exitCode).toBe(0);
    const replaceByMatchBody = JSON.parse(replaceByMatchRes.stdout);
    expect(replaceByMatchBody.data.newRevision).toBe(12);
    expect(replaceByMatchBody.data.verified).toBe(true);

    // 4. 校验回读文档：前后两个保留块的 raw JSONML 100% 字节级无损，中间为新简单表格
    const jsonRead = await runCli(["doc", "read", nodeId, "--format", "json"], {
      env,
    });
    expect(jsonRead.exitCode).toBe(0);
    const blocks = JSON.parse(jsonRead.stdout).data.blocks;
    expect(blocks).toHaveLength(3);
    expect(blocks[0].opaque).toBe(true);
    expect(blocks[0].raw).toEqual(complexMergedTableRaw);
    expect(blocks[1]).toMatchObject({
      type: "table",
      opaque: false,
      markdown: updatedTableMdV2,
    });
    expect(blocks[2].opaque).toBe(true);
    expect(blocks[2].raw).toEqual(columnsAfterRaw);
  });

  it("边界语法：无外框竖线表格、单列表格、表头含链接/斜体、缺省/多余列规范化，以及无分隔行的含竖线普通段落不误判为表格", async () => {
    const server = await harness.startServer();

    const nodeId = "nodeTableEdgeCases001";
    server.setDocument({
      nodeId,
      title: "表格边界语法测试",
      baseVersion: 1,
      packageContent: buildAdocPackage([]),
    });

    const env = createTestEnv(server);
    const markdown = [
      "普通段落 A | B（下一行不是表格分隔行）",
      "下一行普通文本",
      "",
      "*列一* | [文档](https://example.com)",
      "--- | ---",
      "| 仅一格 |",
      "一 | 二 | 多余第三格会被截断",
      "紧邻表格后的普通段落",
      "",
      "| 单列表头 |",
      "| --- |",
      "| 单列数据 |",
    ].join("\n");

    const writeRes = await runCli(
      [
        "doc",
        "update",
        nodeId,
        "--mode",
        "append",
        "--revision",
        "1",
        "--content",
        markdown,
        "--yes",
      ],
      { env },
    );
    expect(writeRes.exitCode).toBe(0);
    const writeBody = JSON.parse(writeRes.stdout);
    expect(writeBody.data.verified).toBe(true);
    expect(
      writeBody.data.addedBlocks.map((b: { type: string }) => b.type),
    ).toEqual(["paragraph", "table", "paragraph", "table"]);

    const readRes = await runCli(["doc", "read", nodeId, "--format", "markdown"], {
      env,
    });
    expect(readRes.exitCode).toBe(0);
    expect(JSON.parse(readRes.stdout).data.markdown).toBe(
      [
        "普通段落 A | B（下一行不是表格分隔行）\n下一行普通文本",
        "",
        "| *列一* | [文档](https://example.com) |",
        "| --- | --- |",
        "| 仅一格 |  |",
        "| 一 | 二 |",
        "",
        "紧邻表格后的普通段落",
        "",
        "| 单列表头 |",
        "| --- |",
        "| 单列数据 |",
      ].join("\n"),
    );
  });

  it("表格单元格内含竖线 | 的行内公式（$|x|$、$P(A|B)$ 及 LaTeX 范数 $\\|x\\|$）读 → 写 → 读 100% 无损往返", async () => {
    const server = await harness.startServer();

    const FORMULA_PLUGIN_TYPE = "application/x-alidocs-plugin-formula";
    const absPartId = "part-formula-abs-001";
    const condPartId = "part-formula-cond-002";
    const normPartId = "part-formula-norm-003";

    const buildFormulaTag = (tagUuid: string, partUuid: string): unknown[] => [
      "tag",
      {
        tagType: "hetu",
        height: 28,
        width: 98,
        metadata: { id: partUuid, type: FORMULA_PLUGIN_TYPE },
        uuid: tagUuid,
      },
      ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, ""]],
    ];

    const sourceNodeId = "nodeTableFormulaPipeSource001";
    server.setDocument({
      nodeId: sourceNodeId,
      title: "表内含竖线公式往返测试（源文档）",
      baseVersion: 1,
      packageContent: buildAdocPackage(
        [
          [
            "table",
            { uuid: "blk-pipe-formula-table", colsWidth: [140, 280] },
            [
              "tr",
              { uuid: "tr-pf-head" },
              buildTextCell("tc-pf-h1", "p-pf-h1", "概念", { bold: true }),
              buildTextCell("tc-pf-h2", "p-pf-h2", "公式", { bold: true }),
            ],
            [
              "tr",
              { uuid: "tr-pf-r1" },
              buildTextCell("tc-pf-r1c1", "p-pf-r1c1", "绝对值"),
              [
                "tc",
                { uuid: "tc-pf-r1c2" },
                ["p", { uuid: "p-pf-r1c2" }, buildFormulaTag("tag-abs", absPartId)],
              ],
            ],
            [
              "tr",
              { uuid: "tr-pf-r2" },
              buildTextCell("tc-pf-r2c1", "p-pf-r2c1", "条件概率"),
              [
                "tc",
                { uuid: "tc-pf-r2c2" },
                ["p", { uuid: "p-pf-r2c2" }, buildFormulaTag("tag-cond", condPartId)],
              ],
            ],
            [
              "tr",
              { uuid: "tr-pf-r3" },
              buildTextCell("tc-pf-r3c1", "p-pf-r3c1", "范数"),
              [
                "tc",
                { uuid: "tc-pf-r3c2" },
                ["p", { uuid: "p-pf-r3c2" }, buildFormulaTag("tag-norm", normPartId)],
              ],
            ],
          ],
        ],
        {
          extraParts: {
            [absPartId]: {
              id: absPartId,
              type: FORMULA_PLUGIN_TYPE,
              version: 1,
              data: { formula: "|x|" },
            },
            [condPartId]: {
              id: condPartId,
              type: FORMULA_PLUGIN_TYPE,
              version: 1,
              data: { formula: "P(A|B)" },
            },
            [normPartId]: {
              id: normPartId,
              type: FORMULA_PLUGIN_TYPE,
              version: 1,
              data: { formula: "\\|x\\|" },
            },
          },
        },
      ),
    });

    const targetNodeId = "nodeTableFormulaPipeTarget002";
    server.setDocument({
      nodeId: targetNodeId,
      title: "表内含竖线公式往返测试（目标文档）",
      baseVersion: 1,
      packageContent: buildAdocPackage([]),
    });

    const env = createTestEnv(server);

    // 1. 从源文档读取为 GFM 表格 Markdown
    const firstReadRes = await runCli(
      ["doc", "read", sourceNodeId, "--format", "markdown"],
      { env },
    );
    expect(firstReadRes.exitCode).toBe(0);
    const readMarkdown = JSON.parse(firstReadRes.stdout).data.markdown as string;
    expect(readMarkdown).toBe(
      [
        "| 概念 | 公式 |",
        "| --- | --- |",
        "| 绝对值 | $\\|x\\|$ |",
        "| 条件概率 | $P(A\\|B)$ |",
        "| 范数 | $\\\\\\|x\\\\\\|$ |",
      ].join("\n"),
    );

    // 2. 将读出的 GFM 表格写回目标文档
    const writeRes = await runCli(
      [
        "doc",
        "update",
        targetNodeId,
        "--mode",
        "append",
        "--revision",
        "1",
        "--content",
        readMarkdown,
        "--yes",
      ],
      { env },
    );
    expect(writeRes.exitCode).toBe(0);
    expect(JSON.parse(writeRes.stdout).data.verified).toBe(true);

    // 3. 检查落盘的公式插件 part 载荷未被污染为 \|x\| 或 P(A\|B)
    const persistedDoc = server.getDocument(targetNodeId);
    const persistedParts = (
      persistedDoc?.packageContent as {
        parts: Record<string, { type?: string; data?: { formula?: string } }>;
      }
    ).parts;
    const storedFormulas = Object.values(persistedParts)
      .filter((p) => p.type === FORMULA_PLUGIN_TYPE)
      .map((p) => p.data?.formula);
    expect(storedFormulas).toEqual(["|x|", "P(A|B)", "\\|x\\|"]);

    // 4. 再次从目标文档读出，验证与首轮读出的 Markdown 100% 一致
    const secondReadRes = await runCli(
      ["doc", "read", targetNodeId, "--format", "markdown"],
      { env },
    );
    expect(secondReadRes.exitCode).toBe(0);
    expect(JSON.parse(secondReadRes.stdout).data.markdown).toBe(readMarkdown);
  });
});
