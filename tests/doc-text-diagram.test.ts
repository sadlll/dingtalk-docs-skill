import { afterEach, describe, expect, it } from "vitest";
import { runCli } from "../src/cli/run-cli.js";
import { buildAdocPackage } from "./helpers/fake-alidocs-http.js";
import { createTestServerHarness } from "./helpers/test-env.js";

const MAIN_PART_ID = "00000000-0000-0000-0000-000000000001";
const TEXT_DIAGRAM_PLUGIN_TYPE = "application/x-alidocs-plugin-text-diagram";
const FLOWCHART_PLUGIN_TYPE = "application/x-alidocs-plugin-flowchart";

const harness = createTestServerHarness({
  tempDirPrefix: "dtdoc-text-diagram-test-",
  cookieHeader:
    "doc_atoken=DOC_ATOKEN_DIAGRAM_SECRET_112233; XSRF-TOKEN=XSRF_DIAGRAM_SECRET_445566",
});
const createTestEnv = harness.createTestEnv;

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

afterEach(async () => {
  await harness.cleanup();
});

describe("文本绘图（Mermaid）双向读写与单文档包多 Part 插件增量闭环 (#10)", () => {
  it("读取包含 checkpoint 文本绘图、未合并 init_we_plugin/set_data 增量、画布流程图与缺失 part 卡片的文档", async () => {
    const server = await harness.startServer();

    const nodeId = "nodeReadTextDiagram001";
    const cpPartId = "part-cp-mermaid-001";
    const deltaPartId = "part-delta-mermaid-002";
    const flowchartPartId = "part-flowchart-003";
    const missingPartId = "part-missing-004";

    server.setDocument({
      nodeId,
      title: "架构与流程图文档",
      baseVersion: 10,
      packageContent: buildAdocPackage(
        [
          [
            "h1",
            { uuid: "blk-title" },
            ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, "系统架构"]],
          ],
          buildTextDiagramCard("blk-diagram-cp", cpPartId),
          buildFlowchartCard("blk-flowchart-canvas", flowchartPartId),
          buildTextDiagramCard("blk-diagram-broken", missingPartId),
        ],
        {
          extraParts: {
            [cpPartId]: {
              id: cpPartId,
              type: TEXT_DIAGRAM_PLUGIN_TYPE,
              version: 1,
              data: {
                type: "mermaid",
                code: "sequenceDiagram\n  Client->>Server: Request\n  Server-->>Client: Response",
              },
            },
            [flowchartPartId]: {
              id: flowchartPartId,
              type: FLOWCHART_PLUGIN_TYPE,
              version: 1,
              data: {
                mxCellMap: { root: {} },
              },
            },
          },
        },
      ),
      inlineDeltas: [
        {
          version: 11,
          operations: [
            {
              targetId: MAIN_PART_ID,
              targetType: "application/x-alidocs-word",
              version: 1,
              groupKey: "host",
              value: {
                t: 1,
                p: [2],
                n: buildTextDiagramCard("blk-diagram-delta", deltaPartId),
                v: 1,
                rt: "body",
              },
            },
            {
              targetId: deltaPartId,
              targetType: TEXT_DIAGRAM_PLUGIN_TYPE,
              version: 1,
              groupKey: "host",
              value: {
                type: "init_we_plugin",
                payload: {
                  id: deltaPartId,
                  type: TEXT_DIAGRAM_PLUGIN_TYPE,
                  version: 1,
                  data: {
                    type: "mermaid",
                    code: "graph TD\n  A --> B",
                  },
                },
              },
            },
          ],
        },
      ],
      collabDeltas: [
        {
          version: 12,
          operations: [
            {
              targetId: deltaPartId,
              targetType: TEXT_DIAGRAM_PLUGIN_TYPE,
              version: 2,
              groupKey: "host",
              value: {
                type: "set_data",
                payload: {
                  data: {
                    code: "graph TD\n  A[开始] --> B[处理]\n  B --> C[结束]",
                  },
                  prevData: {
                    code: "graph TD\n  A --> B",
                  },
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
        revision: 12,
        baseVersion: 10,
        appliedDeltaCount: 2,
        blockCount: 5,
        opaqueBlockCount: 2,
        hasOpaqueBlocks: true,
      },
    });
    expect(mdParsed.data.markdown).toBe(
      [
        "# 系统架构",
        "```mermaid\nsequenceDiagram\n  Client->>Server: Request\n  Server-->>Client: Response\n```",
        "```mermaid\ngraph TD\n  A[开始] --> B[处理]\n  B --> C[结束]\n```",
        '<!-- block:blk-flowchart-canvas type:card subtype:flowchart -->',
        '<!-- block:blk-diagram-broken type:card subtype:empty_text_diagram summary:"文本绘图内容为空或缺失" -->',
      ].join("\n\n"),
    );

    const withIdsRes = await runCli(
      ["doc", "read", nodeId, "--format", "markdown", "--with-ids"],
      { env },
    );
    expect(withIdsRes.exitCode).toBe(0);
    const withIdsParsed = JSON.parse(withIdsRes.stdout);
    expect(withIdsParsed.data.blocks).toMatchObject([
      { index: 0, blockId: "blk-title", type: "heading", opaque: false },
      {
        index: 1,
        blockId: "blk-diagram-cp",
        type: "text_diagram",
        opaque: false,
        text: "sequenceDiagram\n  Client->>Server: Request\n  Server-->>Client: Response",
      },
      {
        index: 2,
        blockId: "blk-diagram-delta",
        type: "text_diagram",
        opaque: false,
        text: "graph TD\n  A[开始] --> B[处理]\n  B --> C[结束]",
      },
      {
        index: 3,
        blockId: "blk-flowchart-canvas",
        type: "card",
        opaque: true,
      },
      {
        index: 4,
        blockId: "blk-diagram-broken",
        type: "card",
        opaque: true,
      },
    ]);
    expect(withIdsParsed.data.markdown).toContain(
      "<!-- block:blk-diagram-delta type:text_diagram -->\n```mermaid\ngraph TD\n  A[开始] --> B[处理]\n  B --> C[结束]\n```",
    );
  });

  it("append 模式写入 mermaid 文本绘图与普通代码块：dry-run 预览正确、单次 /s/delta 原子提交 card + init_we_plugin 并通过回读校验", async () => {
    const server = await harness.startServer();

    const nodeId = "nodeAppendTextDiagram001";
    server.setDocument({
      nodeId,
      title: "追加文本绘图测试",
      baseVersion: 3,
      packageContent: buildAdocPackage([
        [
          "h1",
          { uuid: "blk-h1" },
          ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, "流程图章节"]],
        ],
      ]),
    });

    const env = createTestEnv(server);
    const mermaidCode = "graph TD\n  A[请求] --> B[响应]";
    const markdown = [
      "```mermaid",
      mermaidCode,
      "```",
      "",
      "```ts",
      "const ok: boolean = true;",
      "```",
      "",
      "```text",
      "graph TD",
      "  PLAIN_ONLY --> NO_RENDER",
      "```",
    ].join("\n");

    // 1. 先检查 --dry-run 预览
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
    expect(dryRunParsed.data.operationCount).toBe(4);
    expect(dryRunParsed.data.addedBlocks).toMatchObject([
      {
        index: 1,
        type: "text_diagram",
        opaque: false,
        text: mermaidCode,
        markdown: `\`\`\`mermaid\n${mermaidCode}\n\`\`\``,
      },
      {
        index: 2,
        type: "code",
        opaque: false,
        text: "const ok: boolean = true;",
      },
      {
        index: 3,
        type: "code",
        opaque: false,
        text: "graph TD\n  PLAIN_ONLY --> NO_RENDER",
      },
    ]);

    // 2. 执行真正写入 --yes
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
        baseRevision: 3,
        ackVersion: 4,
        newRevision: 4,
        verified: true,
        operationCount: 4,
      },
    });

    // 3. 校验单次 /s/delta 帧包含 3 个 body t=1 操作 + 1 个 init_we_plugin 操作（含 groupKey: "host"）
    expect(server.wsConnections).toHaveLength(1);
    const inboundFrames = server.wsConnections[0]!.frames
      .filter((f) => f.direction === "inbound")
      .map((f) => f.frame);
    expect(inboundFrames.map((f) => f.path)).toEqual(["/create", "/s/delta"]);
    const deltaPayload = inboundFrames[1]!.payload as Record<string, unknown>;
    const ops = JSON.parse(deltaPayload.operations as string) as Array<{
      targetId: string;
      targetType: string;
      version: number;
      groupKey?: string;
      value: Record<string, unknown>;
    }>;

    expect(ops).toHaveLength(4);
    expect(ops.every((op) => op.groupKey === "host")).toBe(true);

    const cardOp = ops[0]!;
    expect(cardOp.targetId).toBe(MAIN_PART_ID);
    expect(cardOp.targetType).toBe("application/x-alidocs-word");
    const cardNode = cardOp.value.n as [
      string,
      {
        cardType: string;
        height: number;
        metadata: { id: string; type: string };
        uuid: string;
      },
      unknown,
    ];
    expect(cardNode[0]).toBe("card");
    expect(cardNode[1]).toMatchObject({
      cardType: "hetu",
      height: 28,
      metadata: {
        type: TEXT_DIAGRAM_PLUGIN_TYPE,
      },
    });
    const partUuid = cardNode[1].metadata.id;
    expect(partUuid).toBeTruthy();
    expect(cardNode[2]).toEqual([
      "span",
      { "data-type": "text" },
      ["span", { "data-type": "leaf" }, ""],
    ]);

    const tsCodeNode = ops[1]!.value.n as [string, Record<string, unknown>];
    expect(tsCodeNode[0]).toBe("code");
    expect(tsCodeNode[1]).toMatchObject({
      syntax: "ts",
      code: "const ok: boolean = true;",
    });

    const textCodeNode = ops[2]!.value.n as [string, Record<string, unknown>];
    expect(textCodeNode[0]).toBe("code");
    expect(textCodeNode[1]).toMatchObject({
      syntax: "text",
      code: "graph TD\n  PLAIN_ONLY --> NO_RENDER",
    });

    const initPluginOp = ops[3]!;
    expect(initPluginOp).toEqual({
      targetId: partUuid,
      targetType: TEXT_DIAGRAM_PLUGIN_TYPE,
      version: 1,
      groupKey: "host",
      value: {
        type: "init_we_plugin",
        payload: {
          id: partUuid,
          type: TEXT_DIAGRAM_PLUGIN_TYPE,
          version: 1,
          data: {
            type: "mermaid",
            code: mermaidCode,
          },
        },
      },
    });

    // 4. 再次纯 HTTP 读取，验证完整往返
    const readRes = await runCli(["doc", "read", nodeId, "--format", "markdown"], {
      env,
    });
    expect(readRes.exitCode).toBe(0);
    const readParsed = JSON.parse(readRes.stdout);
    expect(readParsed.data.opaqueBlockCount).toBe(0);
    expect(readParsed.data.markdown).toBe(
      [
        "# 流程图章节",
        `\`\`\`mermaid\n${mermaidCode}\n\`\`\``,
        "```ts\nconst ok: boolean = true;\n```",
        "```text\ngraph TD\n  PLAIN_ONLY --> NO_RENDER\n```",
      ].join("\n\n"),
    );
  });

  it("replace --block-id 原地替换文本绘图块，同步提交 t=6 + t=1 + init_we_plugin，并保证周围普通块与画布流程图保留块 100% 无损", async () => {
    const server = await harness.startServer();

    const nodeId = "nodeReplaceTextDiagram001";
    const oldPartId = "part-old-mermaid-001";
    const flowchartPartId = "part-keep-flowchart-002";

    server.setDocument({
      nodeId,
      title: "局部替换文本绘图测试",
      baseVersion: 5,
      packageContent: buildAdocPackage(
        [
          [
            "p",
            { uuid: "blk-before" },
            ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, "前置说明"]],
          ],
          buildTextDiagramCard("blk-old-diagram", oldPartId),
          buildFlowchartCard("blk-keep-flowchart", flowchartPartId),
        ],
        {
          extraParts: {
            [oldPartId]: {
              id: oldPartId,
              type: TEXT_DIAGRAM_PLUGIN_TYPE,
              version: 1,
              data: { type: "mermaid", code: "graph LR\n  OldA --> OldB" },
            },
            [flowchartPartId]: {
              id: flowchartPartId,
              type: FLOWCHART_PLUGIN_TYPE,
              version: 1,
              data: { mxCellMap: { keep: true } },
            },
          },
        },
      ),
    });

    const env = createTestEnv(server);
    const updatedMermaid = "stateDiagram-v2\n  [*] --> Running\n  Running --> Done";
    const res = await runCli(
      [
        "doc",
        "update",
        nodeId,
        "--mode",
        "replace",
        "--block-id",
        "blk-old-diagram",
        "--revision",
        "5",
        "--content",
        `\`\`\`mermaid\n${updatedMermaid}\n\`\`\``,
        "--yes",
      ],
      { env },
    );

    expect(res.exitCode).toBe(0);
    const parsed = JSON.parse(res.stdout);
    expect(parsed).toMatchObject({
      ok: true,
      command: "doc.update",
      nodeId,
      transport: "ws",
      data: {
        mode: "replace",
        applied: true,
        baseRevision: 5,
        ackVersion: 6,
        newRevision: 6,
        verified: true,
        operationCount: 3,
        preservedBlockCount: 2,
        preservedOpaqueBlockCount: 1,
      },
    });

    // 验证单次 /s/delta 包含 t=6 + t=1 + init_we_plugin
    expect(server.wsConnections).toHaveLength(1);
    const deltaFrame = server.wsConnections[0]!.frames
      .filter((f) => f.direction === "inbound")
      .find((f) => f.frame.path === "/s/delta")!.frame;
    const ops = JSON.parse(
      (deltaFrame.payload as Record<string, unknown>).operations as string,
    ) as Array<{
      targetId: string;
      targetType: string;
      groupKey?: string;
      value: Record<string, unknown>;
    }>;
    expect(ops).toHaveLength(3);
    expect(ops.every((op) => op.groupKey === "host")).toBe(true);
    expect(ops[0]!.value.t).toBe(6);
    expect(ops[1]!.value.t).toBe(1);
    expect(ops[2]!.value.type).toBe("init_we_plugin");

    // 回读验证新图表生效，前后块与画布流程图保留块完整保留
    const readRes = await runCli(["doc", "read", nodeId, "--format", "markdown"], {
      env,
    });
    expect(readRes.exitCode).toBe(0);
    const readParsed = JSON.parse(readRes.stdout);
    expect(readParsed.data.opaqueBlockCount).toBe(1);
    expect(readParsed.data.markdown).toBe(
      [
        "前置说明",
        `\`\`\`mermaid\n${updatedMermaid}\n\`\`\``,
        '<!-- block:blk-keep-flowchart type:card subtype:flowchart -->',
      ].join("\n\n"),
    );
  });

  it("服务端返回 ack 且仅落盘 card 但丢失插件 part 时，写后纯 HTTP 回读校验返回 WRITE_VERIFICATION_FAILED", async () => {
    const server = await harness.startServer();

    const nodeId = "nodeDiagramVerifyFail001";
    server.setDocument({
      nodeId,
      title: "插件回读失败校验测试",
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
        "```mermaid\ngraph TD\n  Start --> End\n```",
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

  it("仅含普通文本与有效文本绘图块的文档执行 --mode overwrite --yes 无需 --force 直接放行并写入新 Mermaid 图表", async () => {
    const server = await harness.startServer();

    const nodeId = "nodeOverwriteTextDiagram001";
    const existingPartId = "part-existing-mermaid-001";

    server.setDocument({
      nodeId,
      title: "覆写文本绘图文档",
      baseVersion: 8,
      packageContent: buildAdocPackage(
        [
          [
            "h1",
            { uuid: "blk-old-h1" },
            ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, "旧标题"]],
          ],
          buildTextDiagramCard("blk-old-diagram", existingPartId),
        ],
        {
          extraParts: {
            [existingPartId]: {
              id: existingPartId,
              type: TEXT_DIAGRAM_PLUGIN_TYPE,
              version: 1,
              data: { type: "mermaid", code: "graph TD\n  Old --> Legacy" },
            },
          },
        },
      ),
    });

    const env = createTestEnv(server);
    const nextMermaid = "erDiagram\n  USER ||--o{ ORDER : places";
    const res = await runCli(
      [
        "doc",
        "update",
        nodeId,
        "--mode",
        "overwrite",
        "--content",
        `# 新版设计\n\n\`\`\`mermaid\n${nextMermaid}\n\`\`\``,
        "--yes",
      ],
      { env },
    );

    expect(res.exitCode).toBe(0);
    const parsed = JSON.parse(res.stdout);
    expect(parsed).toMatchObject({
      ok: true,
      command: "doc.update",
      nodeId,
      transport: "ws",
      data: {
        mode: "overwrite",
        applied: true,
        baseRevision: 8,
        ackVersion: 9,
        newRevision: 9,
        verified: true,
        opaqueBlockCount: 0,
        requiresForce: false,
        operationCount: 5, // 2 t=6 + 2 t=1 + 1 init_we_plugin
      },
    });

    const readRes = await runCli(["doc", "read", nodeId, "--format", "markdown"], {
      env,
    });
    expect(readRes.exitCode).toBe(0);
    const readParsed = JSON.parse(readRes.stdout);
    expect(readParsed.data.opaqueBlockCount).toBe(0);
    expect(readParsed.data.markdown).toBe(
      `# 新版设计\n\n\`\`\`mermaid\n${nextMermaid}\n\`\`\``,
    );
  });

  it("含画布型流程图或缺失插件 part 的文本绘图文档执行 --mode overwrite --yes 未带 --force 时触发 UNSUPPORTED_OVERWRITE_RISK", async () => {
    const server = await harness.startServer();

    const flowchartNodeId = "nodeOverwriteFlowchartRisk001";
    server.setDocument({
      nodeId: flowchartNodeId,
      title: "含画布流程图文档",
      baseVersion: 2,
      packageContent: buildAdocPackage(
        [
          buildFlowchartCard("blk-canvas-lct", "part-lct-001"),
        ],
        {
          extraParts: {
            "part-lct-001": {
              id: "part-lct-001",
              type: FLOWCHART_PLUGIN_TYPE,
              version: 1,
              data: { mxCellMap: {} },
            },
          },
        },
      ),
    });

    const brokenDiagramNodeId = "nodeOverwriteMissingPartRisk002";
    server.setDocument({
      nodeId: brokenDiagramNodeId,
      title: "缺失插件 part 文档",
      baseVersion: 2,
      packageContent: buildAdocPackage([
        buildTextDiagramCard("blk-missing-part-card", "part-nonexistent-999"),
      ]),
    });

    const env = createTestEnv(server);

    const lctRes = await runCli(
      [
        "doc",
        "update",
        flowchartNodeId,
        "--mode",
        "overwrite",
        "--content",
        "# 试图覆写",
        "--yes",
      ],
      { env },
    );
    expect(lctRes.exitCode).not.toBe(0);
    const lctParsed = JSON.parse(lctRes.stdout);
    expect(lctParsed).toMatchObject({
      ok: false,
      errorCode: "UNSUPPORTED_OVERWRITE_RISK",
      details: {
        opaqueBlockCount: 1,
        affectedOpaqueBlocks: [
          {
            blockId: "blk-canvas-lct",
            type: "card",
          },
        ],
      },
    });

    const brokenRes = await runCli(
      [
        "doc",
        "update",
        brokenDiagramNodeId,
        "--mode",
        "overwrite",
        "--content",
        "# 试图覆写",
        "--yes",
      ],
      { env },
    );
    expect(brokenRes.exitCode).not.toBe(0);
    const brokenParsed = JSON.parse(brokenRes.stdout);
    expect(brokenParsed).toMatchObject({
      ok: false,
      errorCode: "UNSUPPORTED_OVERWRITE_RISK",
      details: {
        opaqueBlockCount: 1,
        affectedOpaqueBlocks: [
          {
            blockId: "blk-missing-part-card",
            type: "card",
            reason: "missing_text_diagram_part",
          },
        ],
      },
    });

    // 两次拦截均不得建立任何 WebSocket 连接
    expect(server.wsConnections).toHaveLength(0);
  });

  it("边界场景：支持非 mermaid 语言与默认语言回退、批注锚点卡片安全降级、单次追加多张 Mermaid 图、空 mermaid 围栏安全回退及 --match 定位文本绘图", async () => {
    const server = await harness.startServer();

    const nodeId = "nodeDiagramEdges001";
    server.setDocument({
      nodeId,
      title: "文本绘图边界测试",
      baseVersion: 1,
      packageContent: buildAdocPackage(
        [
          buildTextDiagramCard("blk-plantuml", "part-plantuml"),
          buildTextDiagramCard("blk-default-lang", "part-default-lang"),
          [
            "card",
            {
              cardType: "hetu",
              height: 28,
              commentIds: ["cmt-1"],
              metadata: {
                id: "part-commented",
                type: TEXT_DIAGRAM_PLUGIN_TYPE,
              },
              uuid: "blk-commented-diagram",
            },
            ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, ""]],
          ],
        ],
        {
          extraParts: {
            "part-plantuml": {
              id: "part-plantuml",
              type: TEXT_DIAGRAM_PLUGIN_TYPE,
              version: 1,
              data: { type: "plantuml", code: "@startuml\nA -> B\n@enduml" },
            },
            "part-default-lang": {
              id: "part-default-lang",
              type: TEXT_DIAGRAM_PLUGIN_TYPE,
              version: 1,
              data: { code: "graph LR\n  DefaultLang --> Works" },
            },
            "part-commented": {
              id: "part-commented",
              type: TEXT_DIAGRAM_PLUGIN_TYPE,
              version: 1,
              data: { type: "mermaid", code: "graph TD\n  Commented --> Safe" },
            },
          },
        },
      ),
    });

    const env = createTestEnv(server);
    const readRes = await runCli(
      ["doc", "read", nodeId, "--format", "markdown", "--with-ids"],
      { env },
    );
    expect(readRes.exitCode).toBe(0);
    const readParsed = JSON.parse(readRes.stdout);
    expect(readParsed.data.opaqueBlockCount).toBe(1);
    expect(readParsed.data.blocks).toMatchObject([
      {
        blockId: "blk-plantuml",
        type: "text_diagram",
        opaque: false,
        markdown: "```plantuml\n@startuml\nA -> B\n@enduml\n```",
      },
      {
        blockId: "blk-default-lang",
        type: "text_diagram",
        opaque: false,
        markdown: "```mermaid\ngraph LR\n  DefaultLang --> Works\n```",
      },
      {
        blockId: "blk-commented-diagram",
        type: "comment",
        opaque: true,
        opaqueReason: "comment_anchor",
      },
    ]);

    // 单次追加 2 张 Mermaid 图（含大小写变体）+ 1 个空 mermaid 围栏
    const appendRes = await runCli(
      [
        "doc",
        "update",
        nodeId,
        "--mode",
        "append",
        "--content",
        [
          "```mermaid",
          "graph TD",
          "  First --> Second",
          "```",
          "",
          "```Mermaid",
          "sequenceDiagram",
          "  Alice->>Bob: Hi",
          "```",
          "",
          "```mermaid",
          "```",
        ].join("\n"),
        "--yes",
      ],
      { env },
    );
    expect(appendRes.exitCode).toBe(0);
    const appendParsed = JSON.parse(appendRes.stdout);
    expect(appendParsed.data.operationCount).toBe(5); // 3 body ops + 2 init_we_plugin
    expect(appendParsed.data.addedBlocks).toMatchObject([
      { type: "text_diagram", opaque: false, text: "graph TD\n  First --> Second" },
      { type: "text_diagram", opaque: false, text: "sequenceDiagram\n  Alice->>Bob: Hi" },
      { type: "code", opaque: false, text: "" },
    ]);

    // 通过 --match 定位文本绘图块并原地替换
    const replaceRes = await runCli(
      [
        "doc",
        "update",
        nodeId,
        "--mode",
        "replace",
        "--match",
        "Alice->>Bob",
        "--content",
        "```mermaid\nsequenceDiagram\n  Alice->>Bob: Updated\n```",
        "--yes",
      ],
      { env },
    );
    expect(replaceRes.exitCode).toBe(0);
    const replaceParsed = JSON.parse(replaceRes.stdout);
    expect(replaceParsed.data.verified).toBe(true);
    expect(replaceParsed.data.addedBlocks).toMatchObject([
      {
        type: "text_diagram",
        opaque: false,
        text: "sequenceDiagram\n  Alice->>Bob: Updated",
      },
    ]);
  });

  it("文本绘图卡片关联的插件 part.type 与 application/x-alidocs-plugin-text-diagram 不匹配时降级为保留块，且未传 --force 覆写时返回 UNSUPPORTED_OVERWRITE_RISK", async () => {
    const server = await harness.startServer();

    const nodeId = "nodeDiagramMismatchedPartType001";
    const mismatchedPartId = "part-wrong-type-001";
    server.setDocument({
      nodeId,
      title: "文本绘图 part.type 失配保护测试",
      baseVersion: 2,
      packageContent: buildAdocPackage(
        [buildTextDiagramCard("blk-wrong-type-diagram", mismatchedPartId)],
        {
          extraParts: {
            [mismatchedPartId]: {
              id: mismatchedPartId,
              type: "application/x-alidocs-plugin-formula",
              version: 1,
              data: {
                type: "mermaid",
                code: "graph TD\n  WrongType --> ShouldDegrade",
              },
            },
          },
        },
      ),
    });

    const env = createTestEnv(server);

    const readRes = await runCli(
      ["doc", "read", nodeId, "--format", "json"],
      { env },
    );
    expect(readRes.exitCode).toBe(0);
    const readData = JSON.parse(readRes.stdout).data;
    expect(readData.opaqueBlockCount).toBe(1);
    expect(readData.hasOpaqueBlocks).toBe(true);
    expect(readData.blocks).toMatchObject([
      {
        blockId: "blk-wrong-type-diagram",
        type: "card",
        opaque: true,
        opaqueReason: "invalid_text_diagram_part",
        markdown: '<!-- block:blk-wrong-type-diagram type:card subtype:empty_text_diagram summary:"文本绘图插件载荷异常" -->',
      },
    ]);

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
    expect(JSON.parse(overwriteRes.stdout)).toMatchObject({
      ok: false,
      errorCode: "UNSUPPORTED_OVERWRITE_RISK",
      details: {
        opaqueBlockCount: 1,
        affectedOpaqueBlocks: [
          {
            blockId: "blk-wrong-type-diagram",
            type: "card",
            reason: "invalid_text_diagram_part",
          },
        ],
      },
    });
    expect(server.wsConnections).toHaveLength(0);
  });

  it("写侧支持显式文本绘图语言（plantuml / puml / dot / graphviz / d2 等）路由为文本绘图插件卡片并无损往返，普通代码语言（ts / text / json / bash）保持普通代码块", async () => {
    const server = await harness.startServer();

    const nodeId = "nodeExplicitDiagramLangs001";
    server.setDocument({
      nodeId,
      title: "多语言文本绘图往返测试",
      baseVersion: 1,
      packageContent: buildAdocPackage([]),
    });

    const env = createTestEnv(server);
    const plantumlCode = "@startuml\nAlice -> Bob: Hello\n@enduml";
    const dotCode = "digraph G {\n  A -> B;\n}";
    const d2Code = "client -> server: request";
    const markdown = [
      "```plantuml",
      plantumlCode,
      "```",
      "",
      "```puml",
      "@startuml\nClient -> Gateway: Ping\n@enduml",
      "```",
      "",
      "```dot",
      dotCode,
      "```",
      "",
      "```d2",
      d2Code,
      "```",
      "",
      "```ts",
      "const lang = 'ts';",
      "```",
      "",
      "```text",
      "@startuml\nPLAIN_CODE_ONLY\n@enduml",
      "```",
      "",
      "```json",
      "{\"ok\": true}",
      "```",
      "",
      "```bash",
      "echo hello",
      "```",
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
    const writeParsed = JSON.parse(writeRes.stdout);
    // 8 body blocks (4 text_diagram + 4 code) + 4 init_we_plugin = 12 operations
    expect(writeParsed).toMatchObject({
      ok: true,
      data: {
        applied: true,
        verified: true,
        operationCount: 12,
      },
    });
    expect(
      (writeParsed.data.addedBlocks as Array<{ type: string; opaque?: boolean }>).map(
        (b) => ({ type: b.type, opaque: b.opaque }),
      ),
    ).toEqual([
      { type: "text_diagram", opaque: false },
      { type: "text_diagram", opaque: false },
      { type: "text_diagram", opaque: false },
      { type: "text_diagram", opaque: false },
      { type: "code", opaque: false },
      { type: "code", opaque: false },
      { type: "code", opaque: false },
      { type: "code", opaque: false },
    ]);

    // 核对单次 /s/delta 中文本绘图插件 init_we_plugin 的规范 type 与 code 载荷
    const deltaFrame = server.wsConnections[0]!.frames
      .filter((f) => f.direction === "inbound")
      .find((f) => f.frame.path === "/s/delta")!.frame;
    const ops = JSON.parse(
      (deltaFrame.payload as Record<string, unknown>).operations as string,
    ) as Array<{
      targetType: string;
      value: {
        type?: string;
        payload?: { data?: { type?: string; code?: string } };
      };
    }>;
    const diagramPluginPayloads = ops
      .filter((op) => op.targetType === TEXT_DIAGRAM_PLUGIN_TYPE)
      .map((op) => op.value.payload?.data);
    expect(diagramPluginPayloads).toEqual([
      { type: "plantuml", code: plantumlCode },
      { type: "plantuml", code: "@startuml\nClient -> Gateway: Ping\n@enduml" },
      { type: "graphviz", code: dotCode },
      { type: "d2", code: d2Code },
    ]);

    // 纯 HTTP 回读验证 plantuml 等显式文本绘图语言与普通代码块全部无损还原
    const readRes = await runCli(
      ["doc", "read", nodeId, "--format", "markdown"],
      { env },
    );
    expect(readRes.exitCode).toBe(0);
    const readData = JSON.parse(readRes.stdout).data;
    expect(readData.opaqueBlockCount).toBe(0);
    expect(readData.markdown).toBe(
      [
        `\`\`\`plantuml\n${plantumlCode}\n\`\`\``,
        "```plantuml\n@startuml\nClient -> Gateway: Ping\n@enduml\n```",
        `\`\`\`graphviz\n${dotCode}\n\`\`\``,
        `\`\`\`d2\n${d2Code}\n\`\`\``,
        "```ts\nconst lang = 'ts';\n```",
        "```text\n@startuml\nPLAIN_CODE_ONLY\n@enduml\n```",
        "```json\n{\"ok\": true}\n```",
        "```bash\necho hello\n```",
      ].join("\n\n"),
    );
  });
});
