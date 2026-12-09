import { afterEach, describe, expect, it } from "vitest";
import { runCli } from "../src/cli/run-cli.js";
import { buildAdocPackage } from "./helpers/fake-alidocs-http.js";
import { createTestServerHarness } from "./helpers/test-env.js";

const MAIN_PART_ID = "00000000-0000-0000-0000-000000000001";
const TEXT_DIAGRAM_PLUGIN_TYPE = "application/x-alidocs-plugin-text-diagram";
const FORMULA_PLUGIN_TYPE = "application/x-alidocs-plugin-formula";
const FLOWCHART_PLUGIN_TYPE = "application/x-alidocs-plugin-flowchart";

const harness = createTestServerHarness({
  tempDirPrefix: "dtdoc-mixed-rich-blocks-test-",
  cookieHeader:
    "doc_atoken=DOC_ATOKEN_MIXED_SECRET_112233; XSRF-TOKEN=XSRF_MIXED_SECRET_445566",
});
const createTestEnv = harness.createTestEnv;

function buildFormulaTag(tagUuid: string, partUuid: string): unknown[] {
  return [
    "tag",
    {
      tagType: "hetu",
      height: 28,
      width: 98,
      metadata: {
        id: partUuid,
        type: FORMULA_PLUGIN_TYPE,
      },
      uuid: tagUuid,
    },
    ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, ""]],
  ];
}

function buildTextDiagramCard(blockUuid: string, partUuid: string): unknown[] {
  return [
    "card",
    {
      cardType: "hetu",
      height: 28,
      metadata: {
        id: partUuid,
        type: TEXT_DIAGRAM_PLUGIN_TYPE,
      },
      uuid: blockUuid,
    },
    ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, ""]],
  ];
}

