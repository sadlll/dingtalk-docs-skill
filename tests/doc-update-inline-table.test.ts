import { afterEach, expect, it } from "vitest";
import type { JsonMlElement } from "../src/adapters/types.js";
import { runCli } from "../src/cli/run-cli.js";
import fixture from "./fixtures/adoc-inline-compaction.json";
import { buildAdocPackage } from "./helpers/fake-alidocs-http.js";
import { createTestServerHarness } from "./helpers/test-env.js";

const harness = createTestServerHarness({
  tempDirPrefix: "dtdoc-inline-table-test-",
  cookieHeader: "doc_atoken=TABLE_COOKIE_SECRET; XSRF-TOKEN=TABLE_XSRF_SECRET",
});
afterEach(() => harness.cleanup());

const nodeId = "nodeInlineTable01";
const tableId = "sample-table-1";
const sample = fixture.mergedCellReplace;
const keep: JsonMlElement = ["p", { uuid: "untouched" }, ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, "其他段落"]]];

async function setup(
  table = sample.before as JsonMlElement,
  packageOptions?: Parameters<typeof buildAdocPackage>[1],
) {
  const server = await harness.startServer();
  server.setDocument({ nodeId, baseVersion: 174, packageContent: buildAdocPackage([keep, table], packageOptions) });
  const env = harness.createTestEnv(server);
  const run = (args: string[]) => runCli(["doc", ...args], { env });
  return {
    server,
    run,
    update: (args: string[]) => run(["update", nodeId, "--mode", "inline", "--block-id", tableId, ...args]),
    read: () => run(["read", nodeId, "--format", "json"]),
  };
}

const replaceMergedCell = ["--row", "1", "--column", "1", "--match", "原值", "--content", "更新值"];

it("预检并替换合并且着色的单元格原文，从压缩快照核对整张表", async () => {
  const { server, update, read } = await setup();
  const preview = await update([...replaceMergedCell, "--dry-run"]);
  expect(preview.response, preview.stdout).toMatchObject({
    ok: true,
    data: {
      applied: false,
      baseRevision: 174,
      inlineChange: {
        blockId: tableId,
        targetType: "tableCell",
        cellId: "sample-tc-3",
        row: 1,
        column: 1,
        beforeText: "DTDOC45 表格 原值",
        afterText: "DTDOC45 表格 更新值",
      },
      riskSummary: { affectsOpaqueBlocks: false },
    },
  });
  expect(server.wsConnections).toHaveLength(0);

  const written = await update([...replaceMergedCell, "--revision", "174", "--yes"]);
  expect(written.response, written.stdout).toMatchObject({
    ok: true,
    data: {
      applied: true,
      verified: true,
      verificationStatus: "verified",
      verification: { snapshotCompacted: true, readBackBaseVersion: 175, readBackAppliedDeltaCount: 0 },
      inlineChange: { expectedRaw: sample.after },
    },
  });
  expect((await read()).response).toMatchObject({
    ok: true,
    data: { blocks: [{ raw: keep }, { blockId: tableId, opaque: true, raw: sample.after }] },
  });

  const deltas = server.wsConnections.flatMap(({ frames }) =>
    frames.filter(({ direction, frame }) => direction === "inbound" && frame.path === "/s/delta"),
  );
  expect(deltas).toHaveLength(1);
  const { operations } = deltas[0]!.frame.payload as { operations: string };
  expect(JSON.parse(operations).map(({ value }: { value: unknown }) => value)).toEqual(
    sample.operationValues.map((value) => ({ ...value, p: [1, 0, 0, 0, 0] })),
  );
});

it("续占位后的可见第 3 列定位到本行第二个原始单元格", async () => {
  const { update, read } = await setup();
  expect((await read()).response).toMatchObject({
    ok: true,
    data: { blocks: [{}, { opaqueSummary: expect.stringContaining("3行×3列") }] },
  });
  const result = await update([
    "--row=2", "--column=3", "--match", "右下", "--content", "新右下", "--revision", "174", "--yes",
  ]);
  expect(result.response, result.stdout).toMatchObject({
    ok: true,
    data: {
      verified: true,
      inlineChange: { row: 2, column: 3, cellId: "sample-tc-12", beforeText: "右下", afterText: "新右下" },
    },
  });
  const expected = structuredClone(sample.before) as JsonMlElement;
  const secondRow = expected[3] as JsonMlElement;
  (secondRow[3] as JsonMlElement)[2] = plainParagraph("新右下", "sample-p-13");
  expect((await read()).response).toMatchObject({
    ok: true,
    data: { blocks: [{ raw: keep }, { raw: expected }] },
  });
});

