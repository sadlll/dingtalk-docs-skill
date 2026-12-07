import { afterEach, expect, it } from "vitest";
import { runCli } from "../src/cli/run-cli.js";
import { buildAdocPackage } from "./helpers/fake-alidocs-http.js";
import { createTestServerHarness } from "./helpers/test-env.js";

const harness = createTestServerHarness({
  tempDirPrefix: "dtdoc-opaque-summary-test-",
  cookieHeader: "doc_atoken=SUMMARY_COOKIE_12345; XSRF-TOKEN=SUMMARY_XSRF_12345",
});
const nodeId = "nodeOpaqueSummary01";

async function serveBlocks(
  blocks: unknown[],
  extraParts?: Record<string, Record<string, unknown>>,
) {
  const server = await harness.startServer();
  server.setDocument({
    nodeId,
    title: "保留块摘要测试",
    baseVersion: 1,
    packageContent: buildAdocPackage(blocks, { extraParts }),
  });
  return { server, env: harness.createTestEnv(server) };
}

afterEach(async () => {
  await harness.cleanup();
});

it("从同文档包提取画布流程图节点并安全渲染摘要", async () => {
  const partType = "application/x-alidocs-plugin-flowchart";
  const { env } = await serveBlocks(
    [
      ["card", { uuid: "canvas", cardType: "hetu", metadata: { id: "f", type: partType } }],
      ["futureWidget", { uuid: "unknown" }],
    ],
    {
      f: {
        type: partType,
        data: {
          mxGraphModel: '<mxCell id="1" value="&lt;b&gt;提交&lt;/b&gt;&#10; &quot;审批&quot; --&gt; 完成" />',
        },
      },
    },
  );

  for (const flags of [["--with-ids"], ["--format", "json"]]) {
    const result = await runCli(["doc", "read", nodeId, ...flags], { env });
    expect(result.exitCode).toBe(0);
    const { blocks, markdown } = JSON.parse(result.stdout).data;
    expect(blocks[0]).toMatchObject({
      blockId: "canvas",
      type: "card",
      opaque: true,
      opaqueReason: "opaque_block_tag:card",
      opaqueSubtype: "flowchart",
      opaqueSummary: '提交 "审批" --> 完成',
    });
    expect(markdown).toContain(
      '<!-- block:canvas type:card subtype:flowchart summary:"提交 &quot;审批&quot; &#45;&#45;&gt; 完成" -->',
    );
    expect(blocks[1]).not.toHaveProperty("opaqueSubtype");
    expect(blocks[1]).not.toHaveProperty("opaqueSummary");
    expect(markdown).toContain("<!-- block:unknown type:futureWidget -->");
  }
});

it("区分常见卡片并为未知卡片保留原始类型", async () => {
  const { env } = await serveBlocks(
    [
      ["card", { uuid: "missing", cardType: "hetu", metadata: {
        id: "missing-part",
        type: "application/x-alidocs-plugin-text-diagram",
      } }],
      ["card", { uuid: "board", cardType: "whiteboard", title: "  头脑\n  风暴  " }],
      ["card", { uuid: "map", cardType: "hetu", metadata: {
        id: "map-part",
        type: "application/x-alidocs-plugin-mindmap",
      } }],
      ["card", { uuid: "roadmap", cardType: "roadmap", name: "项目路线图" }],
      ["card", { uuid: "sheet", cardType: "embeddedSheet", fileName: "排班表" }],
      ["card", { uuid: "doc", cardType: "embeddedDoc", title: "值班手册" }],
      ["card", { uuid: "poll", cardType: "vote", metadata: { type: "team-vote" } }],
    ],
    {
      "map-part": {
        type: "application/x-alidocs-plugin-mindmap",
        data: { title: "迭代规划", root: { topic: "方案", children: [{ text: "确定里程碑" }] } },
      },
    },
  );
  const result = await runCli(["doc", "read", nodeId, "--format", "json"], { env });
  expect(result.exitCode).toBe(0);
  expect(JSON.parse(result.stdout).data.blocks).toMatchObject([
    {
      opaqueSubtype: "empty_text_diagram",
      opaqueReason: "missing_text_diagram_part",
      opaqueSummary: "文本绘图内容为空或缺失",
    },
    { opaqueSubtype: "whiteboard", opaqueSummary: "头脑 风暴" },
    { opaqueSubtype: "mindmap", opaqueSummary: "迭代规划 · 方案 · 确定里程碑" },
    { opaqueSubtype: "roadmap", opaqueSummary: "项目路线图" },
    { opaqueSubtype: "embedded_sheet", opaqueSummary: "排班表" },
    { opaqueSubtype: "embedded_doc", opaqueSummary: "值班手册" },
    { opaqueSubtype: "team-vote", opaqueSummary: "cardType:vote · metadata.type:team-vote" },
  ]);
});