function buildFlowchartCard(blockUuid: string, partUuid: string): unknown[] {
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

describe("四类富文本混合文档端到端回归验收（简单表格/文本绘图/简单高亮块/公式 + 保留块保护）(#14)", () => {
  it("同文档混合四类无损富文本块（含表内与高亮块内行内公式）及复杂合并表格/画布流程图保留块：验证 read、append、replace --block-id 无损与 overwrite 拦截全链路", async () => {
    const server = await harness.startServer();

    const nodeId = "nodeMixedRichBlocks001";
    const tableFormulaPartId = "part-formula-in-table-001";
    const diagramPartId = "part-diagram-mermaid-002";
    const calloutFormulaPartId = "part-formula-in-callout-003";
    const blockFormulaPartId = "part-formula-standalone-004";
    const flowchartPartId = "part-flowchart-canvas-005";

    const complexMergedTableRaw: unknown[] = [
      "table",
      { uuid: "blk-opaque-merged-table", colsWidth: [200, 200, 200] },
      [
        "tr",
        { uuid: "tr-complex-1" },
        buildTextCell("tc-complex-1", "p-complex-1", "跨两列汇总", {
          bold: true,
          tcAttrs: { colSpan: 2, bgColor: "#E6F4FF" },
        }),
        buildTextCell("tc-complex-2", "p-complex-2", "备注", { bold: true }),
      ],
      [
        "tr",
        { uuid: "tr-complex-2" },
        buildTextCell("tc-complex-3", "p-complex-3", "A"),
        buildTextCell("tc-complex-4", "p-complex-4", "B"),
        buildTextCell("tc-complex-5", "p-complex-5", "保留样式"),
      ],
    ];

    const canvasFlowchartRaw = buildFlowchartCard(
      "blk-opaque-flowchart",
      flowchartPartId,
    );
    const canvasFlowchartPart = {
      id: flowchartPartId,
      type: FLOWCHART_PLUGIN_TYPE,
      version: 1,
      data: {
        mxGraphModel: {
          dx: 1024,
          dy: 768,
          mxCellMap: {
            "2": { value: "人工拖拽审批节点", geometry: { x: 120, y: 80 } },
          },
        },
      },
    };

    server.setDocument({
      nodeId,
      title: "四类富文本混合回归测试文档",
      baseVersion: 10,
      packageContent: buildAdocPackage(
        [
          [
            "h1",
            { uuid: "blk-h1" },
            [
              "span",
              { "data-type": "text" },
              ["span", { "data-type": "leaf" }, "技术方案混合回归"],
            ],
          ],
          // 1. 简单表格（单元格内含行内公式）
          [
            "table",
            { uuid: "blk-simple-table", colsWidth: [180, 320] },
            [
              "tr",
              { uuid: "tr-simple-head" },
              buildTextCell("tc-sh-1", "p-sh-1", "指标", { bold: true }),
              buildTextCell("tc-sh-2", "p-sh-2", "计算公式", { bold: true }),
            ],
            [
              "tr",
              { uuid: "tr-simple-row1" },
              buildTextCell("tc-sr-1", "p-sr-1", "质能方程"),
              [
                "tc",
                { uuid: "tc-sr-2" },
                [
                  "p",
                  { uuid: "p-sr-2" },
                  [
                    "span",
                    { "data-type": "text" },
                    ["span", { "data-type": "leaf" }, "能量 "],
                  ],
                  buildFormulaTag("tag-table-formula", tableFormulaPartId),
                ],
              ],
            ],
          ],
          // 2. 复杂合并单元格 + 着色表格（保留块）
          complexMergedTableRaw,
          // 3. 文本绘图（Mermaid）
          buildTextDiagramCard("blk-text-diagram", diagramPartId),
          // 4. 简单高亮块（含行内公式）
          [
            "container",
            {
              subType: "colorBlocks",
              metadata: {
                padding: { top: 11, right: 11, bottom: 11, left: 11 },
                borderRadius: 8,
                sticker: "气泡",
                bgcolor: "rgba(255, 173, 51, 0.1)",
                showstk: false,
              },
              uuid: "blk-simple-callout",
            },
            [
              "p",
              { uuid: "p-callout-1" },
              [
                "span",
                { "data-type": "text" },
                ["span", { "data-type": "leaf" }, "上线阈值需满足 "],
              ],
              buildFormulaTag("tag-callout-formula", calloutFormulaPartId),
              [
                "span",
                { "data-type": "text" },
                ["span", { "data-type": "leaf" }, "，违背即阻断。"],
              ],
            ],
          ],
          // 5. 独立公式段 $$...$$
          [
            "p",
            { uuid: "blk-block-formula" },
            buildFormulaTag("tag-block-formula", blockFormulaPartId),
          ],
          // 6. 画布型流程图（/lct，保留块）
          canvasFlowchartRaw,
        ],
        {
          extraParts: {
            [tableFormulaPartId]: {
              id: tableFormulaPartId,
              type: FORMULA_PLUGIN_TYPE,
              version: 1,
              data: { formula: "E = mc^2" },
            },
            [diagramPartId]: {
              id: diagramPartId,
              type: TEXT_DIAGRAM_PLUGIN_TYPE,
              version: 1,
              data: {
                type: "mermaid",
                code: "graph TD\n  Start --> Draft",
              },
            },
            [calloutFormulaPartId]: {
              id: calloutFormulaPartId,
              type: FORMULA_PLUGIN_TYPE,
              version: 1,
              data: { formula: "\\alpha + \\beta \\le 1" },
            },
            [blockFormulaPartId]: {
              id: blockFormulaPartId,
              type: FORMULA_PLUGIN_TYPE,
              version: 1,
              data: { formula: "\\sum_{i=1}^{n} x_i" },
            },
            [flowchartPartId]: canvasFlowchartPart,
          },
        },
      ),
      // 模拟未合并的插件 set_data 增量，验证混合读取也会折叠最新 Mermaid 源码
      collabDeltas: [
        {
          version: 11,
          operations: [
            {
              targetId: diagramPartId,
              targetType: TEXT_DIAGRAM_PLUGIN_TYPE,
              version: 2,
              value: {
                type: "set_data",
                payload: {
                  data: {
                    type: "mermaid",
                    code: "graph TD\n  Start --> Review --> Ship",
                  },
                },
              },
            },
          ],
        },
      ],
    });

    const env = createTestEnv(server);

    // ------------------------------------------------------------------
    // 1. Read: --format markdown / --with-ids / --format json
    // ------------------------------------------------------------------
    const readMdRes = await runCli(
      ["doc", "read", nodeId, "--format", "markdown"],
      { env },
    );
    expect(readMdRes.exitCode).toBe(0);
    const readMdParsed = JSON.parse(readMdRes.stdout);
    expect(readMdParsed).toMatchObject({
      ok: true,
      command: "doc.read",
      nodeId,
      transport: "http",
      data: {
        revision: 11,
        blockCount: 7,
        opaqueBlockCount: 2,
        hasOpaqueBlocks: true,
      },
    });
    expect(readMdParsed.data.markdown).toBe(
      [
        "# 技术方案混合回归",
        "| 指标 | 计算公式 |\n| --- | --- |\n| 质能方程 | 能量 $E = mc^2$ |",
        '<!-- block:blk-opaque-merged-table type:table subtype:complex_table summary:"2行×3列，含合并单元格、自定义着色 · 首行：跨两列汇总 | 备注" -->',
        "```mermaid\ngraph TD\n  Start --> Review --> Ship\n```",
        "> [!WARNING]\n> 上线阈值需满足 $\\alpha + \\beta \\le 1$，违背即阻断。",
        "$$\\sum_{i=1}^{n} x_i$$",
        '<!-- block:blk-opaque-flowchart type:card subtype:flowchart summary:"人工拖拽审批节点" -->',
      ].join("\n\n"),
    );

    const readIdsRes = await runCli(
      ["doc", "read", nodeId, "--format", "markdown", "--with-ids"],
      { env },
    );
    expect(readIdsRes.exitCode).toBe(0);
    const readIdsParsed = JSON.parse(readIdsRes.stdout);
    expect(readIdsParsed.data.blocks).toMatchObject([
      { blockId: "blk-h1", type: "heading", opaque: false },
      { blockId: "blk-simple-table", type: "table", opaque: false },
      { blockId: "blk-opaque-merged-table", type: "table", opaque: true },
      { blockId: "blk-text-diagram", type: "text_diagram", opaque: false },
      { blockId: "blk-simple-callout", type: "callout", opaque: false },
      { blockId: "blk-block-formula", type: "paragraph", opaque: false },
      { blockId: "blk-opaque-flowchart", type: "card", opaque: true },
    ]);
    expect(readIdsParsed.data.markdown).toContain("<!-- block:blk-simple-table type:table -->");
    expect(readIdsParsed.data.markdown).toContain("<!-- block:blk-text-diagram type:text_diagram -->");
    expect(readIdsParsed.data.markdown).toContain("<!-- block:blk-simple-callout type:callout -->");
    expect(readIdsParsed.data.markdown).toContain('<!-- block:blk-opaque-merged-table type:table subtype:complex_table summary:"2行×3列，含合并单元格、自定义着色 · 首行：跨两列汇总 | 备注" -->');
    expect(readIdsParsed.data.markdown).toContain('<!-- block:blk-opaque-flowchart type:card subtype:flowchart summary:"人工拖拽审批节点" -->');

    const readJsonRes = await runCli(
      ["doc", "read", nodeId, "--format", "json"],
      { env },
    );
    expect(readJsonRes.exitCode).toBe(0);
    const readJsonParsed = JSON.parse(readJsonRes.stdout);
    expect(readJsonParsed.data.blocks[2].raw).toEqual(complexMergedTableRaw);
    expect(readJsonParsed.data.blocks[6].raw).toEqual(canvasFlowchartRaw);

    // ------------------------------------------------------------------
    // 2. Append: 一次性追加四类富文本块（含表内与高亮块内行内公式）
    // ------------------------------------------------------------------
    const appendMarkdown = [
      "| 阶段 | 复杂度 |",
      "| --- | --- |",
      "| 增量折叠 | $O(n)$ |",
      "",
      "```mermaid",
      "sequenceDiagram",
      "  Agent->>CLI: dtdoc doc update",
      "  CLI-->>Agent: verified=true",
      "```",
      "",
      "> [!TIP]",
      "> 校验通过条件：$v_{\\text{new}} > v_{\\text{base}}$。",
      "",
      "$$\\int_0^1 x^2 \\, dx = \\frac{1}{3}$$",
    ].join("\n");

    const appendRes = await runCli(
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
    expect(appendRes.exitCode).toBe(0);
    const appendParsed = JSON.parse(appendRes.stdout);
    expect(appendParsed).toMatchObject({
      ok: true,
      command: "doc.update",
      nodeId,
      transport: "ws",
      data: {
        mode: "append",
        applied: true,
        verified: true,
        baseRevision: 11,
        newRevision: 12,
        // 4 body blocks (table, text_diagram, callout, block formula) + 4 plugin parts (table formula, mermaid, callout formula, block formula)
        operationCount: 8,
      },
    });

    // 核对单次 /s/delta 帧包含主文档与全部伴随插件 init_we_plugin（带 groupKey: "host"）
    const appendWsConn = server.wsConnections[server.wsConnections.length - 1];
    const appendDeltaFrame = appendWsConn?.frames.find(
      (f) => f.direction === "inbound" && f.frame.path === "/s/delta",
    );
    expect(appendDeltaFrame).toBeDefined();
    const appendOps = JSON.parse(
      String(
        (appendDeltaFrame!.frame.payload as Record<string, unknown>).operations,
      ),
    ) as Array<{ targetId: string; targetType: string; groupKey?: string }>;
    expect(appendOps).toHaveLength(8);
    expect(
      appendOps.filter((op) => op.targetId === MAIN_PART_ID),
    ).toHaveLength(4);
    expect(
      appendOps.filter((op) => op.targetType === TEXT_DIAGRAM_PLUGIN_TYPE),
    ).toHaveLength(1);
    expect(
      appendOps.filter((op) => op.targetType === FORMULA_PLUGIN_TYPE),
    ).toHaveLength(3);
    for (const op of appendOps) {
      expect(op.groupKey).toBe("host");
    }

    const readAfterAppend = JSON.parse(
      (await runCli(["doc", "read", nodeId, "--format", "markdown"], { env }))
        .stdout,
    );
    expect(readAfterAppend.data.revision).toBe(12);
    expect(readAfterAppend.data.blockCount).toBe(11);
    expect(readAfterAppend.data.opaqueBlockCount).toBe(2);
    expect(readAfterAppend.data.markdown).toContain("| 增量折叠 | $O(n)$ |");
    expect(readAfterAppend.data.markdown).toContain(
      "```mermaid\nsequenceDiagram\n  Agent->>CLI: dtdoc doc update\n  CLI-->>Agent: verified=true\n```",
    );
    expect(readAfterAppend.data.markdown).toContain(
      "> [!TIP]\n> 校验通过条件：$v_{\\text{new}} > v_{\\text{base}}$。",
    );
    expect(readAfterAppend.data.markdown).toContain(
      "$$\\int_0^1 x^2 \\, dx = \\frac{1}{3}$$",
    );

    // ------------------------------------------------------------------
    // 3. Replace (--block-id): 整块替换文本绘图与简单表格，验证周围两个保留块 100% 原样无损
    // ------------------------------------------------------------------
    const replaceDiagramRes = await runCli(
      [
        "doc",
        "update",
        nodeId,
        "--mode",
        "replace",
        "--block-id",
        "blk-text-diagram",
        "--revision",
        "12",
        "--content",
        "```mermaid\nflowchart LR\n  Read --> Verify --> Done\n```",
        "--yes",
      ],
      { env },
    );
    expect(replaceDiagramRes.exitCode).toBe(0);
    const replaceDiagramParsed = JSON.parse(replaceDiagramRes.stdout);
    expect(replaceDiagramParsed).toMatchObject({
      ok: true,
      command: "doc.update",
      nodeId,
      data: {
        mode: "replace",
        applied: true,
        verified: true,
        baseRevision: 12,
        newRevision: 13,
        preservedOpaqueBlockCount: 2,
      },
    });

    const replaceTableRes = await runCli(
      [
        "doc",
        "update",
        nodeId,
        "--mode",
        "replace",
        "--block-id",
        "blk-simple-table",
        "--revision",
        "13",
        "--content",
        "| 指标 | 新公式 |\n| --- | --- |\n| 欧拉公式 | $e^{i\\pi} + 1 = 0$ |",
        "--yes",
      ],
      { env },
    );
    expect(replaceTableRes.exitCode).toBe(0);
    const replaceTableParsed = JSON.parse(replaceTableRes.stdout);
    expect(replaceTableParsed).toMatchObject({
      ok: true,
      command: "doc.update",
      nodeId,
      data: {
        mode: "replace",
        applied: true,
        verified: true,
        baseRevision: 13,
        newRevision: 14,
        preservedOpaqueBlockCount: 2,
      },
    });

    // 通过 doc read --format json 与内存服务端文档包双重核对两个保留块 100% 原始 JSONML 无损
    const readAfterReplaceJson = JSON.parse(
      (await runCli(["doc", "read", nodeId, "--format", "json"], { env }))
        .stdout,
    );
    expect(readAfterReplaceJson.data.revision).toBe(14);
    expect(readAfterReplaceJson.data.opaqueBlockCount).toBe(2);

    const blocksAfterReplace = readAfterReplaceJson.data.blocks as Array<{
      blockId: string;
      type: string;
      opaque: boolean;
      markdown: string;
      raw: unknown[];
    }>;
    const preservedTable = blocksAfterReplace.find(
      (b) => b.blockId === "blk-opaque-merged-table",
    );
    const preservedFlowchart = blocksAfterReplace.find(
      (b) => b.blockId === "blk-opaque-flowchart",
    );
    expect(preservedTable?.opaque).toBe(true);
    expect(preservedTable?.raw).toEqual(complexMergedTableRaw);
    expect(preservedFlowchart?.opaque).toBe(true);
    expect(preservedFlowchart?.raw).toEqual(canvasFlowchartRaw);

    const persistedDoc = server.getDocument(nodeId);
    const persistedPkg = persistedDoc?.packageContent as {
      parts: Record<string, unknown>;
    };
    expect(persistedPkg.parts[flowchartPartId]).toEqual(canvasFlowchartPart);

    const readAfterReplaceMd = JSON.parse(
      (await runCli(["doc", "read", nodeId, "--format", "markdown"], { env }))
        .stdout,
    );
    expect(readAfterReplaceMd.data.markdown).toContain(
      "| 欧拉公式 | $e^{i\\pi} + 1 = 0$ |",
    );
    expect(readAfterReplaceMd.data.markdown).toContain(
      "```mermaid\nflowchart LR\n  Read --> Verify --> Done\n```",
    );
    expect(readAfterReplaceMd.data.markdown).not.toContain("Start --> Review");

    // ------------------------------------------------------------------
    // 4. Overwrite (无 --force): 必须拦截并准确列出两个保留块（绝不误列四类无损富文本块）
    // ------------------------------------------------------------------
    const wsCountBeforeOverwrite = server.wsConnections.length;
    const overwriteBlockedRes = await runCli(
      [
        "doc",
        "update",
        nodeId,
        "--mode",
        "overwrite",
        "--revision",
        "14",
        "--content",
        "# 试图整篇覆写",
        "--yes",
      ],
      { env },
    );
    expect(overwriteBlockedRes.exitCode).toBe(4);
    const overwriteBlockedParsed = JSON.parse(overwriteBlockedRes.stdout);
    expect(overwriteBlockedParsed).toMatchObject({
      ok: false,
      command: "doc.update",
      errorCode: "UNSUPPORTED_OVERWRITE_RISK",
      details: {
        opaqueBlockCount: 2,
      },
    });
    const affectedIds = (
      overwriteBlockedParsed.details.affectedOpaqueBlocks as Array<{
        blockId: string;
        type: string;
      }>
    ).map((item) => ({ blockId: item.blockId, type: item.type }));
    expect(affectedIds).toEqual([
      { blockId: "blk-opaque-merged-table", type: "table" },
      { blockId: "blk-opaque-flowchart", type: "card" },
    ]);
    // 阻断期间零新 WebSocket 连接、线上修订版本未变化
    expect(server.wsConnections).toHaveLength(wsCountBeforeOverwrite);
    expect(server.getCurrentRevision(nodeId)).toBe(14);
  });

  it("仅包含四类无损富文本块（无任何保留块）的混合文档执行 --mode overwrite --yes 时无需 --force 直接放行并无损往返", async () => {
    const server = await harness.startServer();

    const nodeId = "nodePureLosslessRichOverwrite002";
    const initTableFormulaPart = "part-init-table-formula";
    const initDiagramPart = "part-init-mermaid";
    const initCalloutFormulaPart = "part-init-callout-formula";
    const initBlockFormulaPart = "part-init-block-formula";

    server.setDocument({
      nodeId,
      title: "纯无损四类富文本混合文档",
      baseVersion: 3,
      packageContent: buildAdocPackage(
        [
          [
            "table",
            { uuid: "blk-init-table", colsWidth: [180, 260] },
            [
              "tr",
              { uuid: "tr-init-h" },
              buildTextCell("tc-ih-1", "p-ih-1", "项", { bold: true }),
              buildTextCell("tc-ih-2", "p-ih-2", "公式", { bold: true }),
            ],
            [
              "tr",
              { uuid: "tr-init-r" },
              buildTextCell("tc-ir-1", "p-ir-1", "旧公式"),
              [
                "tc",
                { uuid: "tc-ir-2" },
                [
                  "p",
                  { uuid: "p-ir-2" },
                  buildFormulaTag("tag-init-t", initTableFormulaPart),
                ],
              ],
            ],
          ],
          buildTextDiagramCard("blk-init-diagram", initDiagramPart),
          [
            "container",
            {
              subType: "colorBlocks",
              metadata: {
                padding: { top: 11, right: 11, bottom: 11, left: 11 },
                borderRadius: 8,
                sticker: "气泡",
                bgcolor: "rgba(22, 119, 255, 0.08)",
                showstk: false,
              },
              uuid: "blk-init-callout",
            },
            [
              "p",
              { uuid: "p-init-callout" },
              [
                "span",
                { "data-type": "text" },
                ["span", { "data-type": "leaf" }, "说明 "],
              ],
              buildFormulaTag("tag-init-c", initCalloutFormulaPart),
            ],
          ],
          [
            "p",
            { uuid: "blk-init-formula" },
            buildFormulaTag("tag-init-b", initBlockFormulaPart),
          ],
        ],
        {
          extraParts: {
            [initTableFormulaPart]: {
              id: initTableFormulaPart,
              type: FORMULA_PLUGIN_TYPE,
              version: 1,
              data: { formula: "a + b = c" },
            },
            [initDiagramPart]: {
              id: initDiagramPart,
              type: TEXT_DIAGRAM_PLUGIN_TYPE,
              version: 1,
              data: { type: "mermaid", code: "graph LR\n  A --> B" },
            },
            [initCalloutFormulaPart]: {
              id: initCalloutFormulaPart,
              type: FORMULA_PLUGIN_TYPE,
              version: 1,
              data: { formula: "x > 0" },
            },
            [initBlockFormulaPart]: {
              id: initBlockFormulaPart,
              type: FORMULA_PLUGIN_TYPE,
              version: 1,
              data: { formula: "y = kx + b" },
            },
          },
        },
      ),
    });

    const env = createTestEnv(server);

    const readBefore = JSON.parse(
      (await runCli(["doc", "read", nodeId, "--with-ids"], { env })).stdout,
    );
    expect(readBefore.data.opaqueBlockCount).toBe(0);
    expect(readBefore.data.hasOpaqueBlocks).toBe(false);

    const refreshedMarkdown = [
      "# 全量刷新后的混合文档",
      "",
      "| 模块 | 约束 |",
      "| --- | --- |",
      "| 协议层 | $p \\ge 1$ |",
      "",
      "```mermaid",
      "stateDiagram-v2",
      "  [*] --> Ready",
      "  Ready --> Verified",
      "```",
      "",
      "> [!IMPORTANT]",
      "> 关键不变式：$\\Delta v = 1$，普通价格 $100 不误解析。",
      "",
      "$$F = ma$$",
    ].join("\n");

    // 无需 --force，直接 --mode overwrite --yes 放行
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
        refreshedMarkdown,
        "--yes",
      ],
      { env },
    );
    expect(overwriteRes.exitCode).toBe(0);
    const overwriteParsed = JSON.parse(overwriteRes.stdout);
    expect(overwriteParsed).toMatchObject({
      ok: true,
      command: "doc.update",
      nodeId,
      transport: "ws",
      data: {
        mode: "overwrite",
        applied: true,
        verified: true,
        baseRevision: 3,
        newRevision: 4,
      },
    });

    const readAfter = JSON.parse(
      (await runCli(["doc", "read", nodeId, "--format", "markdown"], { env }))
        .stdout,
    );
    expect(readAfter.data.revision).toBe(4);
    expect(readAfter.data.opaqueBlockCount).toBe(0);
    expect(readAfter.data.hasOpaqueBlocks).toBe(false);
    expect(readAfter.data.markdown).toBe(refreshedMarkdown);
  });
});