function plainParagraph(text: string, uuid: string): JsonMlElement {
  return ["p", { uuid }, ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, text]]];
}

function mergedCell(table: JsonMlElement): JsonMlElement {
  return (table[2] as JsonMlElement)[2] as JsonMlElement;
}

it.each([
  [["--row", "1", "--column", "2"], "左上角 (1, 1)"],
  [["--row", "2", "--column", "1"], "左上角 (1, 1)"],
  [["--row", "2", "--column", "2"], "左上角 (1, 1)"],
  [["--row", "1", "--column", "4"], "超出表格的可见网格"],
  [["--row", "2", "--column", "4"], "超出表格的可见网格"],
  [["--row", "4", "--column", "1"], "超出表格的可见网格"],
  [["--row", "0", "--column", "1"], "从 1 开始的整数坐标"],
  [["--row", "1", "--column", "1.5"], "从 1 开始的整数坐标"],
  [["--row", "1", "--column", "9007199254740993"], "从 1 开始的整数坐标"],
  [["--row", "1", "--column", "1", "--row", "2"], "只传入一个"],
  [["--row", "1"], "必须成对传入"],
  [["--column", "1"], "必须成对传入"],
  [[], "需要 --row 与 --column"],
])("拒绝无效或被合并覆盖的坐标 %j", async (coordinates, message) => {
  const { server, update } = await setup();
  const result = await update([...coordinates, "--match", "原值", "--content", "更新值", "--dry-run"]);
  expect(result.response, result.stdout).toMatchObject({
    ok: false,
    errorCode: "INVALID_ARGUMENT",
    message: expect.stringContaining(message),
  });
  expect(server.wsConnections).toHaveLength(0);
});

it("压缩快照改变表格中未编辑对象的插件部件时返回核验失败", async () => {
  const table = structuredClone(sample.before) as JsonMlElement;
  const id = "sample-cell-formula-part";
  const type = "application/x-alidocs-plugin-formula";
  mergedCell(table).push(["p", { uuid: "sample-cell-formula-p" }, ["tag", {
    uuid: "sample-cell-formula", tagType: "hetu", metadata: { id, type },
  }]]);
  const { server, update, read } = await setup(table, {
    extraParts: { [id]: { id, type, version: 1, data: { formula: "x^2" } } },
  });
  const preview = await update([...replaceMergedCell, "--dry-run"]);
  if (!preview.response.ok) throw new Error(preview.stdout);
  const { expectedContentFingerprint, expectedRaw } = preview.response.data.inlineChange as {
    expectedContentFingerprint: string;
    expectedRaw: JsonMlElement;
  };
  expect(expectedContentFingerprint).toMatch(/^[a-f0-9]{64}$/);

  server.setWsBehavior({
    kind: "ack_mutate_persisted_document",
    mutateDocument({ parts }) {
      parts[id]!.data = { formula: "x^3" };
    },
  });

  const result = await update([...replaceMergedCell, "--revision", "174", "--yes"]);
  expect(result.response, result.stdout).toMatchObject({
    ok: false,
    errorCode: "WRITE_VERIFICATION_FAILED",
    details: { snapshotCompacted: true, reasons: expect.arrayContaining([expect.stringContaining(id)]) },
  });

  const altered = await read();
  expect(altered.response).toMatchObject({
    ok: true,
    data: { baseVersion: 175, appliedDeltaCount: 0, blocks: [{ raw: keep }, { raw: expectedRaw }] },
  });
  if (!altered.response.ok) throw new Error(altered.stdout);
  expect(altered.response.data.contentFingerprint).toMatch(/^[a-f0-9]{64}$/);
  expect(altered.response.data.contentFingerprint).not.toBe(expectedContentFingerprint);
});

