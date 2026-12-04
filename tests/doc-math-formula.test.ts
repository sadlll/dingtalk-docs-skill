import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runCli } from "../src/cli/run-cli.js";
import { buildAdocPackage } from "./helpers/fake-alidocs-http.js";
import {
  startFakeAlidocsServer,
  type FakeAlidocsServer,
} from "./helpers/fake-alidocs-server.js";

const MAIN_PART_ID = "00000000-0000-0000-0000-000000000001";
const FORMULA_PLUGIN_TYPE = "application/x-alidocs-plugin-formula";

const tempDirs: string[] = [];
const activeServers: FakeAlidocsServer[] = [];

function createTempSessionPath(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dtdoc-math-formula-test-"));
  tempDirs.push(dir);
  return path.join(dir, "session.json");
}

function createTestEnv(server: FakeAlidocsServer): Record<string, string> {
  return {
    DTDOC_SESSION_PATH: createTempSessionPath(),
    DTDOC_ALIDOCS_BASE_URL: server.baseUrl,
    DTDOC_COLLAB_BASE_URL: server.baseUrl,
    DTDOC_COLLAB_WS_URL: server.wsBaseUrl,
    DINGTALK_COOKIE:
      "doc_atoken=DOC_ATOKEN_FORMULA_SECRET_112233; XSRF-TOKEN=XSRF_FORMULA_SECRET_445566",
  };
}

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