it("媒体与链接卡片摘要仅显示安全标题、域名和文件名", async () => {
  const { env } = await serveBlocks([
    ["p", { uuid: "image" }, ["img", {
      alt: "交付截图 https://cdn.example.com/image.png?customSignature=ALT_SECRET#private",
      src: "https://cdn.example.com/image.png?Signature=SRC_SECRET",
    }]],
    ["onlineVideo", {
      uuid: "video",
      src: "https://user:PASSWORD@assets.example.com/archive/clip.mp4?X-Amz-Credential=VIDEO_SECRET",
    }],
    ["p", { uuid: "link" }, ["span", {}, ["a", {
      href: "https://example.com/page?unusualParameter=LINK_SECRET",
      cardInfo: { displayType: "card", title: "  交付文档  " },
    }]]],
    ["embed", {
      uuid: "attachment",
      src: "/private/brief.pdf?key=ATTACHMENT_SECRET",
    }],
  ]);
  for (const flags of [["--with-ids"], ["--format", "json"]]) {
    const result = await runCli(["doc", "read", nodeId, ...flags], { env });
    expect(result.exitCode).toBe(0);
    const { blocks, markdown } = JSON.parse(result.stdout).data;
    expect(blocks).toMatchObject([
      { type: "img", opaqueSubtype: "image", opaqueSummary: "交付截图 cdn.example.com/image.png" },
      { type: "onlineVideo", opaqueSubtype: "video", opaqueSummary: "assets.example.com/clip.mp4" },
      { type: "card", opaqueReason: "inline_link_card", opaqueSubtype: "link_card", opaqueSummary: "交付文档" },
      { type: "embed", opaqueSubtype: "attachment", opaqueSummary: "brief.pdf" },
    ]);
    expect(markdown).not.toMatch(/_SECRET|PASSWORD|private/);
    if (flags[0] === "--with-ids") {
      expect(result.stdout).not.toMatch(/_SECRET|PASSWORD/);
    }
  }
});

it("媒体标题中的相对地址与含 HTML 实体的地址均不泄露查询串", async () => {
  const media = [
    ["img", { uuid: "relative", alt: "/download?OPAQUE_BARE_TICKET" }],
    ["img", { uuid: "entity", alt: "https://example.invalid/x?sig=left&quot;OPAQUE_QUERY_TAIL" }],
  ];
  const { env } = await serveBlocks(media);
  for (const flags of [["--with-ids"], ["--format", "json"]]) {
    const result = await runCli(["doc", "read", nodeId, ...flags], { env });
    expect(result.exitCode, result.stdout).toBe(0);
    const { blocks, markdown } = JSON.parse(result.stdout).data;
    expect(blocks.map((block: { opaqueSummary: string }) => block.opaqueSummary))
      .toEqual(["/download", "example.invalid/x"]);
    expect(markdown).not.toMatch(/OPAQUE_BARE_TICKET|OPAQUE_QUERY_TAIL/);
    if (flags[0] === "--with-ids") {
      expect(result.stdout).not.toMatch(/OPAQUE_BARE_TICKET|OPAQUE_QUERY_TAIL/);
    } else {
      expect(blocks.map((block: { raw: unknown }) => block.raw)).toEqual(media);
    }
  }
});

it("摘要在截断和 Markdown 转义前移除跨越长度限制的已注册凭据", async () => {
  const { env } = await serveBlocks([
    ["card", {
      uuid: "board",
      cardType: "whiteboard",
      title: "编号 " + ".".repeat(84) + " SUMMARY_COOKIE_12345",
    }],
  ]);

  const result = await runCli(["doc", "read", nodeId, "--with-ids"], { env });
  expect(result.exitCode, result.stdout).toBe(0);
  expect(result.stdout).not.toContain("SUMMARY_C");
  const { blocks, markdown } = JSON.parse(result.stdout).data;
  expect(blocks[0].opaqueSummary).toContain("<REDACTED>");
  expect(markdown).toContain("&lt;REDACTED&gt;");
});

