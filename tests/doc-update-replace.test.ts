import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import { runCli } from "../src/cli/run-cli.js";
import { buildAdocPackage } from "./helpers/fake-alidocs-http.js";
import {
  startFakeAlidocsServer,
  type FakeAlidocsServer,
} from "./helpers/fake-alidocs-server.js";

const tempDirs: string[] = [];
const activeServers: FakeAlidocsServer[] = [];

function createTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dtdoc-doc-replace-test-"));
  tempDirs.push(dir);
  return dir;
}

function createTempSessionPath(): string {
  return path.join(createTempDir(), "session.json");
}

function createServerEnv(server: FakeAlidocsServer, cookie?: string) {
  return {
    DTDOC_SESSION_PATH: createTempSessionPath(),
    DTDOC_ALIDOCS_BASE_URL: server.baseUrl,
    DTDOC_COLLAB_BASE_URL: server.baseUrl,
    DTDOC_COLLAB_WS_URL: server.wsBaseUrl,
    DINGTALK_COOKIE:
      cookie ??
      "doc_atoken=DOC_ATOKEN_REPLACE_SECRET_112233; XSRF-TOKEN=XSRF_REPLACE_SECRET_445566",
  };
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

describe("dtdoc doc update --mode replace 局部精准替换与非目标块无损保护", () => {
  it("支持按 --block-id 1 对 1 精准替换单个目标块，生成 t=6 + t=1 且前后普通块与各类保留块（表格/图片/白板/高亮块）100% 无损", async () => {
    const server = await startFakeAlidocsServer();
    activeServers.push(server);

    const nodeId = "nodeReplaceBlockIdSingle001";
    const docKey = "docKey_replace_001";
    const accessToken = "ACCESS_TOKEN_REPLACE_SINGLE_SECRET_990011";

    const beforeTableRaw = [
      "table",
      { uuid: "blk-opaque-table", colsWidth: [180, 240], border: "solid" },
      [
        "tr",
        { uuid: "tr-1" },
        [
          "td",
          { uuid: "td-1" },
          [
            "p",
            { uuid: "cell-p-1" },
            ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, "表格保留单元"]],
          ],
        ],
      ],
    ] as const;

    const beforeImageRaw = [
      "p",
      { uuid: "blk-opaque-img" },
      ["img", { src: "https://alidocs.dingtalk.com/img/arch.png", width: 640 }],
    ] as const;

    const targetParagraphRaw = [
      "p",
      { uuid: "blk-target-mid" },
      [
        "span",
        { "data-type": "text" },
        ["span", { "data-type": "leaf" }, "待替换的旧进度描述"],
      ],
    ] as const;

    const afterWhiteboardRaw = [
      "card",
      {
        uuid: "blk-opaque-whiteboard",
        cardType: "whiteboard",
        boardId: "wb-12345",
      },
    ] as const;

    const afterCalloutRaw = [
      "container",
      {
        uuid: "blk-opaque-callout",
        subType: "colorBlocks",
        metadata: { bgcolor: "#FFF7E6" },
      },
      [
        "p",
        { uuid: "callout-inner-p" },
        ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, "高亮块重要提醒"]],
        ["img", { uuid: "callout-inner-img", src: "https://example.com/callout-a.png", width: 320 }],
      ],
    ] as const;

    const trailingParagraphRaw = [
      "p",
      { uuid: "blk-trailing-normal" },
      ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, "尾部保持不变段落"]],
    ] as const;

    server.setDocument({
      nodeId,
      docKey,
      title: "局部替换无损测试文档",
      accessToken,
      baseVersion: 3,
      packageContent: buildAdocPackage([
        [
          "h1",
          { uuid: "blk-heading-top" },
          ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, "项目周报"]],
        ],
        structuredClone(beforeTableRaw),
        structuredClone(beforeImageRaw),
        structuredClone(targetParagraphRaw),
        structuredClone(afterWhiteboardRaw),
        structuredClone(afterCalloutRaw),
        structuredClone(trailingParagraphRaw),
      ]),
    });

    const env = createServerEnv(server);

    const res = await runCli(
      [
        "doc",
        "update",
        `https://alidocs.dingtalk.com/i/nodes/${nodeId}`,
        "--mode",
        "replace",
        "--block-id",
        "blk-target-mid",
        "--content",
        "已更新的 **最新** 进度描述",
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
        dryRun: false,
        applied: true,
        baseRevision: 3,
        ackVersion: 4,
        newRevision: 4,
        verified: true,
        operationCount: 2,
        locator: "blockId",
        targetIndex: 3,
        preservedBlockCount: 6,
        preservedOpaqueBlockCount: 4,
        riskSummary: {
          level: "low",
          affectsOpaqueBlocks: false,
          affectedOpaqueBlocks: [],
        },
      },
    });
    expect(parsed.data.targetBlocks).toEqual([
      expect.objectContaining({
        index: 3,
        blockId: "blk-target-mid",
        type: "paragraph",
        text: "待替换的旧进度描述",
      }),
    ]);
    expect(parsed.data.addedBlocks).toHaveLength(1);
    expect(parsed.data.addedBlocks[0]).toMatchObject({
      index: 3,
      type: "paragraph",
      text: "已更新的 最新 进度描述",
      markdown: "已更新的 **最新** 进度描述",
    });
    const newBlockId = parsed.data.addedBlocks[0].blockId as string;
    expect(newBlockId).toBeTruthy();
    expect(newBlockId).not.toBe("blk-target-mid");

    // 验证 WS 线协议：精准发出 1 条 t=6（含旧块原始 JSONML）+ 1 条 t=1（在原索引 [3] 插入新块）
    expect(server.wsConnections).toHaveLength(1);
    const inboundFrames = server.wsConnections[0]!.frames
      .filter((f) => f.direction === "inbound")
      .map((f) => f.frame);
    expect(inboundFrames.map((f) => f.path)).toEqual(["/create", "/s/delta"]);

    const deltaPayload = inboundFrames[1]!.payload as Record<string, unknown>;
    expect(deltaPayload.contextVersion).toBe(3);
    const ops = JSON.parse(deltaPayload.operations as string) as Array<{
      targetId: string;
      targetType: string;
      value: { t: number; p: number[]; n: unknown; v: number; rt: string };
      version: number;
    }>;
    expect(ops).toHaveLength(2);
    expect(ops[0]).toEqual({
      targetId: "00000000-0000-0000-0000-000000000001",
      targetType: "application/x-alidocs-word",
      version: 1,
      value: {
        t: 6,
        p: [3],
        n: targetParagraphRaw,
        v: 1,
        rt: "body",
      },
    });
    expect(ops[1]).toMatchObject({
      targetId: "00000000-0000-0000-0000-000000000001",
      targetType: "application/x-alidocs-word",
      version: 1,
      value: {
        t: 1,
        p: [3],
        v: 1,
        rt: "body",
      },
    });

    // 通过纯 HTTP doc read --format json 验证远端所有块（含 4 类保留块）的 uuid、顺序与原始 JSONML 100% 无损
    const readRes = await runCli(["doc", "read", nodeId, "--format", "json"], {
      env,
    });
    expect(readRes.exitCode).toBe(0);
    const readJson = JSON.parse(readRes.stdout);
    expect(readJson.data.revision).toBe(4);
    expect(readJson.data.opaqueBlockCount).toBe(4);

    const blocks = readJson.data.blocks as Array<{
      index: number;
      blockId: string;
      type: string;
      opaque: boolean;
      text: string;
      raw: unknown;
    }>;
    expect(blocks.map((b) => b.blockId)).toEqual([
      "blk-heading-top",
      "blk-opaque-table",
      "blk-opaque-img",
      newBlockId,
      "blk-opaque-whiteboard",
      "blk-opaque-callout",
      "blk-trailing-normal",
    ]);
    expect(blocks[1]!.raw).toEqual(beforeTableRaw);
    expect(blocks[2]!.raw).toEqual(beforeImageRaw);
    expect(blocks[3]!.text).toBe("已更新的 最新 进度描述");
    expect(blocks[4]!.raw).toEqual(afterWhiteboardRaw);
    expect(blocks[5]!.raw).toEqual(afterCalloutRaw);
    expect(blocks[6]!.raw).toEqual(trailingParagraphRaw);
  });

  it("支持按 --block-id 将 1 个旧块替换为多个新块（1 对多），并在原索引顺序展开插入且保护前后保留块", async () => {
    const server = await startFakeAlidocsServer();
    activeServers.push(server);

    const nodeId = "nodeReplaceOneToMany001";
    const beforeCalloutRaw = [
      "container",
      { uuid: "blk-callout-before", subType: "colorBlocks" },
      [
        "p",
        { uuid: "callout-p" },
        ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, "前置保留高亮块"]],
      ],
      [
        "card",
        { uuid: "callout-inner-card", cardType: "whiteboard", boardId: "wb-callout-1" },
      ],
    ] as const;
    const targetRaw = [
      "p",
      { uuid: "blk-expand-target" },
      ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, "占位段落待展开"]],
    ] as const;
    const afterTableRaw = [
      "table",
      { uuid: "blk-table-after", colsWidth: [120, 120] },
      ["tr", { uuid: "tr-after-1" }],
    ] as const;

    server.setDocument({
      nodeId,
      title: "1 对多块替换测试文档",
      baseVersion: 5,
      packageContent: buildAdocPackage([
        structuredClone(beforeCalloutRaw),
        structuredClone(targetRaw),
        structuredClone(afterTableRaw),
      ]),
    });

    const env = createServerEnv(server);
    const multiBlockMarkdown = [
      "## 架构拆解",
      "",
      "替换后的说明段落。",
      "",
      "- 子项一",
      "- 子项二",
      "",
      "```ts",
      "const ok = true;",
      "```",
    ].join("\n");

    const res = await runCli(
      [
        "doc",
        "update",
        nodeId,
        "--mode=replace",
        "--block-id=blk-expand-target",
        "--content",
        multiBlockMarkdown,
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
        newRevision: 6,
        verified: true,
        targetIndex: 1,
        operationCount: 6, // 1 条 t=6 + 5 条 t=1
        preservedBlockCount: 2,
        preservedOpaqueBlockCount: 2,
      },
    });
    expect(parsed.data.addedBlocks).toHaveLength(5);
    expect(
      parsed.data.addedBlocks.map((b: { index: number; type: string }) => ({
        index: b.index,
        type: b.type,
      })),
    ).toEqual([
      { index: 1, type: "heading" },
      { index: 2, type: "paragraph" },
      { index: 3, type: "bullet_list_item" },
      { index: 4, type: "bullet_list_item" },
      { index: 5, type: "code" },
    ]);

    // 验证 WS 操作序列：t=6@[1]，随后 t=1@[1],[2],[3],[4],[5]
    const deltaFrame = server.wsConnections[0]!.frames
      .filter((f) => f.direction === "inbound")
      .map((f) => f.frame)
      .find((f) => f.path === "/s/delta")!;
    const ops = JSON.parse(
      (deltaFrame.payload as Record<string, unknown>).operations as string,
    ) as Array<{ value: { t: number; p: number[] } }>;
    expect(ops.map((o) => ({ t: o.value.t, p: o.value.p }))).toEqual([
      { t: 6, p: [1] },
      { t: 1, p: [1] },
      { t: 1, p: [2] },
      { t: 1, p: [3] },
      { t: 1, p: [4] },
      { t: 1, p: [5] },
    ]);

    // 纯 HTTP 回读验证：Markdown 与保留块 raw JSONML 完全正确
    const readRes = await runCli(["doc", "read", nodeId, "--format", "json"], {
      env,
    });
    const readJson = JSON.parse(readRes.stdout);
    expect(readJson.data.revision).toBe(6);
    expect(readJson.data.markdown).toBe(
      [
        "<!-- block:blk-callout-before type:callout -->",
        "",
        multiBlockMarkdown,
        "",
        '<!-- block:blk-table-after type:table subtype:complex_table summary:"含复杂样式、结构或内容" -->',
      ].join("\n"),
    );
    const blocks = readJson.data.blocks as Array<{
      index: number;
      blockId: string;
      raw: unknown;
    }>;
    expect(blocks).toHaveLength(7);
    expect(blocks[0]!.blockId).toBe("blk-callout-before");
    expect(blocks[0]!.raw).toEqual(beforeCalloutRaw);
    expect(blocks[6]!.blockId).toBe("blk-table-after");
    expect(blocks[6]!.raw).toEqual(afterTableRaw);
  });

  it("严格校验定位参数互斥与必填规则（缺定位、双定位、空定位、空内容返回 INVALID_ARGUMENT），--block-id 未命中返回 TARGET_NOT_FOUND 且零 WS 建连", async () => {
    const server = await startFakeAlidocsServer();
    activeServers.push(server);

    const nodeId = "nodeReplaceLocatorValidation001";
    server.setDocument({
      nodeId,
      title: "定位校验文档",
      baseVersion: 2,
      packageContent: buildAdocPackage([
        [
          "p",
          { uuid: "blk-only-1" },
          ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, "唯一正文"]],
        ],
      ]),
    });

    const env = createServerEnv(server);

    // 1. 既未传 --block-id 也未传 --match -> INVALID_ARGUMENT
    const missingLocator = await runCli(
      ["doc", "update", nodeId, "--mode", "replace", "--content", "新内容", "--yes"],
      { env },
    );
    expect(missingLocator.exitCode).toBe(2);
    expect(JSON.parse(missingLocator.stdout)).toMatchObject({
      ok: false,
      command: "doc.update",
      errorCode: "INVALID_ARGUMENT",
    });

    // 2. 同时传入 --block-id 与 --match -> INVALID_ARGUMENT
    const bothLocators = await runCli(
      [
        "doc",
        "update",
        nodeId,
        "--mode",
        "replace",
        "--block-id",
        "blk-only-1",
        "--match",
        "唯一正文",
        "--content",
        "新内容",
        "--yes",
      ],
      { env },
    );
    expect(bothLocators.exitCode).toBe(2);
    expect(JSON.parse(bothLocators.stdout)).toMatchObject({
      ok: false,
      command: "doc.update",
      errorCode: "INVALID_ARGUMENT",
    });

    // 3. --block-id 为纯空白 -> INVALID_ARGUMENT
    const blankBlockId = await runCli(
      [
        "doc",
        "update",
        nodeId,
        "--mode",
        "replace",
        "--block-id",
        "   ",
        "--content",
        "新内容",
        "--yes",
      ],
      { env },
    );
    expect(blankBlockId.exitCode).toBe(2);
    expect(JSON.parse(blankBlockId.stdout).errorCode).toBe("INVALID_ARGUMENT");

    // 4. --match 为纯空白 -> INVALID_ARGUMENT
    const blankMatch = await runCli(
      [
        "doc",
        "update",
        nodeId,
        "--mode",
        "replace",
        "--match",
        "   ",
        "--content",
        "新内容",
        "--yes",
      ],
      { env },
    );
    expect(blankMatch.exitCode).toBe(2);
    expect(JSON.parse(blankMatch.stdout).errorCode).toBe("INVALID_ARGUMENT");

    // 5. 替换内容为空白 -> INVALID_ARGUMENT
    const blankContent = await runCli(
      [
        "doc",
        "update",
        nodeId,
        "--mode",
        "replace",
        "--block-id",
        "blk-only-1",
        "--content",
        "   \n  ",
        "--yes",
      ],
      { env },
    );
    expect(blankContent.exitCode).toBe(2);
    expect(JSON.parse(blankContent.stdout).errorCode).toBe("INVALID_ARGUMENT");

    // 6. --block-id 不存在 -> TARGET_NOT_FOUND (exitCode 5)
    const missingBlock = await runCli(
      [
        "doc",
        "update",
        nodeId,
        "--mode",
        "replace",
        "--block-id",
        "blk-nonexistent-999",
        "--content",
        "新内容",
        "--yes",
      ],
      { env },
    );
    expect(missingBlock.exitCode).toBe(5);
    expect(JSON.parse(missingBlock.stdout)).toMatchObject({
      ok: false,
      command: "doc.update",
      errorCode: "TARGET_NOT_FOUND",
      details: {
        locator: "blockId",
        blockId: "blk-nonexistent-999",
        nodeId,
      },
    });

    // 全程零 WS 建连，远端 revision 保持 2
    expect(server.wsConnections).toHaveLength(0);
    expect(server.getCurrentRevision(nodeId)).toBe(2);
  });

  it("支持按 --match 纯文本唯一匹配替换（自动跳过保留块、兼容 --content-file/stdin）；零命中返回 TARGET_NOT_FOUND，多命中返回 AMBIGUOUS_MATCH 附候选列表且绝不写入远端", async () => {
    const server = await startFakeAlidocsServer();
    activeServers.push(server);

    const nodeId = "nodeReplaceMatchMode001";
    const opaqueTableRaw = [
      "table",
      { uuid: "blk-tbl-opaque", colsWidth: [200, 200] },
      [
        "tr",
        { uuid: "tr-m1" },
        [
          "td",
          { uuid: "td-m1" },
          [
            "p",
            { uuid: "td-p-1" },
            [
              "span",
              { "data-type": "text" },
              [
                "span",
                { "data-type": "leaf" },
                "仅存在于保留表格中的关键词 与 里程碑A",
              ],
            ],
          ],
        ],
      ],
    ] as const;

    server.setDocument({
      nodeId,
      title: "文本匹配替换测试文档",
      baseVersion: 1,
      packageContent: buildAdocPackage([
        [
          "h2",
          { uuid: "blk-dup-1" },
          ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, "风险项：数据库容量预警"]],
        ],
        [
          "p",
          { uuid: "blk-dup-2" },
          ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, "风险项：接口超时率上升"]],
        ],
        structuredClone(opaqueTableRaw),
        [
          "p",
          { uuid: "blk-unique-target" },
          ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, "里程碑A 当前进度 60%"]],
        ],
        [
          "p",
          { uuid: "blk-stdin-target" },
          ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, "待通过 stdin 替换的末尾说明"]],
        ],
      ]),
    });

    const env = createServerEnv(server);

    // 1. 多块命中 -> AMBIGUOUS_MATCH (exitCode 5)，附完整候选块 ID、类型与文本预览，零 WS 建连
    const multiMatch = await runCli(
      [
        "doc",
        "update",
        nodeId,
        "--mode",
        "replace",
        "--match",
        "风险项：",
        "--content",
        "不应被写入的内容",
        "--yes",
      ],
      { env },
    );
    expect(multiMatch.exitCode).toBe(5);
    const multiJson = JSON.parse(multiMatch.stdout);
    expect(multiJson).toMatchObject({
      ok: false,
      command: "doc.update",
      errorCode: "AMBIGUOUS_MATCH",
      details: {
        locator: "match",
        match: "风险项：",
        nodeId,
        matchCount: 2,
      },
    });
    expect(multiJson.details.candidates).toEqual([
      {
        index: 0,
        blockId: "blk-dup-1",
        type: "heading",
        textPreview: "风险项：数据库容量预警",
      },
      {
        index: 1,
        blockId: "blk-dup-2",
        type: "paragraph",
        textPreview: "风险项：接口超时率上升",
      },
    ]);
    expect(server.wsConnections).toHaveLength(0);
    expect(server.getCurrentRevision(nodeId)).toBe(1);

    // 2. 零命中（完全不存在）-> TARGET_NOT_FOUND (exitCode 5)，零 WS 建连
    const zeroMatch = await runCli(
      [
        "doc",
        "update",
        nodeId,
        "--mode",
        "replace",
        "--match",
        "完全不存在的文案",
        "--content",
        "不应写入",
        "--yes",
      ],
      { env },
    );
    expect(zeroMatch.exitCode).toBe(5);
    expect(JSON.parse(zeroMatch.stdout)).toMatchObject({
      ok: false,
      command: "doc.update",
      errorCode: "TARGET_NOT_FOUND",
      details: {
        locator: "match",
        match: "完全不存在的文案",
        nodeId,
      },
    });
    expect(server.wsConnections).toHaveLength(0);

    // 3. 仅在保留块内出现的文本 -> --match 默认跳过保留块，返回 TARGET_NOT_FOUND 并附 skippedOpaqueCandidates 提示
    const opaqueOnlyMatch = await runCli(
      [
        "doc",
        "update",
        nodeId,
        "--mode",
        "replace",
        "--match",
        "仅存在于保留表格中的关键词",
        "--content",
        "绝不误伤表格",
        "--yes",
      ],
      { env },
    );
    expect(opaqueOnlyMatch.exitCode).toBe(5);
    expect(JSON.parse(opaqueOnlyMatch.stdout)).toMatchObject({
      ok: false,
      command: "doc.update",
      errorCode: "TARGET_NOT_FOUND",
      details: {
        locator: "match",
        skippedOpaqueCandidates: [
          {
            index: 2,
            blockId: "blk-tbl-opaque",
            type: "table",
          },
        ],
      },
    });
    expect(server.wsConnections).toHaveLength(0);

    // 4. 唯一匹配可编辑块（尽管保留表格中也包含 "里程碑A"，自动跳过保留块）+ 通过 --content-file 输入
    const contentFile = path.join(createTempDir(), "replace-content.md");
    fs.writeFileSync(contentFile, "里程碑A 已完成 **100%**", "utf8");

    const uniqueMatchRes = await runCli(
      [
        "doc",
        "update",
        nodeId,
        "--mode",
        "replace",
        "--match",
        "里程碑A",
        "--content-file",
        contentFile,
        "--yes",
      ],
      { env },
    );
    expect(uniqueMatchRes.exitCode).toBe(0);
    const uniqueJson = JSON.parse(uniqueMatchRes.stdout);
    expect(uniqueJson).toMatchObject({
      ok: true,
      command: "doc.update",
      transport: "ws",
      data: {
        mode: "replace",
        locator: "match",
        targetIndex: 3,
        baseRevision: 1,
        newRevision: 2,
        verified: true,
      },
    });
    expect(uniqueJson.data.targetBlocks[0]).toMatchObject({
      blockId: "blk-unique-target",
      text: "里程碑A 当前进度 60%",
    });

    // 5. 通过 stdin 流 + --match 替换最后一个块
    const stdinRes = await runCli(
      [
        "doc",
        "update",
        nodeId,
        "--mode=replace",
        "--match=待通过 stdin 替换的末尾说明",
        "--yes",
      ],
      {
        env,
        stdin: Readable.from(["来自 stdin 的", "精准替换说明"]),
      },
    );
    expect(stdinRes.exitCode).toBe(0);
    expect(JSON.parse(stdinRes.stdout)).toMatchObject({
      ok: true,
      data: {
        baseRevision: 2,
        newRevision: 3,
        verified: true,
      },
    });

    // 6. 回读验证：保留表格 100% 无损，两个未命中块原样不变，两个目标块已精准更新
    const readRes = await runCli(["doc", "read", nodeId, "--format", "json"], {
      env,
    });
    const readJson = JSON.parse(readRes.stdout);
    expect(readJson.data.revision).toBe(3);
    const blocks = readJson.data.blocks as Array<{
      blockId: string;
      text: string;
      raw: unknown;
    }>;
    expect(blocks[0]!.blockId).toBe("blk-dup-1");
    expect(blocks[1]!.blockId).toBe("blk-dup-2");
    expect(blocks[2]!.blockId).toBe("blk-tbl-opaque");
    expect(blocks[2]!.raw).toEqual(opaqueTableRaw);
    expect(blocks[3]!.text).toBe("里程碑A 已完成 100%");
    expect(blocks[4]!.text).toBe("来自 stdin 的精准替换说明");
  });

  it("完整复用 --dry-run、--yes 确认门禁、--revision 乐观锁（含 --force 与 WS 并发冲突）与写后自动回读校验（WRITE_VERIFICATION_FAILED）", async () => {
    const server = await startFakeAlidocsServer();
    activeServers.push(server);

    const nodeId = "nodeReplaceSafetyGuard001";
    const secretAccessToken = "ACCESS_TOKEN_REPLACE_REDACT_776655";
    const secretDocAtoken = "DOC_ATOKEN_REPLACE_REDACT_889900";

    server.setDocument({
      nodeId,
      title: "替换模式安全护栏测试文档",
      accessToken: secretAccessToken,
      baseVersion: 6,
      packageContent: buildAdocPackage([
        [
          "p",
          { uuid: "blk-safe-target" },
          ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, "第 6 版原始段落"]],
        ],
        [
          "table",
          { uuid: "blk-safe-table", colsWidth: [150] },
          ["tr", { uuid: "tr-safe" }],
        ],
      ]),
    });

    const env = createServerEnv(
      server,
      `doc_atoken=${secretDocAtoken}; XSRF-TOKEN=XSRF_REPLACE_SAFE_1234`,
    );

    // 1. --dry-run 预览：返回目标块、待移除块、新增块预览与低风险评估，零 WS 建连，远端无变更
    const dryRunRes = await runCli(
      [
        "doc",
        "update",
        nodeId,
        "--mode",
        "replace",
        "--block-id",
        "blk-safe-target",
        "--content",
        "预览标题\n\n预览正文",
        "--dry-run",
      ],
      { env },
    );
    expect(dryRunRes.exitCode).toBe(0);
    const dryRunJson = JSON.parse(dryRunRes.stdout);
    expect(dryRunJson).toMatchObject({
      ok: true,
      command: "doc.update",
      nodeId,
      transport: "http",
      data: {
        mode: "replace",
        dryRun: true,
        applied: false,
        baseRevision: 6,
        operationCount: 3, // 1 条 t=6 + 2 条 t=1
        removedBlockCount: 1,
        targetIndex: 0,
        preservedBlockCount: 1,
        preservedOpaqueBlockCount: 1,
        riskSummary: {
          level: "low",
          affectsOpaqueBlocks: false,
          affectedOpaqueBlocks: [],
        },
      },
    });
    expect(dryRunJson.data.targetBlocks).toHaveLength(1);
    expect(dryRunJson.data.removedBlocks).toHaveLength(1);
    expect(dryRunJson.data.addedBlocks).toHaveLength(2);
    expect(server.wsConnections).toHaveLength(0);
    expect(server.getCurrentRevision(nodeId)).toBe(6);

    // 2. 缺 --yes 且非 --dry-run -> CONFIRMATION_REQUIRED (exitCode 4)，零 WS 建连
    const noYes = await runCli(
      [
        "doc",
        "update",
        nodeId,
        "--mode",
        "replace",
        "--block-id",
        "blk-safe-target",
        "--content",
        "未确认的替换",
      ],
      { env },
    );
    expect(noYes.exitCode).toBe(4);
    expect(JSON.parse(noYes.stdout)).toMatchObject({
      ok: false,
      command: "doc.update",
      errorCode: "CONFIRMATION_REQUIRED",
      details: {
        mode: "replace",
        nodeId,
        baseRevision: 6,
        removedBlockCount: 1,
        removedBlocks: [{ blockId: "blk-safe-target", index: 0 }],
        addedBlocks: [{ text: "未确认的替换", index: 0 }],
      },
    });
    expect(server.wsConnections).toHaveLength(0);

    // 3. 过期 --revision -> REVISION_CONFLICT (stage: pre_check)，零 WS 建连
    const staleRev = await runCli(
      [
        "doc",
        "update",
        nodeId,
        "--mode",
        "replace",
        "--block-id",
        "blk-safe-target",
        "--content",
        "过期版本替换",
        "--revision",
        "4",
        "--yes",
      ],
      { env },
    );
    expect(staleRev.exitCode).toBe(4);
    expect(JSON.parse(staleRev.stdout)).toMatchObject({
      ok: false,
      command: "doc.update",
      errorCode: "REVISION_CONFLICT",
      details: {
        stage: "pre_check",
        expectedRevision: 4,
        currentRevision: 6,
      },
    });
    expect(server.wsConnections).toHaveLength(0);

    // 4. --revision 4 --force --yes -> 跳过前置乐观锁，成功替换并升至 revision 7
    const forcedRes = await runCli(
      [
        "doc",
        "update",
        nodeId,
        "--mode",
        "replace",
        "--block-id",
        "blk-safe-target",
        "--content",
        "第 7 版已替换段落",
        "--revision",
        "4",
        "--force",
        "--yes",
      ],
      { env },
    );
    expect(forcedRes.exitCode).toBe(0);
    const forcedJson = JSON.parse(forcedRes.stdout);
    expect(forcedJson).toMatchObject({
      ok: true,
      transport: "ws",
      data: {
        baseRevision: 6,
        expectedRevision: 4,
        forced: true,
        newRevision: 7,
        verified: true,
      },
    });
    const replacedBlockId = forcedJson.data.addedBlocks[0].blockId as string;

    // 5. 提交期间并发修改 -> REVISION_CONFLICT (stage: ws_submit)
    server.setWsBehavior({ kind: "concurrent_bump_before_delta", bumpBy: 1 });
    const concurrentErr = await runCli(
      [
        "doc",
        "update",
        nodeId,
        "--mode",
        "replace",
        "--block-id",
        replacedBlockId,
        "--content",
        "并发冲突内容",
        "--revision",
        "7",
        "--yes",
      ],
      { env },
    );
    expect(concurrentErr.exitCode).toBe(4);
    expect(JSON.parse(concurrentErr.stdout)).toMatchObject({
      ok: false,
      command: "doc.update",
      errorCode: "REVISION_CONFLICT",
      details: {
        stage: "ws_submit",
        expectedRevision: 7,
        currentRevision: 8,
      },
    });

    // 6. 写后回读校验失败：服务端仅返回 ack 并递增修订版本，但未实际替换文档块 -> WRITE_VERIFICATION_FAILED
    server.setWsBehavior({
      kind: "ack_without_persist",
      ackVersion: 9,
      bumpRevisionOnly: true,
    });
    const verifyFail = await runCli(
      [
        "doc",
        "update",
        nodeId,
        "--mode",
        "replace",
        "--block-id",
        replacedBlockId,
        "--content",
        "未持久化的替换内容",
        "--revision",
        "8",
        "--yes",
      ],
      { env },
    );
    expect(verifyFail.exitCode).toBe(6);
    const verifyFailJson = JSON.parse(verifyFail.stdout);
    expect(verifyFailJson).toMatchObject({
      ok: false,
      command: "doc.update",
      errorCode: "WRITE_VERIFICATION_FAILED",
      details: {
        mode: "replace",
        baseRevision: 8,
        ackVersion: 9,
        readBackRevision: 9,
      },
    });
    // 回读校验应同时检测到旧目标块仍在且新替换块缺失
    const reasons = verifyFailJson.details.reasons as string[];
    expect(reasons.some((r) => r.includes(replacedBlockId))).toBe(true);
    expect(reasons.some((r) => r.includes("未在回读文档中找到替换后的新块"))).toBe(true);

    // 零凭据泄露检查
    const combinedOutput = `${verifyFail.stdout}\n${verifyFail.stderr}`;
    expect(combinedOutput).not.toContain(secretAccessToken);
    expect(combinedOutput).not.toContain(secretDocAtoken);
  });

  it("单块替换预览保留块摘要，要求 --force，并校验其余保留块无损", async () => {
    const server = await startFakeAlidocsServer();
    activeServers.push(server);

    const nodeId = "nodeReplaceOpaqueRiskAndVerify001";
    const cardTargetRaw = [
      "card",
      { uuid: "blk-card-target", cardType: "vote", voteId: "v-1" },
    ] as const;
    const siblingTableRaw = [
      "table",
      { uuid: "blk-table-sibling", colsWidth: [100, 100] },
      ["tr", { uuid: "tr-sib-1" }],
    ] as const;
    const normalParaRaw = [
      "p",
      { uuid: "blk-normal-para" },
      ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, "普通待替换段落"]],
    ] as const;

    server.setDocument({
      nodeId,
      title: "保留块风险与完整性回读测试文档",
      baseVersion: 2,
      packageContent: buildAdocPackage([
        structuredClone(cardTargetRaw),
        structuredClone(siblingTableRaw),
        structuredClone(normalParaRaw),
      ]),
    });

    const env = createServerEnv(server);
    const affectedOpaqueBlocks = [{
      blockId: "blk-card-target",
      type: "card",
      index: 0,
      reason: expect.any(String),
      subtype: "vote",
      summary: "cardType:vote",
    }];

    // 1. 显式 --block-id 指向保留块：--dry-run 必须返回高风险 riskSummary
    const opaqueDryRun = await runCli(
      [
        "doc",
        "update",
        nodeId,
        "--mode",
        "replace",
        "--block-id",
        "blk-card-target",
        "--content",
        "替换为纯文本说明",
        "--dry-run",
      ],
      { env },
    );
    expect(opaqueDryRun.exitCode).toBe(0);
    expect(JSON.parse(opaqueDryRun.stdout)).toMatchObject({
      ok: true,
      transport: "http",
      data: {
        mode: "replace",
        dryRun: true,
        riskSummary: {
          level: "high",
          affectsOpaqueBlocks: true,
          affectedOpaqueBlocks,
        },
        preservedOpaqueBlockCount: 1,
      },
    });
    expect(server.wsConnections).toHaveLength(0);

    const updateArgs = [
      "doc", "update", nodeId, "--mode", "replace", "--block-id", "blk-card-target",
      "--content", "替换为纯文本说明",
    ];
    const protectedReplace = await runCli([...updateArgs, "--yes"], { env });
    expect(protectedReplace.exitCode, protectedReplace.stdout).toBe(4);
    expect(JSON.parse(protectedReplace.stdout)).toMatchObject({
      errorCode: "OPAQUE_BLOCK_PROTECTED",
      details: { affectedOpaqueBlocks },
    });
    expect(server.wsConnections).toHaveLength(0);

    // 2. 经 --force --yes 确认后仅替换该保留块。
    const opaqueReplace = await runCli(
      [...updateArgs, "--force", "--yes"],
      { env },
    );
    expect(opaqueReplace.exitCode).toBe(0);
    expect(JSON.parse(opaqueReplace.stdout)).toMatchObject({
      ok: true,
      transport: "ws",
      data: {
        baseRevision: 2,
        newRevision: 3,
        verified: true,
        riskSummary: {
          level: "high",
          affectsOpaqueBlocks: true,
          affectedOpaqueBlocks,
        },
      },
    });

    // 3. 验证写后回读对非目标保留块无损的硬校验：
    // 通过 HTTP 接缝在写后回读响应中人为篡改保留表格属性，应触发 WRITE_VERIFICATION_FAILED
    let docDataCalls = 0;
    const corruptingFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      const response = await globalThis.fetch(input, init);
      if (url.includes("/api/document/data")) {
        docDataCalls += 1;
        if (docDataCalls === 2) {
          const payload = (await response.json()) as {
            data: { documentContent: { checkpoint: { content: string } } };
          };
          const pkg = JSON.parse(
            payload.data.documentContent.checkpoint.content,
          ) as {
            main: string;
            parts: Record<string, { data: { body: unknown[] } }>;
          };
          const body = pkg.parts[pkg.main]!.data.body;
          // 篡改非目标保留表格（位于 index 1 -> body[3]）的列宽属性
          const tbl = body[3] as [string, Record<string, unknown>, ...unknown[]];
          tbl[1].colsWidth = [999, 999];
          payload.data.documentContent.checkpoint.content = JSON.stringify(pkg);
          return new Response(JSON.stringify(payload), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
      }
      return response;
    };

    const tamperedReadBack = await runCli(
      [
        "doc",
        "update",
        nodeId,
        "--mode",
        "replace",
        "--block-id",
        "blk-normal-para",
        "--content",
        "更新后的普通段落",
        "--yes",
      ],
      { env, fetchImpl: corruptingFetch },
    );
    expect(tamperedReadBack.exitCode).toBe(6);
    const tamperedJson = JSON.parse(tamperedReadBack.stdout);
    expect(tamperedJson).toMatchObject({
      ok: false,
      command: "doc.update",
      errorCode: "WRITE_VERIFICATION_FAILED",
    });
    expect(
      (tamperedJson.details.reasons as string[]).some(
        (r) => r.includes("blk-table-sibling") && r.includes("原始 JSONML"),
      ),
    ).toBe(true);
  });
});