function tableWithRichCell(paragraph: unknown): JsonMlElement {
  const table = structuredClone(sample.before) as JsonMlElement;
  const target = mergedCell(table);
  target[2] = plainParagraph("同一单元格内另一段话", "sample-cell-opening");
  target.push(paragraph);
  const firstRow = table[2] as JsonMlElement;
  (firstRow[3] as JsonMlElement)[2] = plainParagraph("原始值", "sample-p-6");
  return table;
}

it("单元格唯一定点替换继承统一样式并保留链接、批注锚点、脚注锚点及其他段落", async () => {
  const before = tableWithRichCell(fixture.paragraphReplace.before);
  const after = tableWithRichCell(fixture.paragraphReplace.after);
  const { update, read } = await setup(before);

  const result = await update([
    "--row", "1", "--column", "1", "--match", "原始值", "--content", "新内容乙", "--revision", "174", "--yes",
  ]);
  expect(result.response, result.stdout).toMatchObject({
    ok: true,
    data: {
      verified: true,
      inlineChange: {
        beforeText: "同一单元格内另一段话\nDTDOC45 锚点实测 原始值 评论片段乙[1]锚点链接 结尾样式 后续文字",
        afterText: "同一单元格内另一段话\nDTDOC45 锚点实测 新内容乙 评论片段乙[1]锚点链接 结尾样式 后续文字",
      },
    },
  });
  expect((await read()).response).toMatchObject({
    ok: true,
    data: { blocks: [{ raw: keep }, { blockId: tableId, raw: after }] },
  });
});

it.each([
  ["右下", "TARGET_NOT_FOUND", "未找到指定原文"],
  ["锚点", "AMBIGUOUS_MATCH", "匹配多处"],
  ["另一段话\nDTDOC45", "INVALID_ARGUMENT", "跨越单元格内多个文档块"],
  ["实测 原始值", "INVALID_ARGUMENT", "不同样式"],
  ["锚点链接", "INVALID_ARGUMENT", "触及链接"],
  ["评论片段乙", "INVALID_ARGUMENT", "批注锚点"],
  ["[1]", "INVALID_ARGUMENT", "脚注锚点"],
])("预检阻断单元格内不安全的匹配 %j", async (match, errorCode, message) => {
  const { server, update } = await setup(tableWithRichCell(fixture.paragraphReplace.before));
  const result = await update(["--row", "1", "--column", "1", "--match", match, "--content", "新值", "--dry-run"]);
  expect(result.response, result.stdout).toMatchObject({
    ok: false,
    errorCode,
    message: expect.stringContaining(message),
  });
  expect(server.wsConnections).toHaveLength(0);
});

it("同一单元格的其他段落有相同原文时阻断替换", async () => {
  const table = structuredClone(sample.before) as JsonMlElement;
  mergedCell(table).push(plainParagraph("再一次原值", "sample-cell-repeat"));
  const { server, update } = await setup(table);

  const result = await update([...replaceMergedCell, "--dry-run"]);
  expect(result.response, result.stdout).toMatchObject({ ok: false, errorCode: "AMBIGUOUS_MATCH" });
  expect(server.wsConnections).toHaveLength(0);
});

it("同一单元格的原生代码块含相同文字时拒绝替换", async () => {
  const table = structuredClone(sample.before) as JsonMlElement;
  mergedCell(table).push(["code", { uuid: "sample-cell-code", syntax: "text", code: "输出原值" }]);
  const { server, update } = await setup(table);

  const result = await update([...replaceMergedCell, "--dry-run"]);
  expect(result.response, result.stdout).toMatchObject({ ok: false, errorCode: "AMBIGUOUS_MATCH" });
  expect(server.wsConnections).toHaveLength(0);
});

it("原文只在单元格内的非段落块中出现时阻断替换", async () => {
  const table = structuredClone(sample.before) as JsonMlElement;
  mergedCell(table).push(["h2", { uuid: "sample-cell-heading" }, "小标题"]);
  const { server, update } = await setup(table);

  const result = await update(["--row", "1", "--column", "1", "--match", "小标题", "--content", "新值", "--dry-run"]);
  expect(result.response, result.stdout).toMatchObject({
    ok: false,
    errorCode: "INVALID_ARGUMENT",
    message: expect.stringContaining("不支持段内更新的单元格内容"),
  });
  expect(server.wsConnections).toHaveLength(0);
});