it("安全转义所有 ID 标记与占位符中的文档块标识和类型", async () => {
  const blockId = 'close" --><script>&';
  const type = 'widget" --><script>&';
  const { env } = await serveBlocks([
    [type, { uuid: blockId }],
    ["p", { uuid: blockId }],
    ["p", { uuid: blockId }, "正文"],
  ]);

  const result = await runCli(["doc", "read", nodeId, "--with-ids"], { env });
  expect(result.exitCode, result.stdout).toBe(0);
  const { blocks, markdown } = JSON.parse(result.stdout).data;
  expect(blocks.map((block: { blockId: string }) => block.blockId))
    .toEqual([blockId, blockId, blockId]);
  expect(blocks[0].type).toBe(type);
  expect(markdown).toBe([
    "<!-- block:close&quot;&#32;&#45;&#45;&gt;&lt;script&gt;&amp; type:widget&quot;&#32;&#45;&#45;&gt;&lt;script&gt;&amp; -->",
    "<!-- block:close&quot;&#32;&#45;&#45;&gt;&lt;script&gt;&amp; type:paragraph empty:true -->",
    "<!-- block:close&quot;&#32;&#45;&#45;&gt;&lt;script&gt;&amp; type:paragraph -->\n正文",
  ].join("\n\n"));
});

it("覆写预览与原有写前错误返回同一保留块摘要", async () => {
  const { server, env } = await serveBlocks([
    ["card", { uuid: "board", cardType: "whiteboard", title: "发布计划" }],
  ]);
  const args = ["doc", "update", nodeId, "--mode", "overwrite", "--content", "新内容"];
  const dryRun = await runCli([...args, "--dry-run"], { env });
  expect(dryRun.exitCode).toBe(0);
  const affectedOpaqueBlocks = [{
    blockId: "board",
    index: 0,
    type: "card",
    reason: "opaque_block_tag:card",
    subtype: "whiteboard",
    summary: "发布计划",
  }];
  expect(JSON.parse(dryRun.stdout).data.riskSummary.affectedOpaqueBlocks).toEqual(affectedOpaqueBlocks);

  const blocked = await runCli([...args, "--yes"], { env });
  expect(blocked.exitCode).toBe(4);
  expect(JSON.parse(blocked.stdout)).toMatchObject({
    errorCode: "UNSUPPORTED_OVERWRITE_RISK",
    details: { affectedOpaqueBlocks },
  });
  expect(server.wsConnections).toHaveLength(0);
});

it("复杂表格与分栏摘要包含规模、首行预览和保留原因", async () => {
  const { env } = await serveBlocks([
    ["table", { uuid: "table" },
      ["tr", {},
        ["tc", { colSpan: 2, bgColor: "#abcdef" }, ["p", {}, "阶段"], ["p", {}, "交付"]],
        ["tc", {}, ["p", {}, "负责人"]],
      ],
      ["tr", {}, ["tc", {}, ["p", {}, "样例"]], ["tc", {}], ["tc", {}]],
    ],
    ["table", { uuid: "columns", sr: true },
      ["tr", {},
        ["tc", {}, ["p", {}, "左栏"]],
        ["tc", {}, ["p", {}, "右栏"]],
      ],
    ],
  ]);
  const result = await runCli(["doc", "read", nodeId, "--with-ids"], { env });
  expect(result.exitCode).toBe(0);
  expect(JSON.parse(result.stdout).data.blocks).toMatchObject([
    {
      type: "table",
      opaqueReason: "block_table",
      opaqueSubtype: "complex_table",
      opaqueSummary: "2行×3列，含合并单元格、自定义着色、单元格多块 · 首行：阶段 交付 | 负责人",
    },
    {
      type: "columns",
      opaqueReason: "block_columns_layout",
      opaqueSubtype: "columns",
      opaqueSummary: "1行×2列，分栏布局 · 首行：左栏 | 右栏",
    },
  ]);
});