it("在同一篇混合文档中原子合表、清理空段落、在保留块旁插入并定点删除保留块（#21）", async () => {
  const server = await harness.startServer();
  const nodeId = "nodeMixedAtomicCrud001";
  const simpleTable = [
    "table", { uuid: "metrics-table", colsWidth: [180] },
    ["tr", { uuid: "metrics-header" }, buildTextCell("tc-metric", "p-metric", "指标", { bold: true })],
    ["tr", { uuid: "metrics-data" }, buildTextCell("tc-latency", "p-latency", "延迟")],
  ];
  const textDiagram = buildTextDiagramCard("text-diagram", "part-text-diagram");
  const callout = [
    "container", {
      uuid: "callout", subType: "colorBlocks",
      metadata: { bgcolor: "rgba(255, 173, 51, 0.1)" },
    },
    ["p", { uuid: "p-callout" }, "上线前核对清单。"],
  ];
  const formula = ["p", { uuid: "formula" }, buildFormulaTag("tag-formula", "part-formula")];
  const flowchart = buildFlowchartCard("canvas-flowchart", "part-canvas");
  const whiteboard = ["card", { uuid: "whiteboard", cardType: "whiteboard", title: "发布白板" }];
  const mindmap = ["card", { uuid: "mindmap", cardType: "mindmap", title: "交付脑图" }];
  const sourceBlocks = Array.from({ length: 7 }, (_, index) => [
    "p", { uuid: `source-${index + 1}` }, "dtdoc 源码 https://example.com/dtdoc",
  ]);
  const diagramCode = "graph TD\n  Draft --> Review";
  server.setDocument({
    nodeId,
    baseVersion: 20,
    packageContent: buildAdocPackage([
      ...sourceBlocks,
      ["p", { uuid: "blank-1" }],
      simpleTable, flowchart,
      ["p", { uuid: "example" }, "过时的示例"],
      whiteboard,
      ["p", { uuid: "blank-2" }],
      textDiagram, callout, mindmap, formula,
      ["p", { uuid: "blank-3" }],
    ], {
      extraParts: {
        "part-text-diagram": {
          type: TEXT_DIAGRAM_PLUGIN_TYPE, data: { type: "mermaid", code: diagramCode },
        },
        "part-formula": { type: FORMULA_PLUGIN_TYPE, data: { formula: "E=mc^2" } },
        "part-canvas": {
          type: FLOWCHART_PLUGIN_TYPE,
          data: { mxGraphModel: { mxCellMap: { "2": { value: "历史审批流程" } } } },
        },
      },
    }),
  });
  const env = createTestEnv(server);

  async function read(withIds = false) {
    const result = await runCli(
      ["doc", "read", nodeId, ...(withIds ? ["--with-ids"] : ["--format", "json"])],
      { env },
    );
    expect(result.exitCode, result.stdout).toBe(0);
    const response = JSON.parse(result.stdout);
    expect(response).toMatchObject({ ok: true, transport: "http" });
    return response.data;
  }

  async function update(mode: string, revision: number, args: string[], exitCode = 0) {
    const result = await runCli(
      ["doc", "update", nodeId, "--mode", mode, "--revision", String(revision), ...args],
      { env },
    );
    expect(result.exitCode, result.stdout).toBe(exitCode);
    return JSON.parse(result.stdout);
  }

  const initial = await read();
  expect(initial).toMatchObject({ revision: 20, opaqueBlockCount: 3 });
  expect(initial.blocks).toEqual(expect.arrayContaining([
    expect.objectContaining({ blockId: "metrics-table", type: "table", opaque: false }),
    expect.objectContaining({ blockId: "text-diagram", type: "text_diagram", opaque: false }),
    expect.objectContaining({ blockId: "callout", type: "callout", opaque: false }),
    expect.objectContaining({ blockId: "formula", markdown: "$$E=mc^2$$", opaque: false }),
    expect.objectContaining({
      blockId: "canvas-flowchart", opaqueSubtype: "flowchart", opaqueSummary: "历史审批流程",
    }),
    expect.objectContaining({ blockId: "whiteboard", opaqueSubtype: "whiteboard" }),
    expect.objectContaining({ blockId: "mindmap", opaqueSubtype: "mindmap" }),
  ]));

  const sourceTable = "| 源码 | 地址 |\n| --- | --- |\n| dtdoc | https://example.com/dtdoc |";
  const verification = { readBackTransport: "http" };
  expect(await update("replace", initial.revision, [
    "--start-block-id", "source-1", "--end-block-id", "source-7", "--content", sourceTable, "--yes",
  ])).toMatchObject({
    transport: "ws",
    data: {
      locator: "range", removedBlockCount: 7, addedBlocks: [{ type: "table" }],
      newRevision: 21, verified: true, verification,
    },
  });

  const afterReplace = await read(true);
  const blankIds = Array.from(
    String(afterReplace.markdown).matchAll(/<!-- block:([^ ]+) type:paragraph empty:true -->/g),
    (match) => match[1],
  );
  expect(blankIds).toEqual(["blank-1", "blank-2", "blank-3"]);

  expect(await update("delete", afterReplace.revision, [
    "--block-id", ["example", ...blankIds].join(","), "--yes",
  ])).toMatchObject({
    transport: "ws",
    data: { removedBlockCount: 4, addedBlocks: [], newRevision: 22, verified: true, verification },
  });

  const expectedSourceTable = expect.objectContaining({ type: "table", markdown: sourceTable });
  const afterCleanup = await read();
  expect(afterCleanup.opaqueBlockCount).toBe(3);
  expect(afterCleanup.blocks).toEqual([
    expectedSourceTable,
    ...[simpleTable, flowchart, whiteboard, textDiagram, callout, mindmap, formula]
      .map((raw) => expect.objectContaining({ raw })),
  ]);
  expect((await read(true)).markdown).not.toContain("empty:true");

  const note = "此流程已迁移至发布白板。";
  expect(await update("insert", afterCleanup.revision, [
    "--block-id", "canvas-flowchart", "--position", "after", "--content", note, "--yes",
  ])).toMatchObject({
    transport: "ws",
    data: {
      position: "after", targetBlocks: [{ blockId: "canvas-flowchart" }], removedBlocks: [],
      riskSummary: { level: "low", affectsOpaqueBlocks: false },
      newRevision: 23, verified: true, verification,
    },
  });
  const afterInsert = await read();
  const expectedNote = expect.objectContaining({ type: "paragraph", markdown: note });
  expect(afterInsert.blocks).toEqual([
    expectedSourceTable, expect.objectContaining({ raw: simpleTable }),
    expect.objectContaining({ raw: flowchart }), expectedNote,
    ...[whiteboard, textDiagram, callout, mindmap, formula]
      .map((raw) => expect.objectContaining({ raw })),
  ]);

  const deleteFlowchart = ["--block-id", "canvas-flowchart"];
  const affectedOpaqueBlocks = [{
    blockId: "canvas-flowchart", type: "card", subtype: "flowchart", summary: "历史审批流程",
  }];
  expect(await update("delete", afterInsert.revision, [...deleteFlowchart, "--dry-run"])).toMatchObject({
    transport: "http",
    data: {
      applied: false, removedBlockCount: 1,
      riskSummary: { level: "high", affectsOpaqueBlocks: true, affectedOpaqueBlocks },
    },
  });
  expect(await update("delete", afterInsert.revision, [...deleteFlowchart, "--yes"], 4)).toMatchObject({
    errorCode: "OPAQUE_BLOCK_PROTECTED", details: { affectedOpaqueBlocks },
  });
  expect(await update("overwrite", afterInsert.revision, ["--content", "整篇替换", "--yes"], 4)).toMatchObject({
    errorCode: "UNSUPPORTED_OVERWRITE_RISK",
    details: {
      affectedOpaqueBlocks: [
        ...affectedOpaqueBlocks, { blockId: "whiteboard" }, { blockId: "mindmap" },
      ],
    },
  });
  expect(server.wsConnections).toHaveLength(3);
  expect(await read()).toEqual(afterInsert);

  expect(await update("delete", afterInsert.revision, [
    ...deleteFlowchart, "--force", "--yes",
  ])).toMatchObject({
    transport: "ws",
    data: {
      removedBlocks: [{ blockId: "canvas-flowchart" }],
      newRevision: 24, verified: true, verification,
    },
  });

  const final = await read();
  expect(final).toMatchObject({ revision: 24, opaqueBlockCount: 2 });
  expect(final.blocks).toEqual([
    expectedSourceTable, expect.objectContaining({ raw: simpleTable }), expectedNote,
    ...[whiteboard, textDiagram, callout, mindmap, formula]
      .map((raw) => expect.objectContaining({ raw })),
  ]);
  expect((await read(true)).markdown).not.toContain("empty:true");

  expect(server.wsConnections).toHaveLength(4);
  expect(server.wsConnections.map(({ frames }) => {
    const inbound = frames.filter(({ direction }) => direction === "inbound");
    expect(inbound.map(({ frame }) => frame.path)).toEqual(["/create", "/s/delta"]);
    const payload = inbound[1]!.frame.payload as { operations: string };
    const operations: Array<{ value: { t: number; p: number[] } }> = JSON.parse(payload.operations);
    return operations.map(({ value }) => [value.t, value.p]);
  })).toEqual([
    [[6, [6]], [6, [5]], [6, [4]], [6, [3]], [6, [2]], [6, [1]], [6, [0]], [1, [0]]],
    [[6, [11]], [6, [6]], [6, [4]], [6, [1]]],
    [[1, [3]]],
    [[6, [2]]],
  ]);
});