afterEach(async () => {
  while (activeServers.length > 0) {
    const server = activeServers.pop();
    if (server) {
      await server.close();
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("数学公式（$...$ / $$...$$ ↔ 原生公式插件）双向读写与写后回读 (#13)", () => {
  it("读取含行内公式、独立公式段、多行公式、标题/列表/引用内公式、未合并 init_we_plugin/set_data 增量及缺失/无效 part 降级的文档", async () => {
    const server = await startFakeAlidocsServer();
    activeServers.push(server);

    const nodeId = "nodeReadMathFormula001";
    const inlinePartId = "part-formula-inline-001";
    const standalonePartId = "part-formula-block-002";
    const multilinePartId = "part-formula-multi-003";
    const headingPartId = "part-formula-h2-004";
    const listPartId = "part-formula-list-005";
    const quotePartId = "part-formula-quote-006";
    const deltaPartId = "part-formula-delta-007";
    const missingPartId = "part-formula-missing-008";
    const emptyPartId = "part-formula-empty-009";

    server.setDocument({
      nodeId,
      title: "数学公式读取测试",
      baseVersion: 20,
      packageContent: buildAdocPackage(
        [
          [
            "h2",
            { uuid: "blk-h2-formula" },
            ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, "定理 "]],
            buildFormulaTag("tag-h2", headingPartId),
          ],
          [
            "p",
            { uuid: "blk-inline-p" },
            ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, "质能方程 "]],
            buildFormulaTag("tag-inline", inlinePartId),
            ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, " 非常经典。"]],
          ],
          [
            "p",
            { uuid: "blk-standalone-p" },
            ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, ""]],
            buildFormulaTag("tag-standalone", standalonePartId),
            ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, "  "]],
          ],
          [
            "p",
            { uuid: "blk-multiline-p" },
            buildFormulaTag("tag-multiline", multilinePartId),
          ],
          [
            "p",
            {
              uuid: "blk-list-formula",
              list: { listId: "list-1", level: 0, isOrdered: false },
            },
            ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, "列表项 "]],
            buildFormulaTag("tag-list", listPartId),
          ],
          [
            "p",
            { uuid: "blk-quote-formula", quote: true },
            buildFormulaTag("tag-quote", quotePartId),
          ],
          [
            "p",
            { uuid: "blk-missing-part" },
            ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, "损坏公式 "]],
            buildFormulaTag("tag-missing", missingPartId),
          ],
          [
            "p",
            { uuid: "blk-empty-part" },
            buildFormulaTag("tag-empty", emptyPartId),
          ],
        ],
        {
          extraParts: {
            [headingPartId]: {
              id: headingPartId,
              type: FORMULA_PLUGIN_TYPE,
              version: 1,
              data: { formula: "a + b" },
            },
            [inlinePartId]: {
              id: inlinePartId,
              type: FORMULA_PLUGIN_TYPE,
              version: 1,
              data: { formula: "E = mc^2" },
            },
            [standalonePartId]: {
              id: standalonePartId,
              type: FORMULA_PLUGIN_TYPE,
              version: 1,
              data: { formula: "a^2 + b^2 = c^2" },
            },
            [multilinePartId]: {
              id: multilinePartId,
              type: FORMULA_PLUGIN_TYPE,
              version: 1,
              data: { formula: "x = 1 \\\\\ny = 2" },
            },
            [listPartId]: {
              id: listPartId,
              type: FORMULA_PLUGIN_TYPE,
              version: 1,
              data: { formula: "\\alpha + \\beta" },
            },
            [quotePartId]: {
              id: quotePartId,
              type: FORMULA_PLUGIN_TYPE,
              version: 1,
              data: { formula: "f(x) = x^2" },
            },
            [emptyPartId]: {
              id: emptyPartId,
              type: FORMULA_PLUGIN_TYPE,
              version: 1,
              data: { formula: "   " },
            },
          },
        },
      ),
      inlineDeltas: [
        {
          version: 21,
          operations: [
            {
              targetId: MAIN_PART_ID,
              targetType: "application/x-alidocs-word",
              version: 1,
              groupKey: "host",
              value: {
                t: 1,
                p: [6],
                n: [
                  "p",
                  { uuid: "blk-delta-formula" },
                  [
                    "span",
                    { "data-type": "text" },
                    ["span", { "data-type": "leaf" }, "计算结果："],
                  ],
                  buildFormulaTag("tag-delta", deltaPartId),
                ],
                v: 1,
                rt: "body",
              },
            },
            {
              targetId: deltaPartId,
              targetType: FORMULA_PLUGIN_TYPE,
              version: 1,
              groupKey: "host",
              value: {
                type: "init_we_plugin",
                payload: {
                  id: deltaPartId,
                  type: FORMULA_PLUGIN_TYPE,
                  version: 1,
                  data: { formula: "" },
                },
              },
            },
          ],
        },
      ],
      collabDeltas: [
        {
          version: 22,
          operations: [
            {
              targetId: deltaPartId,
              targetType: FORMULA_PLUGIN_TYPE,
              version: 2,
              groupKey: "host",
              value: {
                type: "set_data",
                payload: {
                  data: { formula: "23+1" },
                  prevData: { formula: "" },
                },
              },
            },
          ],
        },
      ],
    });

    const env = createTestEnv(server);
    const mdRes = await runCli(["doc", "read", nodeId, "--format", "markdown"], {
      env,
    });
    expect(mdRes.exitCode).toBe(0);
    const mdParsed = JSON.parse(mdRes.stdout);
    expect(mdParsed).toMatchObject({
      ok: true,
      command: "doc.read",
      nodeId,
      data: {
        revision: 22,
        baseVersion: 20,
        appliedDeltaCount: 2,
        blockCount: 9,
        opaqueBlockCount: 2,
        hasOpaqueBlocks: true,
      },
    });
    expect(mdParsed.data.markdown).toBe(
      [
        "## 定理 $a + b$",
        "质能方程 $E = mc^2$ 非常经典。",
        "$$a^2 + b^2 = c^2$$",
        "$$\nx = 1 \\\\\ny = 2\n$$",
        "- 列表项 $\\alpha + \\beta$",
        "> $f(x) = x^2$",
        "计算结果：$23+1$",
        "<!-- block:blk-missing-part type:formula -->",
        "<!-- block:blk-empty-part type:formula -->",
      ].join("\n\n"),
    );

    const withIdsRes = await runCli(
      ["doc", "read", nodeId, "--format", "markdown", "--with-ids"],
      { env },
    );
    expect(withIdsRes.exitCode).toBe(0);
    const withIdsParsed = JSON.parse(withIdsRes.stdout);
    expect(withIdsParsed.data.blocks).toMatchObject([
      {
        index: 0,
        blockId: "blk-h2-formula",
        type: "heading",
        opaque: false,
        text: "定理 a + b",
      },
      {
        index: 1,
        blockId: "blk-inline-p",
        type: "paragraph",
        opaque: false,
        text: "质能方程 E = mc^2 非常经典。",
      },
      {
        index: 2,
        blockId: "blk-standalone-p",
        type: "paragraph",
        opaque: false,
        text: "a^2 + b^2 = c^2",
      },
      {
        index: 3,
        blockId: "blk-multiline-p",
        type: "paragraph",
        opaque: false,
        text: "x = 1 \\\\\ny = 2",
      },
      {
        index: 4,
        blockId: "blk-list-formula",
        type: "bullet_list_item",
        opaque: false,
        text: "列表项 \\alpha + \\beta",
      },
      {
        index: 5,
        blockId: "blk-quote-formula",
        type: "blockquote",
        opaque: false,
        text: "f(x) = x^2",
      },
      {
        index: 6,
        blockId: "blk-delta-formula",
        type: "paragraph",
        opaque: false,
        text: "计算结果：23+1",
      },
      {
        index: 7,
        blockId: "blk-missing-part",
        type: "formula",
        opaque: true,
      },
      {
        index: 8,
        blockId: "blk-empty-part",
        type: "formula",
        opaque: true,
      },
    ]);
  });

  it("append 模式写入行内 $...$ 与独立 $$...$$（单行/多行及标题/列表/引用内公式）：单次 /s/delta 原子提交 tag + init_we_plugin 并通过写后回读与双向往返", async () => {
    const server = await startFakeAlidocsServer();
    activeServers.push(server);

    const nodeId = "nodeAppendMathFormula001";
    server.setDocument({
      nodeId,
      title: "追加数学公式测试",
      baseVersion: 4,
      packageContent: buildAdocPackage([
        [
          "h1",
          { uuid: "blk-h1" },
          ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, "公式章节"]],
        ],
      ]),
    });

    const env = createTestEnv(server);
    const markdown = [
      "质能方程 $E = mc^2$ 与公式$x+1$和$a_1 * b_2$都成立。",
      "",
      "$$a^2 + b^2 = c^2$$",
      "",
      "$$",
      "\\begin{aligned}",
      "a &= b + c \\\\",
      "d &= e + f",
      "\\end{aligned}",
      "$$",
      "",
      "## 推导 $\\alpha + \\beta$",
      "",
      "- 列表项 $f(x)$",
      "1. 有序项 $g(x)$",
      "- [x] 任务项 $h(x)$",
      "",
      "> 引用内 $y = kx + b$",
    ].join("\n");

    // 8 个新文档块 + 10 个公式插件 init_we_plugin = 18 个操作
    const dryRunRes = await runCli(
      [
        "doc",
        "update",
        nodeId,
        "--mode",
        "append",
        "--content",
        markdown,
        "--dry-run",
      ],
      { env },
    );
    expect(dryRunRes.exitCode).toBe(0);
    expect(server.wsConnections).toHaveLength(0);
    const dryRunParsed = JSON.parse(dryRunRes.stdout);
    expect(dryRunParsed.data.operationCount).toBe(18);
    expect(dryRunParsed.data.addedBlocks).toMatchObject([
      {
        index: 1,
        type: "paragraph",
        opaque: false,
        text: "质能方程 E = mc^2 与公式x+1和a_1 * b_2都成立。",
        markdown: "质能方程 $E = mc^2$ 与公式$x+1$和$a_1 * b_2$都成立。",
      },
      {
        index: 2,
        type: "paragraph",
        opaque: false,
        text: "a^2 + b^2 = c^2",
        markdown: "$$a^2 + b^2 = c^2$$",
      },
      {
        index: 3,
        type: "paragraph",
        opaque: false,
        text: "\\begin{aligned}\na &= b + c \\\\\nd &= e + f\n\\end{aligned}",
        markdown:
          "$$\n\\begin{aligned}\na &= b + c \\\\\nd &= e + f\n\\end{aligned}\n$$",
      },
      {
        index: 4,
        type: "heading",
        opaque: false,
        text: "推导 \\alpha + \\beta",
        markdown: "## 推导 $\\alpha + \\beta$",
      },
      {
        index: 5,
        type: "bullet_list_item",
        opaque: false,
        text: "列表项 f(x)",
        markdown: "- 列表项 $f(x)$",
      },
      {
        index: 6,
        type: "ordered_list_item",
        opaque: false,
        text: "有序项 g(x)",
        markdown: "1. 有序项 $g(x)$",
      },
      {
        index: 7,
        type: "task_list_item",
        opaque: false,
        text: "任务项 h(x)",
        markdown: "- [x] 任务项 $h(x)$",
      },
      {
        index: 8,
        type: "blockquote",
        opaque: false,
        text: "引用内 y = kx + b",
        markdown: "> 引用内 $y = kx + b$",
      },
    ]);

    const writeRes = await runCli(
      [
        "doc",
        "update",
        nodeId,
        "--mode",
        "append",
        "--content",
        markdown,
        "--yes",
      ],
      { env },
    );
    expect(writeRes.exitCode).toBe(0);
    const writeParsed = JSON.parse(writeRes.stdout);
    expect(writeParsed).toMatchObject({
      ok: true,
      command: "doc.update",
      nodeId,
      transport: "ws",
      data: {
        mode: "append",
        applied: true,
        baseRevision: 4,
        ackVersion: 5,
        newRevision: 5,
        verified: true,
        operationCount: 18, // 8 body t=1 + 10 init_we_plugin
      },
    });

    // 校验单次 /s/delta 帧结构与协议契约
    expect(server.wsConnections).toHaveLength(1);
    const deltaFrame = server.wsConnections[0]!.frames
      .filter((f) => f.direction === "inbound")
      .find((f) => f.frame.path === "/s/delta")!.frame;
    const ops = JSON.parse(
      (deltaFrame.payload as Record<string, unknown>).operations as string,
    ) as Array<{
      targetId: string;
      targetType: string;
      version: number;
      groupKey?: string;
      value: Record<string, unknown>;
    }>;

    expect(ops).toHaveLength(18);
    expect(ops.every((op) => op.groupKey === "host")).toBe(true);

    const bodyOps = ops.slice(0, 8);
    const pluginOps = ops.slice(8);
    expect(bodyOps.every((op) => op.targetId === MAIN_PART_ID && op.value.t === 1)).toBe(
      true,
    );
    expect(pluginOps).toHaveLength(10);

    // 检查独立公式段（第 2 个 body op）的 tag 结构与对应 init_we_plugin 载荷
    const standalonePara = bodyOps[1]!.value.n as [string, Record<string, unknown>, ...unknown[]];
    expect(standalonePara[0]).toBe("p");
    const standaloneTag = standalonePara[2] as [
      string,
      {
        tagType: string;
        height: number;
        width: number;
        metadata: { id: string; type: string };
        uuid: string;
      },
      unknown,
    ];
    expect(standaloneTag[0]).toBe("tag");
    expect(standaloneTag[1]).toMatchObject({
      tagType: "hetu",
      height: 28,
      width: 98,
      metadata: {
        type: FORMULA_PLUGIN_TYPE,
      },
    });
    expect(standaloneTag[1].uuid).toBeTruthy();
    expect(standaloneTag[2]).toEqual([
      "span",
      { "data-type": "text" },
      ["span", { "data-type": "leaf" }, ""],
    ]);

    const matchingPluginOp = pluginOps.find(
      (op) => op.targetId === standaloneTag[1].metadata.id,
    );
    expect(matchingPluginOp).toEqual({
      targetId: standaloneTag[1].metadata.id,
      targetType: FORMULA_PLUGIN_TYPE,
      version: 1,
      groupKey: "host",
      value: {
        type: "init_we_plugin",
        payload: {
          id: standaloneTag[1].metadata.id,
          type: FORMULA_PLUGIN_TYPE,
          version: 1,
          data: {
            formula: "a^2 + b^2 = c^2",
          },
        },
      },
    });

    // 纯 HTTP 回读验证完整往返
    const readRes = await runCli(["doc", "read", nodeId, "--format", "markdown"], {
      env,
    });
    expect(readRes.exitCode).toBe(0);
    const readParsed = JSON.parse(readRes.stdout);
    expect(readParsed.data.opaqueBlockCount).toBe(0);
    expect(readParsed.data.markdown).toBe(
      [
        "# 公式章节",
        "质能方程 $E = mc^2$ 与公式$x+1$和$a_1 * b_2$都成立。",
        "$$a^2 + b^2 = c^2$$",
        "$$\n\\begin{aligned}\na &= b + c \\\\\nd &= e + f\n\\end{aligned}\n$$",
        "## 推导 $\\alpha + \\beta$",
        "- 列表项 $f(x)$\n1. 有序项 $g(x)$\n- [x] 任务项 $h(x)$",
        "> 引用内 $y = kx + b$",
      ].join("\n\n"),
    );
  });

  it("严格防误解析：货币金额（$100 / $100 and $200 / $100-$200）、环境变量（$HOME / $HOME/$PATH）、转义 \\$、行内代码与孤立 $$ 保持纯文本零插件操作，且不阻断同行真实公式", async () => {
    const server = await startFakeAlidocsServer();
    activeServers.push(server);

    const nodeId = "nodeMathNoFalsePositive001";
    server.setDocument({
      nodeId,
      title: "防误解析测试",
      baseVersion: 2,
      packageContent: buildAdocPackage([
        [
          "p",
          { uuid: "blk-seed" },
          ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, "基线"]],
        ],
      ]),
    });

    const env = createTestEnv(server);
    const nonFormulaMarkdown = [
      "价格 $100，预算 $100 and $200，区间 $100-$200，中文$100和$200。",
      "",
      "环境变量 $HOME 与路径 $HOME/$PATH 以及 $HOME:$USER。",
      "",
      "转义美元符 \\$100 与 \\$E = mc^2\\$，以及行内代码 `$x + 1$` 与带空格 $ a + b $。",
      "",
      "$$",
    ].join("\n");

    const plainWriteRes = await runCli(
      [
        "doc",
        "update",
        nodeId,
        "--mode",
        "append",
        "--content",
        nonFormulaMarkdown,
        "--yes",
      ],
      { env },
    );
    expect(plainWriteRes.exitCode).toBe(0);
    const plainParsed = JSON.parse(plainWriteRes.stdout);
    // 4 个纯文本段落，0 个 init_we_plugin 操作
    expect(plainParsed.data.operationCount).toBe(4);

    const firstDeltaFrame = server.wsConnections[0]!.frames
      .filter((f) => f.direction === "inbound")
      .find((f) => f.frame.path === "/s/delta")!.frame;
    const firstOps = JSON.parse(
      (firstDeltaFrame.payload as Record<string, unknown>).operations as string,
    ) as Array<{ targetType: string; value: Record<string, unknown> }>;
    expect(firstOps.every((op) => op.targetType === "application/x-alidocs-word")).toBe(
      true,
    );

    const readPlainRes = await runCli(
      ["doc", "read", nodeId, "--format", "markdown"],
      { env },
    );
    expect(readPlainRes.exitCode).toBe(0);
    expect(JSON.parse(readPlainRes.stdout).data.markdown).toBe(
      [
        "基线",
        "价格 $100，预算 $100 and $200，区间 $100-$200，中文$100和$200。",
        "环境变量 $HOME 与路径 $HOME/$PATH 以及 $HOME:$USER。",
        "转义美元符 $100 与 $E = mc^2$，以及行内代码 `$x + 1$` 与带空格 $ a + b $。",
        "$$",
      ].join("\n\n"),
    );

    // 同行既有货币 $100 又有真实公式 $x + 1$，以及公式内含转义 \$
    const mixedWriteRes = await runCli(
      [
        "doc",
        "update",
        nodeId,
        "--mode",
        "append",
        "--content",
        "价格$100，公式$x + 1$与含转义$\\text{\\$5} + y$均可准确识别。",
        "--yes",
      ],
      { env },
    );
    expect(mixedWriteRes.exitCode).toBe(0);
    const mixedParsed = JSON.parse(mixedWriteRes.stdout);
    // 1 个段落 + 2 个真实公式 init_we_plugin = 3 个操作
    expect(mixedParsed.data.operationCount).toBe(3);

    const secondDeltaFrame = server.wsConnections[1]!.frames
      .filter((f) => f.direction === "inbound")
      .find((f) => f.frame.path === "/s/delta")!.frame;
    const secondOps = JSON.parse(
      (secondDeltaFrame.payload as Record<string, unknown>).operations as string,
    ) as Array<{
      targetType: string;
      value: { type?: string; payload?: { data?: { formula?: string } } };
    }>;
    const formulaPayloads = secondOps
      .filter((op) => op.targetType === FORMULA_PLUGIN_TYPE)
      .map((op) => op.value.payload?.data?.formula);
    expect(formulaPayloads).toEqual(["x + 1", "\\text{\\$5} + y"]);
  });

  it("replace 模式（--block-id 与 --match）精准替换含公式段落，同步提交 t=6 + t=1 + init_we_plugin 并保证周围保留块 100% 无损", async () => {
    const server = await startFakeAlidocsServer();
    activeServers.push(server);

    const nodeId = "nodeReplaceMathFormula001";
    const oldFormulaPartId = "part-formula-old-001";
    const flowchartPartId = "part-keep-flowchart-001";

    server.setDocument({
      nodeId,
      title: "局部替换公式段落测试",
      baseVersion: 6,
      packageContent: buildAdocPackage(
        [
          [
            "p",
            { uuid: "blk-before" },
            ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, "前置段落"]],
          ],
          [
            "p",
            { uuid: "blk-old-formula" },
            ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, "旧公式："]],
            buildFormulaTag("tag-old-formula", oldFormulaPartId),
          ],
          [
            "card",
            {
              cardType: "hetu",
              height: 320,
              metadata: {
                id: flowchartPartId,
                type: "application/x-alidocs-plugin-flowchart",
              },
              uuid: "blk-keep-flowchart",
            },
            ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, ""]],
          ],
        ],
        {
          extraParts: {
            [oldFormulaPartId]: {
              id: oldFormulaPartId,
              type: FORMULA_PLUGIN_TYPE,
              version: 1,
              data: { formula: "a + b" },
            },
            [flowchartPartId]: {
              id: flowchartPartId,
              type: "application/x-alidocs-plugin-flowchart",
              version: 1,
              data: { mxCellMap: { keep: true } },
            },
          },
        },
      ),
    });

    const env = createTestEnv(server);

    // 1. 使用 --match 命中旧公式文本并替换为独立公式段
    const replaceRes = await runCli(
      [
        "doc",
        "update",
        nodeId,
        "--mode",
        "replace",
        "--match",
        "旧公式：a + b",
        "--revision",
        "6",
        "--content",
        "$$\n\\sum_{i=1}^{n} i = \\frac{n(n+1)}{2}\n$$",
        "--yes",
      ],
      { env },
    );
    expect(replaceRes.exitCode).toBe(0);
    const replaceParsed = JSON.parse(replaceRes.stdout);
    expect(replaceParsed).toMatchObject({
      ok: true,
      command: "doc.update",
      nodeId,
      transport: "ws",
      data: {
        mode: "replace",
        applied: true,
        baseRevision: 6,
        ackVersion: 7,
        newRevision: 7,
        verified: true,
        operationCount: 3, // t=6 + t=1 + init_we_plugin
        preservedBlockCount: 2,
        preservedOpaqueBlockCount: 1,
      },
    });

    const deltaFrame = server.wsConnections[0]!.frames
      .filter((f) => f.direction === "inbound")
      .find((f) => f.frame.path === "/s/delta")!.frame;
    const ops = JSON.parse(
      (deltaFrame.payload as Record<string, unknown>).operations as string,
    ) as Array<{ groupKey?: string; value: Record<string, unknown> }>;
    expect(ops).toHaveLength(3);
    expect(ops.every((op) => op.groupKey === "host")).toBe(true);
    expect(ops[0]!.value.t).toBe(6);
    expect(ops[1]!.value.t).toBe(1);
    expect(ops[2]!.value.type).toBe("init_we_plugin");

    // 2. 通过 --block-id 再次替换刚写入的公式块为行内公式段落
    const newFormulaBlockId = replaceParsed.data.addedBlocks[0].blockId as string;
    const replaceByIdRes = await runCli(
      [
        "doc",
        "update",
        nodeId,
        "--mode",
        "replace",
        "--block-id",
        newFormulaBlockId,
        "--revision",
        "7",
        "--content",
        "修订后结论：$\\lim_{x \\to 0} \\frac{\\sin x}{x} = 1$",
        "--yes",
      ],
      { env },
    );
    expect(replaceByIdRes.exitCode).toBe(0);

    const readRes = await runCli(["doc", "read", nodeId, "--format", "markdown"], {
      env,
    });
    expect(readRes.exitCode).toBe(0);
    const readParsed = JSON.parse(readRes.stdout);
    expect(readParsed.data.opaqueBlockCount).toBe(1);
    expect(readParsed.data.markdown).toBe(
      [
        "前置段落",
        "修订后结论：$\\lim_{x \\to 0} \\frac{\\sin x}{x} = 1$",
        "<!-- block:blk-keep-flowchart type:card -->",
      ].join("\n\n"),
    );
  });

  it("仅含普通文本与有效公式的文档执行 --mode overwrite --yes 无需 --force 直接放行；含缺失公式 part 的文档仍触发 UNSUPPORTED_OVERWRITE_RISK", async () => {
    const server = await startFakeAlidocsServer();
    activeServers.push(server);

    const safeNodeId = "nodeOverwriteFormulaSafe001";
    const existingPartId = "part-existing-formula-001";
    server.setDocument({
      nodeId: safeNodeId,
      title: "覆写有效公式文档",
      baseVersion: 9,
      packageContent: buildAdocPackage(
        [
          [
            "h1",
            { uuid: "blk-old-h1" },
            ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, "旧章节"]],
          ],
          [
            "p",
            { uuid: "blk-old-formula-p" },
            buildFormulaTag("tag-old", existingPartId),
          ],
        ],
        {
          extraParts: {
            [existingPartId]: {
              id: existingPartId,
              type: FORMULA_PLUGIN_TYPE,
              version: 1,
              data: { formula: "x^2 + y^2 = r^2" },
            },
          },
        },
      ),
    });

    const brokenNodeId = "nodeOverwriteFormulaBroken002";
    server.setDocument({
      nodeId: brokenNodeId,
      title: "缺失公式 part 保护文档",
      baseVersion: 3,
      packageContent: buildAdocPackage([
        [
          "p",
          { uuid: "blk-broken-formula" },
          buildFormulaTag("tag-broken", "part-does-not-exist"),
        ],
      ]),
    });

    const env = createTestEnv(server);

    const safeRes = await runCli(
      [
        "doc",
        "update",
        safeNodeId,
        "--mode",
        "overwrite",
        "--content",
        "# 新公式文档\n\n行内 $e^{i\\pi} + 1 = 0$\n\n$$\\int_0^1 x^2 \\, dx = \\frac{1}{3}$$",
        "--yes",
      ],
      { env },
    );
    expect(safeRes.exitCode).toBe(0);
    const safeParsed = JSON.parse(safeRes.stdout);
    expect(safeParsed).toMatchObject({
      ok: true,
      command: "doc.update",
      nodeId: safeNodeId,
      transport: "ws",
      data: {
        mode: "overwrite",
        applied: true,
        baseRevision: 9,
        ackVersion: 10,
        newRevision: 10,
        verified: true,
        opaqueBlockCount: 0,
        requiresForce: false,
        operationCount: 7, // 2 t=6 + 3 t=1 + 2 init_we_plugin
      },
    });

    const readSafeRes = await runCli(
      ["doc", "read", safeNodeId, "--format", "markdown"],
      { env },
    );
    expect(readSafeRes.exitCode).toBe(0);
    expect(JSON.parse(readSafeRes.stdout).data.markdown).toBe(
      "# 新公式文档\n\n行内 $e^{i\\pi} + 1 = 0$\n\n$$\\int_0^1 x^2 \\, dx = \\frac{1}{3}$$",
    );

    const riskRes = await runCli(
      [
        "doc",
        "update",
        brokenNodeId,
        "--mode",
        "overwrite",
        "--content",
        "# 试图覆写",
        "--yes",
      ],
      { env },
    );
    expect(riskRes.exitCode).not.toBe(0);
    const riskParsed = JSON.parse(riskRes.stdout);
    expect(riskParsed).toMatchObject({
      ok: false,
      errorCode: "UNSUPPORTED_OVERWRITE_RISK",
      details: {
        opaqueBlockCount: 1,
        affectedOpaqueBlocks: [
          {
            blockId: "blk-broken-formula",
            type: "formula",
            reason: "missing_formula_part",
          },
        ],
      },
    });
  });

  it("服务端返回 ack 但丢弃公式插件 part 时，写后纯 HTTP 回读校验返回 WRITE_VERIFICATION_FAILED", async () => {
    const server = await startFakeAlidocsServer();
    activeServers.push(server);

    const nodeId = "nodeFormulaVerifyFail001";
    server.setDocument({
      nodeId,
      title: "公式回读失败校验测试",
      baseVersion: 1,
      packageContent: buildAdocPackage([
        [
          "p",
          { uuid: "blk-p1" },
          ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, "首段"]],
        ],
      ]),
    });

    server.setWsBehavior({ kind: "ack_drop_plugin_parts" });

    const env = createTestEnv(server);
    const res = await runCli(
      [
        "doc",
        "update",
        nodeId,
        "--mode",
        "append",
        "--content",
        "推导过程：$E = mc^2$",
        "--yes",
      ],
      { env },
    );

    expect(res.exitCode).not.toBe(0);
    const parsed = JSON.parse(res.stdout);
    expect(parsed).toMatchObject({
      ok: false,
      errorCode: "WRITE_VERIFICATION_FAILED",
    });
  });

  it("组合读写：简单表格单元格与简单高亮块内的行内/独立公式双向无损往返，且缺失公式 part 时整块安全降级为保留块", async () => {
    const server = await startFakeAlidocsServer();
    activeServers.push(server);

    const nodeId = "nodeFormulaComposeTableCallout001";
    server.setDocument({
      nodeId,
      title: "表格与高亮块内公式组合测试",
      baseVersion: 2,
      packageContent: buildAdocPackage([
        [
          "h1",
          { uuid: "blk-h1" },
          ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, "综合验证"]],
        ],
      ]),
    });

    const env = createTestEnv(server);
    const composedMarkdown = [
      "| 物理量 | 表达式 |",
      "| --- | --- |",
      "| 质能方程 | $E = mc^2$ |",
      "| 欧拉恒等式 | $e^{i\\pi} + 1 = 0$ |",
      "",
      "> [!NOTE]",
      "> 关键结论：勾股定理 $a^2 + b^2 = c^2$",
      ">",
      "> $$\\int_0^1 x \\, dx = \\frac{1}{2}$$",
    ].join("\n");

    const writeRes = await runCli(
      [
        "doc",
        "update",
        nodeId,
        "--mode",
        "append",
        "--content",
        composedMarkdown,
        "--yes",
      ],
      { env },
    );
    expect(writeRes.exitCode).toBe(0);
    const writeParsed = JSON.parse(writeRes.stdout);
    expect(writeParsed).toMatchObject({
      ok: true,
      command: "doc.update",
      nodeId,
      data: {
        mode: "append",
        applied: true,
        verified: true,
        operationCount: 6, // 2 body blocks (table + callout) + 4 formula init_we_plugin
      },
    });

    const readRes = await runCli(["doc", "read", nodeId, "--format", "markdown"], {
      env,
    });
    expect(readRes.exitCode).toBe(0);
    const readParsed = JSON.parse(readRes.stdout);
    expect(readParsed.data.opaqueBlockCount).toBe(0);
    expect(readParsed.data.markdown).toBe(
      [
        "# 综合验证",
        "| 物理量 | 表达式 |\n| --- | --- |\n| 质能方程 | $E = mc^2$ |\n| 欧拉恒等式 | $e^{i\\pi} + 1 = 0$ |",
        "> [!NOTE]\n> 关键结论：勾股定理 $a^2 + b^2 = c^2$\n>\n> $$\\int_0^1 x \\, dx = \\frac{1}{2}$$",
      ].join("\n\n"),
    );

    // 验证表格或高亮块内含缺失 part 的公式标签时，安全降级为保留块
    const brokenNodeId = "nodeFormulaComposeBroken002";
    server.setDocument({
      nodeId: brokenNodeId,
      title: "损坏公式降级测试",
      baseVersion: 1,
      packageContent: buildAdocPackage([
        [
          "table",
          { uuid: "blk-broken-table", colsWidth: [180, 240] },
          [
            "tr",
            { uuid: "tr-1" },
            [
              "tc",
              { uuid: "tc-1" },
              [
                "p",
                { uuid: "p-1" },
                ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, "列1"]],
              ],
            ],
            [
              "tc",
              { uuid: "tc-2" },
              [
                "p",
                { uuid: "p-2" },
                buildFormulaTag("tag-missing-in-table", "part-missing-table"),
              ],
            ],
          ],
        ],
        [
          "container",
          {
            uuid: "blk-broken-callout",
            subType: "colorBlocks",
            metadata: { bgcolor: "rgba(22, 119, 255, 0.08)" },
          },
          [
            "p",
            { uuid: "p-callout" },
            buildFormulaTag("tag-missing-in-callout", "part-missing-callout"),
          ],
        ],
      ]),
    });

    const brokenReadRes = await runCli(
      ["doc", "read", brokenNodeId, "--format", "markdown", "--with-ids"],
      { env },
    );
    expect(brokenReadRes.exitCode).toBe(0);
    const brokenParsed = JSON.parse(brokenReadRes.stdout);
    expect(brokenParsed.data.opaqueBlockCount).toBe(2);
    expect(brokenParsed.data.blocks).toMatchObject([
      { blockId: "blk-broken-table", type: "table", opaque: true },
      { blockId: "blk-broken-callout", type: "callout", opaque: true },
    ]);
  });
});