it.each([
  ["table", { commentIds: { value: ["comment-id"] } }, "批注锚点"],
  ["row", { refs: { value: ["footnote-id"] } }, "脚注锚点"],
  ["cell", { href: "https://example.com" }, "改动范围触及链接"],
] as const)("单元格的改动范围受 %s 级锚点保护", async (level, attrs, message) => {
  const table = structuredClone(sample.before) as JsonMlElement;
  const row = table[2] as JsonMlElement;
  const node = { table, row, cell: mergedCell(table) }[level];
  Object.assign(node[1] as object, attrs);
  const { server, update } = await setup(table);

  const result = await update([...replaceMergedCell, "--dry-run"]);
  expect(result.response, result.stdout).toMatchObject({
    ok: false,
    errorCode: "INVALID_ARGUMENT",
    message: expect.stringContaining(message),
  });
  expect(server.wsConnections).toHaveLength(0);
});

it.each([
  ["仅对表格单元格执行替换", ["--row", "1", "--column", "1", "--content", "新值"], "需要非空 --match"],
  ["拒绝用空原文替换", ["--row", "1", "--column", "1", "--match=", "--content", "新值"], "需要非空 --match"],
])("%s", async (_label, args, message) => {
  const { server, update } = await setup();
  const result = await update([...args, "--dry-run"]);
  expect(result.response, result.stdout).toMatchObject({
    ok: false,
    errorCode: "INVALID_ARGUMENT",
    message: expect.stringContaining(message),
  });
  expect(server.wsConnections).toHaveLength(0);
});

it("分栏布局不能按表格单元格编辑", async () => {
  const table = structuredClone(sample.before) as JsonMlElement;
  Object.assign(table[1] as object, { sr: true });
  const { server, update } = await setup(table);
  const result = await update([...replaceMergedCell, "--dry-run"]);
  expect(result.response, result.stdout).toMatchObject({
    ok: false,
    errorCode: "INVALID_ARGUMENT",
    message: expect.stringContaining("分栏布局"),
  });
  expect(server.wsConnections).toHaveLength(0);
});

it("结构坍缩造成合并续占位宽度不一致时阻断编辑", async () => {
  const table = structuredClone(sample.before) as JsonMlElement;
  const secondRow = table[3] as JsonMlElement;
  Object.assign((secondRow[2] as JsonMlElement)[1] as object, { colSpan: 1 });
  const { server, update } = await setup(table);
  const result = await update([...replaceMergedCell, "--dry-run"]);
  expect(result.response, result.stdout).toMatchObject({
    ok: false,
    errorCode: "INVALID_ARGUMENT",
    message: expect.stringContaining("行列结构不支持"),
  });
  expect(server.wsConnections).toHaveLength(0);
});

it("预检后插入一行时拒绝旧坐标提交", async () => {
  const { server, update, read } = await setup();
  expect((await update([...replaceMergedCell, "--dry-run"])).response).toMatchObject({
    ok: true,
    data: { baseRevision: 174, inlineChange: { cellId: "sample-tc-3" } },
  });
  const tableWithNewRow = structuredClone(sample.before) as JsonMlElement;
  tableWithNewRow.splice(2, 0, ["tr", { uuid: "inserted-row" },
    ["tc", { uuid: "inserted-a" }, plainParagraph("另一处原值", "inserted-p-a")],
    ["tc", { uuid: "inserted-b" }, plainParagraph("", "inserted-p-b")],
    ["tc", { uuid: "inserted-c" }, plainParagraph("", "inserted-p-c")],
  ]);
  server.setDocument({ nodeId, baseVersion: 175, packageContent: buildAdocPackage([keep, tableWithNewRow]) });

  const result = await update([...replaceMergedCell, "--revision", "174", "--force", "--yes"]);
  expect(result.response, result.stdout).toMatchObject({
    ok: false,
    errorCode: "REVISION_CONFLICT",
    details: { expectedRevision: 174, currentRevision: 175 },
  });
  expect(server.wsConnections).toHaveLength(0);
  expect((await read()).response).toMatchObject({
    ok: true,
    data: { revision: 175, blocks: [{ raw: keep }, { raw: tableWithNewRow }] },
  });
});