it("复杂表格列数包含前行纵向合并占用的列", async () => {
  const { env } = await serveBlocks([
    ["table", { uuid: "table" },
      ["tr", {}, ["tc", { rowSpan: 2 }, ["p", {}, "A"]]],
      ["tr", {}, ["tc", {}, ["p", {}, "B"]]],
    ],
  ]);

  const result = await runCli(["doc", "read", nodeId, "--with-ids"], { env });
  expect(result.exitCode, result.stdout).toBe(0);
  expect(JSON.parse(result.stdout).data.blocks[0].opaqueSummary)
    .toBe("2行×2列，含合并单元格 · 首行：A");
});

it("评论与脚注摘要点明锚点并截断既有正文预览", async () => {
  const { env } = await serveBlocks([
    ["p", { uuid: "comment" },
      ["span", { commentIds: ["comment-1"] }, "  讨论\n  交付安排  "],
    ],
    ["p", { uuid: "footnote" },
      ["span", { refs: ["footnote-1"] }, "正文 " + "📌".repeat(110)],
    ],
  ]);
  const result = await runCli(["doc", "read", nodeId, "--format", "json"], { env });
  expect(result.exitCode).toBe(0);
  const { blocks } = JSON.parse(result.stdout).data;
  expect(blocks).toMatchObject([
    {
      type: "comment",
      opaqueReason: "comment_anchor",
      opaqueSubtype: "comment_anchored",
      opaqueSummary: "含评论锚点 · 讨论 交付安排",
    },
    {
      type: "footnote",
      opaqueReason: "footnote_ref",
      opaqueSubtype: "footnote_anchored",
      opaqueSummary: expect.stringMatching(/^含脚注引用 · 正文 📌+\.\.\.$/u),
    },
  ]);
  expect([...blocks[1].opaqueSummary]).toHaveLength(100);
});

it("带 ID 的 Markdown 显式标记空段落并保留普通段落注释", async () => {
  const { env } = await serveBlocks([
    ["p", { uuid: "first" }, "第一段"],
    ["p", { uuid: "empty" }, ["span", { "data-type": "leaf" }, ""]],
    ["p", { uuid: "second" }, "第二段"],
  ]);
  const result = await runCli(["doc", "read", nodeId, "--with-ids"], { env });
  expect(result.exitCode).toBe(0);
  expect(JSON.parse(result.stdout).data.markdown).toBe([
    "<!-- block:first type:paragraph -->\n第一段",
    "<!-- block:empty type:paragraph empty:true -->",
    "<!-- block:second type:paragraph -->\n第二段",
  ].join("\n\n"));

  const defaultRead = await runCli(["doc", "read", nodeId], { env });
  expect(defaultRead.exitCode).toBe(0);
  expect(JSON.parse(defaultRead.stdout).data.markdown).toBe("第一段\n\n\n\n第二段");
});

it("异常插件类型不会阻断读取，卡片无类型时仍可展示已有标题", async () => {
  const { env } = await serveBlocks(
    [
      ["card", { uuid: "bad-type", cardType: "hetu", metadata: { id: "bad-part" } }],
      ["card", { uuid: "no-type", title: "未分类卡片" }],
      ["card", { uuid: "canvas-no-type", cardType: "hetu", metadata: { id: "graph" } }],
      ["card", { uuid: "link-no-type", cardInfo: { displayType: "card", title: "发布记录" } }],
    ],
    {
      "bad-part": { type: 123, data: {} },
      graph: { data: { mxGraphModel: { mxCellMap: { "1": { value: "入口" } } } } },
    },
  );
  const result = await runCli(["doc", "read", nodeId, "--with-ids"], { env });
  expect(result.exitCode).toBe(0);
  const { blocks, markdown } = JSON.parse(result.stdout).data;
  expect(blocks[0]).toMatchObject({
    opaqueSubtype: "hetu",
    opaqueSummary: "cardType:hetu",
  });
  expect(blocks[1]).not.toHaveProperty("opaqueSubtype");
  expect(markdown).toContain('<!-- block:no-type type:card summary:"未分类卡片" -->');
  expect(blocks[2]).toMatchObject({ opaqueSubtype: "flowchart", opaqueSummary: "入口" });
  expect(blocks[3]).toMatchObject({ opaqueSubtype: "link_card", opaqueSummary: "发布记录" });
});
