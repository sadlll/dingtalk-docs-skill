import { afterEach, describe, expect, it } from "vitest";
import { runCli } from "../src/cli/run-cli.js";
import { buildAdocPackage } from "./helpers/fake-alidocs-http.js";
import { createTestServerHarness } from "./helpers/test-env.js";

const harness = createTestServerHarness({
  tempDirPrefix: "dtdoc-callout-test-",
  cookieHeader:
    "doc_atoken=DOC_ATOKEN_CALLOUT_SECRET_112233; XSRF-TOKEN=XSRF_CALLOUT_SECRET_445566",
});
const createTestEnv = harness.createTestEnv;

function buildSimpleCallout(
  uuid: string,
  bgcolor: string | undefined,
  children: unknown[],
): unknown[] {
  const metadata: Record<string, unknown> = {
    padding: { top: 11, right: 11, bottom: 11, left: 11 },
    borderRadius: 8,
    sticker: "气泡",
    showstk: false,
  };
  if (bgcolor !== undefined) {
    metadata.bgcolor = bgcolor;
  }
  return [
    "container",
    {
      subType: "colorBlocks",
      metadata,
      uuid,
    },
    ...children,
  ];
}

afterEach(async () => {
  await harness.cleanup();
});

describe("简单高亮块（Markdown Alert ↔ 原生 colorBlocks）双向读写与嵌套保留块降级 (#12)", () => {
  it("读取含 5 类语义底色、未知底色兜底及多段/列表/代码子块的简单高亮块，按底色还原为 Alert 且标记 opaque: false，普通引用零回归", async () => {
    const server = await harness.startServer();

    const nodeId = "nodeReadSimpleCallouts001";
    server.setDocument({
      nodeId,
      title: "简单高亮块读取测试文档",
      baseVersion: 5,
      packageContent: buildAdocPackage([
        buildSimpleCallout("blk-note", "rgba(22, 119, 255, 0.08)", [
          [
            "p",
            { uuid: "p-note-1" },
            ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, "蓝色说明提示"]],
          ],
        ]),
        buildSimpleCallout("blk-tip", "rgba(0, 180, 42, 0.08)", [
          [
            "p",
            { uuid: "p-tip-1" },
            [
              "span",
              { "data-type": "text" },
              ["span", { "data-type": "leaf" }, "绿色建议：包含 "],
              ["span", { "data-type": "leaf", bold: true }, "加粗"],
              ["span", { "data-type": "leaf" }, " 与 "],
            ],
            ["inlineCode", {}, "dtdoc"],
          ],
          [
            "p",
            { uuid: "p-tip-2", list: { listId: "l-tip", level: 0, isOrdered: false } },
            ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, "列表项 A"]],
          ],
          [
            "p",
            { uuid: "p-tip-3", list: { listId: "l-tip", level: 1, isOrdered: false } },
            ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, "嵌套项 A1"]],
          ],
        ]),
        buildSimpleCallout("blk-important", "#F9F0FF", [
          [
            "h3",
            { uuid: "h-imp-1" },
            ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, "关键结论"]],
          ],
          [
            "code",
            { uuid: "c-imp-1", syntax: "ts", code: "const ok = true;" },
          ],
        ]),
        buildSimpleCallout("blk-warning", "rgba(255, 173, 51, 0.1)", [
          [
            "p",
            { uuid: "p-warn-1" },
            ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, "真实抓样琥珀色警告"]],
          ],
        ]),
        buildSimpleCallout("blk-caution", "rgba(245, 63, 63, 0.08)", [
          [
            "p",
            { uuid: "p-caut-1" },
            ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, "高危操作提醒"]],
          ],
        ]),
        buildSimpleCallout("blk-fallback-unknown", "rgba(128, 128, 128, 0.1)", [
          [
            "p",
            { uuid: "p-fb-1" },
            ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, "灰色未知底色兜底 NOTE"]],
          ],
        ]),
        buildSimpleCallout("blk-fallback-missing", undefined, [
          [
            "p",
            { uuid: "p-fb-2" },
            ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, "无底色兜底 NOTE"]],
          ],
        ]),
        [
          "p",
          { uuid: "blk-plain-quote", quote: true },
          ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, "普通引用段落"]],
        ],
      ]),
    });

    const env = createTestEnv(server);

    const mdRes = await runCli(["doc", "read", nodeId], { env });
    expect(mdRes.exitCode).toBe(0);
    const mdData = JSON.parse(mdRes.stdout).data;
    expect(mdData.opaqueBlockCount).toBe(0);
    expect(mdData.hasOpaqueBlocks).toBe(false);
    expect(mdData.markdown).toBe(
      [
        "> [!NOTE]\n> 蓝色说明提示",
        [
          "> [!TIP]",
          "> 绿色建议：包含 **加粗** 与 `dtdoc`",
          ">",
          "> - 列表项 A",
          ">   - 嵌套项 A1",
        ].join("\n"),
        [
          "> [!IMPORTANT]",
          "> ### 关键结论",
          ">",
          "> ```ts",
          "> const ok = true;",
          "> ```",
        ].join("\n"),
        "> [!WARNING]\n> 真实抓样琥珀色警告",
        "> [!CAUTION]\n> 高危操作提醒",
        "> [!NOTE]\n> 灰色未知底色兜底 NOTE",
        "> [!NOTE]\n> 无底色兜底 NOTE",
        "> 普通引用段落",
      ].join("\n\n"),
    );

    const withIdsRes = await runCli(["doc", "read", nodeId, "--with-ids"], { env });
    expect(withIdsRes.exitCode).toBe(0);
    const withIdsMd = JSON.parse(withIdsRes.stdout).data.markdown as string;
    expect(withIdsMd).toContain("<!-- block:blk-warning type:callout -->\n> [!WARNING]\n> 真实抓样琥珀色警告");
    expect(withIdsMd).toContain("<!-- block:blk-plain-quote type:blockquote -->\n> 普通引用段落");

    const jsonRes = await runCli(["doc", "read", nodeId, "--format", "json"], { env });
    expect(jsonRes.exitCode).toBe(0);
    const jsonBlocks = JSON.parse(jsonRes.stdout).data.blocks as Array<{
      blockId: string;
      type: string;
      opaque: boolean;
      text: string;
    }>;
    expect(jsonBlocks).toHaveLength(8);
    expect(jsonBlocks.slice(0, 7).every((b) => b.type === "callout" && !b.opaque)).toBe(true);
    expect(jsonBlocks[3]).toMatchObject({
      blockId: "blk-warning",
      type: "callout",
      opaque: false,
      text: "真实抓样琥珀色警告",
    });
    expect(jsonBlocks[7]).toMatchObject({
      blockId: "blk-plain-quote",
      type: "blockquote",
      opaque: false,
      text: "普通引用段落",
    });
  });

  it("内部嵌套图片、复杂表格、内嵌卡片、评论锚点、嵌套高亮块或空内容的高亮块安全降级为保留块（type: callout），并在未传 --force 覆写时返回 UNSUPPORTED_OVERWRITE_RISK", async () => {
    const server = await harness.startServer();

    const nodeId = "nodeReadComplexCallouts001";
    server.setDocument({
      nodeId,
      title: "含复杂高亮块的文档",
      baseVersion: 3,
      packageContent: buildAdocPackage([
        buildSimpleCallout("blk-callout-img", "rgba(255, 173, 51, 0.1)", [
          [
            "p",
            { uuid: "p-img" },
            ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, "含图片提示"]],
            ["img", { uuid: "img-inner", src: "https://example.com/a.png", width: 200 }],
          ],
        ]),
        buildSimpleCallout("blk-callout-table", "rgba(22, 119, 255, 0.08)", [
          [
            "table",
            { uuid: "tbl-inner", colsWidth: [120, 120] },
            ["tr", { uuid: "tr-inner" }],
          ],
        ]),
        buildSimpleCallout("blk-callout-card", "rgba(0, 180, 42, 0.08)", [
          [
            "card",
            { uuid: "card-inner", cardType: "whiteboard", metadata: { id: "wb-9" } },
          ],
        ]),
        buildSimpleCallout("blk-callout-comment", "rgba(114, 46, 209, 0.08)", [
          [
            "p",
            { uuid: "p-cmt" },
            [
              "span",
              { "data-type": "text" },
              ["span", { "data-type": "leaf", commentIds: ["cmt-1"] }, "含评论锚点"],
            ],
          ],
        ]),
        [
          "container",
          {
            uuid: "blk-callout-container-comment",
            subType: "colorBlocks",
            commentIds: ["cmt-container-1"],
            metadata: { bgcolor: "rgba(245, 63, 63, 0.08)" },
          },
          [
            "p",
            { uuid: "p-cc" },
            ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, "容器级评论"]],
          ],
        ],
        buildSimpleCallout("blk-callout-nested", "rgba(22, 119, 255, 0.08)", [
          buildSimpleCallout("blk-callout-child", "rgba(0, 180, 42, 0.08)", [
            [
              "p",
              { uuid: "p-nested" },
              ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, "嵌套高亮块"]],
            ],
          ]),
        ]),
        buildSimpleCallout("blk-callout-empty", "rgba(22, 119, 255, 0.08)", []),
      ]),
    });

    const env = createTestEnv(server);

    const mdRes = await runCli(["doc", "read", nodeId], { env });
    expect(mdRes.exitCode).toBe(0);
    const mdData = JSON.parse(mdRes.stdout).data;
    expect(mdData.opaqueBlockCount).toBe(7);
    expect(mdData.hasOpaqueBlocks).toBe(true);
    expect(mdData.markdown).toBe(
      [
        "<!-- block:blk-callout-img type:callout -->",
        "<!-- block:blk-callout-table type:callout -->",
        "<!-- block:blk-callout-card type:callout -->",
        "<!-- block:blk-callout-comment type:callout -->",
        "<!-- block:blk-callout-container-comment type:callout -->",
        "<!-- block:blk-callout-nested type:callout -->",
        "<!-- block:blk-callout-empty type:callout -->",
      ].join("\n\n"),
    );

    const jsonRes = await runCli(["doc", "read", nodeId, "--format", "json"], { env });
    expect(jsonRes.exitCode).toBe(0);
    const jsonBlocks = JSON.parse(jsonRes.stdout).data.blocks as Array<{
      blockId: string;
      type: string;
      opaque: boolean;
      opaqueReason?: string;
    }>;
    expect(jsonBlocks.every((b) => b.opaque && b.type === "callout")).toBe(true);
    expect(jsonBlocks[0]!.opaqueReason).toBe("callout_contains_opaque:img");
    expect(jsonBlocks[1]!.opaqueReason).toBe("callout_contains_opaque:table");
    expect(jsonBlocks[2]!.opaqueReason).toBe("callout_contains_opaque:card");
    expect(jsonBlocks[3]!.opaqueReason).toBe("callout_contains_opaque:comment");
    expect(jsonBlocks[4]!.opaqueReason).toBe("callout_comment_anchor");
    expect(jsonBlocks[5]!.opaqueReason).toBe("callout_contains_opaque:callout");
    expect(jsonBlocks[6]!.opaqueReason).toBe("callout_empty");

    // 未带 --force 执行 overwrite 必须被安全拦截并返回 UNSUPPORTED_OVERWRITE_RISK
    const overwriteRes = await runCli(
      [
        "doc",
        "update",
        nodeId,
        "--mode",
        "overwrite",
        "--content",
        "# 试图覆写",
        "--yes",
      ],
      { env },
    );
    expect(overwriteRes.exitCode).toBe(4);
    const overwriteJson = JSON.parse(overwriteRes.stdout);
    expect(overwriteJson).toMatchObject({
      ok: false,
      command: "doc.update",
      errorCode: "UNSUPPORTED_OVERWRITE_RISK",
      details: {
        opaqueBlockCount: 7,
      },
    });
    expect(server.wsConnections).toHaveLength(0);
  });

  it("doc update --mode append 将 5 类标准 Markdown Alert（含大小写不敏感、多段/列表/行内格式与单行 Alert）写入为原生 colorBlocks，普通引用零回归，且纯 HTTP 回读完全无损往返", async () => {
    const server = await harness.startServer();

    const nodeId = "nodeAppendCallouts001";
    server.setDocument({
      nodeId,
      docKey: "docKey_append_callouts_001",
      title: "追加高亮块测试文档",
      baseVersion: 2,
      packageContent: buildAdocPackage([
        [
          "h1",
          { uuid: "blk-h1" },
          ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, "变更说明"]],
        ],
      ]),
    });

    const env = createTestEnv(server);
    const markdownToAppend = [
      "> [!NOTE]",
      "> 说明第一段，含 **加粗**、*斜体*、~~删除线~~、`inline` 与 [文档](https://example.com/doc)。",
      ">",
      "> 说明第二段。",
      "",
      "> [!tip]",
      "> 执行清单：",
      ">",
      "> - 第一项",
      "> - 第二项",
      ">   - 嵌套子项",
      ">",
      "> 1. 步骤一",
      "> 2. 步骤二",
      "",
      "> [!Important]",
      "> 重要架构约束。",
      "",
      "> [!WARNING]",
      "> 变更前请备份，避免误操作。",
      "",
      "> [!CAUTION] 高危操作不可逆",
      "",
      "> 普通引用段落第一行",
      "> 普通引用段落第二行",
    ].join("\n");

    const res = await runCli(
      [
        "doc",
        "update",
        nodeId,
        "--mode",
        "append",
        "--content",
        markdownToAppend,
        "--yes",
      ],
      { env },
    );

    expect(res.exitCode).toBe(0);
    const parsed = JSON.parse(res.stdout);
    expect(parsed).toMatchObject({
      ok: true,
      command: "doc.update",
      transport: "ws",
      data: {
        mode: "append",
        applied: true,
        baseRevision: 2,
        ackVersion: 3,
        newRevision: 3,
        verified: true,
        operationCount: 6,
      },
    });

    expect(parsed.data.addedBlocks).toHaveLength(6);
    expect(
      (parsed.data.addedBlocks as Array<{ type: string; opaque?: boolean }>)
        .slice(0, 5)
        .every((b) => b.type === "callout" && b.opaque === false),
    ).toBe(true);
    expect(parsed.data.addedBlocks[5]).toMatchObject({
      type: "blockquote",
      opaque: false,
    });

    // 验证 WS /s/delta 线协议载荷符合抓样实测结构（纯 body colorBlocks，无冗余插件 part）
    expect(server.wsConnections).toHaveLength(1);
    const deltaFrame = server.wsConnections[0]!.frames
      .filter((f) => f.direction === "inbound")
      .map((f) => f.frame)
      .find((f) => f.path === "/s/delta");
    expect(deltaFrame).toBeDefined();

    const ops = JSON.parse(
      (deltaFrame!.payload as Record<string, unknown>).operations as string,
    ) as Array<{
      targetId: string;
      targetType: string;
      value: { t: number; p: number[]; n: unknown[]; v: number; rt: string };
    }>;
    expect(ops).toHaveLength(6);

    // 校验 5 个高亮块的原生物理结构与语义柔和底色
    const expectedBgcolors = [
      "rgba(22, 119, 255, 0.08)",
      "rgba(0, 180, 42, 0.08)",
      "rgba(114, 46, 209, 0.08)",
      "rgba(255, 173, 51, 0.1)",
      "rgba(245, 63, 63, 0.08)",
    ];
    for (let i = 0; i < 5; i += 1) {
      const node = ops[i]!.value.n;
      expect(node[0]).toBe("container");
      const attrs = node[1] as Record<string, unknown>;
      expect(attrs).toMatchObject({
        subType: "colorBlocks",
        metadata: {
          padding: { top: 11, right: 11, bottom: 11, left: 11 },
          borderRadius: 8,
          sticker: "气泡",
          bgcolor: expectedBgcolors[i],
          showstk: false,
        },
      });
      expect(typeof attrs.uuid).toBe("string");
    }

    // 校验普通引用仍为标准 p[quote=true]
    const plainQuoteNode = ops[5]!.value.n;
    expect(plainQuoteNode[0]).toBe("p");
    expect((plainQuoteNode[1] as Record<string, unknown>).quote).toBe(true);

    // 纯 HTTP 回读验证双向无损往返
    const readRes = await runCli(["doc", "read", nodeId], { env });
    expect(readRes.exitCode).toBe(0);
    const readData = JSON.parse(readRes.stdout).data;
    expect(readData.revision).toBe(3);
    expect(readData.opaqueBlockCount).toBe(0);
    expect(readData.markdown).toBe(
      [
        "# 变更说明",
        [
          "> [!NOTE]",
          "> 说明第一段，含 **加粗**、*斜体*、~~删除线~~、`inline` 与 [文档](https://example.com/doc)。",
          ">",
          "> 说明第二段。",
        ].join("\n"),
        [
          "> [!TIP]",
          "> 执行清单：",
          ">",
          "> - 第一项",
          "> - 第二项",
          ">   - 嵌套子项",
          "> 1. 步骤一",
          "> 2. 步骤二",
        ].join("\n"),
        "> [!IMPORTANT]\n> 重要架构约束。",
        "> [!WARNING]\n> 变更前请备份，避免误操作。",
        "> [!CAUTION]\n> 高危操作不可逆",
        "> 普通引用段落第一行\n> 普通引用段落第二行",
      ].join("\n\n"),
    );
  });

  it("doc update --mode replace 支持按 --block-id 与 --match 原地替换简单高亮块，周围复杂保留高亮块 100% 无损", async () => {
    const server = await harness.startServer();

    const nodeId = "nodeReplaceCallout001";
    const complexCalloutRaw = buildSimpleCallout(
      "blk-complex-callout",
      "rgba(245, 63, 63, 0.08)",
      [
        [
          "p",
          { uuid: "p-complex-inner" },
          ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, "保留图片高亮块"]],
          ["img", { uuid: "img-keep", src: "https://example.com/keep.png", width: 240 }],
        ],
      ],
    );

    server.setDocument({
      nodeId,
      title: "局部替换高亮块文档",
      baseVersion: 4,
      packageContent: buildAdocPackage([
        [
          "h1",
          { uuid: "blk-title" },
          ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, "发布清单"]],
        ],
        buildSimpleCallout("blk-simple-callout", "rgba(22, 119, 255, 0.08)", [
          [
            "p",
            { uuid: "p-old-note" },
            ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, "旧版灰度提示"]],
          ],
        ]),
        structuredClone(complexCalloutRaw),
      ]),
    });

    const env = createTestEnv(server);

    // 1. 按 --block-id 替换简单高亮块为 WARNING 多段高亮块
    const replaceByIdRes = await runCli(
      [
        "doc",
        "update",
        nodeId,
        "--mode",
        "replace",
        "--block-id",
        "blk-simple-callout",
        "--content",
        "> [!WARNING]\n> 新版灰度警告：请先核对监控告警。\n>\n> - 指标 A 正常\n> - 指标 B 正常",
        "--yes",
      ],
      { env },
    );
    expect(replaceByIdRes.exitCode).toBe(0);
    const replaceByIdJson = JSON.parse(replaceByIdRes.stdout);
    expect(replaceByIdJson).toMatchObject({
      ok: true,
      data: {
        mode: "replace",
        applied: true,
        baseRevision: 4,
        newRevision: 5,
        verified: true,
        preservedBlockCount: 2,
        preservedOpaqueBlockCount: 1,
      },
    });

    // 验证周围复杂保留高亮块 100% 原始 JSONML 无损
    const afterIdRead = await runCli(["doc", "read", nodeId, "--format", "json"], { env });
    const afterIdBlocks = JSON.parse(afterIdRead.stdout).data.blocks as Array<{
      blockId: string;
      type: string;
      opaque: boolean;
      markdown: string;
      raw: unknown;
    }>;
    expect(afterIdBlocks).toHaveLength(3);
    expect(afterIdBlocks[1]).toMatchObject({
      type: "callout",
      opaque: false,
      markdown: "> [!WARNING]\n> 新版灰度警告：请先核对监控告警。\n>\n> - 指标 A 正常\n> - 指标 B 正常",
    });
    expect(afterIdBlocks[2]!.raw).toEqual(complexCalloutRaw);

    // 2. 按 --match 命中简单高亮块内文本进行原地替换（同时跳过复杂保留高亮块）
    const replaceByMatchRes = await runCli(
      [
        "doc",
        "update",
        nodeId,
        "--mode",
        "replace",
        "--match",
        "新版灰度警告",
        "--content",
        "> [!TIP]\n> 灰度验收已全部通过。",
        "--yes",
      ],
      { env },
    );
    expect(replaceByMatchRes.exitCode).toBe(0);
    const afterMatchRead = await runCli(["doc", "read", nodeId], { env });
    expect(JSON.parse(afterMatchRead.stdout).data.markdown).toBe(
      [
        "# 发布清单",
        "> [!TIP]\n> 灰度验收已全部通过。",
        "<!-- block:blk-complex-callout type:callout -->",
      ].join("\n\n"),
    );
  });

  it("仅含普通文本与简单高亮块的文档执行 --mode overwrite --yes 无需 --force 直接放行并完成回读校验", async () => {
    const server = await harness.startServer();

    const nodeId = "nodeOverwriteSimpleCallout001";
    server.setDocument({
      nodeId,
      title: "纯文本与简单高亮块文档",
      baseVersion: 6,
      packageContent: buildAdocPackage([
        [
          "h1",
          { uuid: "blk-old-h1" },
          ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, "旧标题"]],
        ],
        buildSimpleCallout("blk-old-callout", "rgba(255, 173, 51, 0.1)", [
          [
            "p",
            { uuid: "p-old" },
            ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, "旧警告"]],
          ],
        ]),
      ]),
    });

    const env = createTestEnv(server);
    const overwriteRes = await runCli(
      [
        "doc",
        "update",
        nodeId,
        "--mode",
        "overwrite",
        "--content",
        "# 新标题\n\n> [!IMPORTANT]\n> 全量刷新后的关键结论。",
        "--yes",
      ],
      { env },
    );

    expect(overwriteRes.exitCode).toBe(0);
    const parsed = JSON.parse(overwriteRes.stdout);
    expect(parsed).toMatchObject({
      ok: true,
      command: "doc.update",
      data: {
        mode: "overwrite",
        applied: true,
        baseRevision: 6,
        newRevision: 7,
        verified: true,
        riskSummary: {
          affectsOpaqueBlocks: false,
          affectedOpaqueBlocks: [],
        },
      },
    });

    const readRes = await runCli(["doc", "read", nodeId], { env });
    expect(readRes.exitCode).toBe(0);
    expect(JSON.parse(readRes.stdout).data.markdown).toBe(
      "# 新标题\n\n> [!IMPORTANT]\n> 全量刷新后的关键结论。",
    );
  });

  it("写后纯 HTTP 回读校验在服务端未落盘或高亮块语义底色被篡改时返回 WRITE_VERIFICATION_FAILED", async () => {
    const server = await harness.startServer();

    const nodeId = "nodeCalloutVerifyFail001";
    server.setDocument({
      nodeId,
      title: "高亮块回读校验失败测试",
      baseVersion: 1,
      packageContent: buildAdocPackage([
        [
          "p",
          { uuid: "blk-p0" },
          ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, "开头段落"]],
        ],
      ]),
    });

    const env = createTestEnv(server);

    // 1. ack_without_persist -> WRITE_VERIFICATION_FAILED
    server.setWsBehavior({ kind: "ack_without_persist" });
    const unpersistedRes = await runCli(
      [
        "doc",
        "update",
        nodeId,
        "--mode",
        "append",
        "--content",
        "> [!WARNING]\n> 必须落盘的警告",
        "--yes",
      ],
      { env },
    );
    expect(unpersistedRes.exitCode).toBe(6);
    expect(JSON.parse(unpersistedRes.stdout).errorCode).toBe(
      "WRITE_VERIFICATION_FAILED",
    );

    // 2. 服务端落盘文本但篡改高亮块底色（WARNING 变成 NOTE）-> WRITE_VERIFICATION_FAILED
    server.setWsBehavior({ kind: "ok" });
    let docDataCalls = 0;
    const tamperedFetch: typeof fetch = async (input, init) => {
      const res = await fetch(input, init);
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/api/document/data")) {
        docDataCalls += 1;
        // 第 2 次读取即写后回读，将 WARNING 琥珀底色篡改为蓝色 NOTE
        if (docDataCalls === 2) {
          const rawText = await res.text();
          const mutated = rawText.replace(
            "rgba(255, 173, 51, 0.1)",
            "rgba(22, 119, 255, 0.08)",
          );
          return new Response(mutated, {
            status: res.status,
            headers: res.headers,
          });
        }
      }
      return res;
    };

    const tamperedRes = await runCli(
      [
        "doc",
        "update",
        nodeId,
        "--mode",
        "append",
        "--content",
        "> [!WARNING]\n> 底色校验警告",
        "--yes",
      ],
      { env, fetchImpl: tamperedFetch },
    );
    expect(tamperedRes.exitCode).toBe(6);
    expect(JSON.parse(tamperedRes.stdout).errorCode).toBe(
      "WRITE_VERIFICATION_FAILED",
    );
  });

  it("高亮块内部包含水平分割线（hr）时严格降级为保留块（type: callout），且写侧 Alert 内不会生成 hr 子块", async () => {
    const server = await harness.startServer();

    const readNodeId = "nodeReadCalloutWithHr001";
    server.setDocument({
      nodeId: readNodeId,
      title: "含 hr 的高亮块降级测试",
      baseVersion: 2,
      packageContent: buildAdocPackage([
        buildSimpleCallout("blk-callout-hr", "rgba(22, 119, 255, 0.08)", [
          [
            "p",
            { uuid: "p-before-hr" },
            ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, "上段"]],
          ],
          ["hr", { uuid: "hr-in-callout" }],
          [
            "p",
            { uuid: "p-after-hr" },
            ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, "下段"]],
          ],
        ]),
      ]),
    });

    const writeNodeId = "nodeWriteCalloutNoHr002";
    server.setDocument({
      nodeId: writeNodeId,
      title: "写侧 Alert 禁止生成 hr 子块测试",
      baseVersion: 1,
      packageContent: buildAdocPackage([]),
    });

    const env = createTestEnv(server);

    // 1. 读侧：含 hr 的高亮块必须降级为保留块
    const readRes = await runCli(
      ["doc", "read", readNodeId, "--format", "json"],
      { env },
    );
    expect(readRes.exitCode).toBe(0);
    const readData = JSON.parse(readRes.stdout).data;
    expect(readData.opaqueBlockCount).toBe(1);
    expect(readData.hasOpaqueBlocks).toBe(true);
    expect(readData.blocks).toMatchObject([
      {
        blockId: "blk-callout-hr",
        type: "callout",
        opaque: true,
        opaqueReason: "callout_contains_opaque:hr",
        markdown: "<!-- block:blk-callout-hr type:callout -->",
      },
    ]);

    // 未传 --force 执行 overwrite 必须被安全拦截
    const overwriteRes = await runCli(
      [
        "doc",
        "update",
        readNodeId,
        "--mode",
        "overwrite",
        "--content",
        "# 试图覆写",
        "--yes",
      ],
      { env },
    );
    expect(overwriteRes.exitCode).toBe(4);
    expect(JSON.parse(overwriteRes.stdout).errorCode).toBe(
      "UNSUPPORTED_OVERWRITE_RISK",
    );
    expect(server.wsConnections).toHaveLength(0);

    // 2. 写侧：Alert 内的 --- 不得生成 hr 子块，保持简单高亮块可无损回读
    const alertWithDashes = [
      "> [!NOTE]",
      "> 上段",
      ">",
      "> ---",
      ">",
      "> 下段",
    ].join("\n");
    const writeRes = await runCli(
      [
        "doc",
        "update",
        writeNodeId,
        "--mode",
        "append",
        "--revision",
        "1",
        "--content",
        alertWithDashes,
        "--yes",
      ],
      { env },
    );
    expect(writeRes.exitCode).toBe(0);
    expect(JSON.parse(writeRes.stdout).data.verified).toBe(true);

    const writeReadJson = JSON.parse(
      (await runCli(["doc", "read", writeNodeId, "--format", "json"], { env }))
        .stdout,
    ).data;
    expect(writeReadJson.opaqueBlockCount).toBe(0);
    expect(writeReadJson.blocks[0]).toMatchObject({
      type: "callout",
      opaque: false,
    });
    const rawChildren = (writeReadJson.blocks[0].raw as unknown[]).slice(2) as Array<
      [string, ...unknown[]]
    >;
    expect(rawChildren.some((child) => child[0] === "hr")).toBe(false);
  });
});