it("收到提交确认但表格快照未压缩时只回读并保留待核验状态", async () => {
  const { server, update, read } = await setup();
  server.setWsBehavior({ kind: "ack_pending_compaction" });

  const result = await update([...replaceMergedCell, "--revision", "174", "--yes"]);
  expect(result.response, result.stdout).toMatchObject({
    ok: true,
    data: {
      applied: true,
      ackVersion: 175,
      verified: false,
      verificationStatus: "pending",
      verification: { snapshotCompacted: false, readBackBaseVersion: 174, readBackAppliedDeltaCount: 1 },
      inlineChange: { expectedRaw: sample.after },
    },
  });
  expect((await read()).response).toMatchObject({
    ok: true,
    data: { revision: 175, baseVersion: 174, appliedDeltaCount: 1, blocks: [{ raw: keep }, { raw: sample.after }] },
  });
  server.setDocument({ nodeId, baseVersion: 175, packageContent: buildAdocPackage([keep, sample.after]) });
  expect((await read()).response).toMatchObject({
    ok: true,
    data: { revision: 175, baseVersion: 175, appliedDeltaCount: 0, blocks: [{ raw: keep }, { raw: sample.after }] },
  });
  expect(server.wsConnections).toHaveLength(1);
});

it("压缩快照的目标文字正确但丢失单元格底色时返回核验失败", async () => {
  const { server, update, read } = await setup();
  server.setWsBehavior({
    kind: "ack_mutate_persisted_document",
    mutateDocument({ body }) {
      delete (mergedCell(body[3] as JsonMlElement)[1] as Record<string, unknown>).bgcolor;
    },
  });
  const result = await update([...replaceMergedCell, "--revision", "174", "--yes"]);
  expect(result.response, result.stdout).toMatchObject({
    ok: false,
    errorCode: "WRITE_VERIFICATION_FAILED",
    details: { ackVersion: 175, snapshotCompacted: true, readBackBaseVersion: 175 },
  });
  const tableWithoutColor = structuredClone(sample.after) as JsonMlElement;
  delete (mergedCell(tableWithoutColor)[1] as Record<string, unknown>).bgcolor;
  expect((await read()).response).toMatchObject({
    ok: true,
    data: { appliedDeltaCount: 0, blocks: [{ raw: keep }, { raw: tableWithoutColor }] },
  });
});

it("同一复杂表格仍受块级替换、删除与覆写的保留块门禁保护", async () => {
  const { server, run } = await setup();
  const args = ["update", nodeId, "--mode"];
  for (const mode of ["replace", "delete", "overwrite"]) {
    const result = await run([
      ...args, mode, "--yes",
      ...(mode === "overwrite" ? [] : ["--block-id", tableId]),
      ...(mode === "delete" ? [] : ["--content", "其他正文"]),
    ]);
    expect(result.response, result.stdout).toMatchObject({
      ok: false,
      errorCode: mode === "overwrite" ? "UNSUPPORTED_OVERWRITE_RISK" : "OPAQUE_BLOCK_PROTECTED",
    });
  }
  expect(server.wsConnections).toHaveLength(0);
});

it("命令帮助说明可见行列、合并规则与回读入口", async () => {
  const result = await runCli(["doc", "update", "--help"]);
  expect(result.response, result.stdout).toMatchObject({
    ok: true,
    data: {
      description: expect.stringContaining("doc read --format json"),
      flags: expect.arrayContaining([
        { flag: "--row <n>", description: expect.stringContaining("可见行，从 1 开始") },
        { flag: "--column <n>", description: expect.stringContaining("合并单元格用左上角") },
      ]),
    },
  });
});

it("块级更新和段落目标均拒绝表格坐标", async () => {
  const { run, server } = await setup();
  const coords = ["--row", "1", "--column", "1", "--match", "原值", "--content", "新值", "--dry-run"];
  for (const [mode, blockId] of [["replace", tableId], ["inline", "untouched"]] as const) {
    const result = await run(["update", nodeId, "--mode", mode, "--block-id", blockId, ...coords]);
    expect(result.response, result.stdout).toMatchObject({ ok: false, errorCode: "INVALID_ARGUMENT" });
  }
  expect(server.wsConnections).toHaveLength(0);
});
