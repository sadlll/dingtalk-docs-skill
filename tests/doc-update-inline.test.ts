import { afterEach, expect, it } from "vitest";
import type { JsonMlElement } from "../src/adapters/types.js";
import { runCli, type CliDependencies } from "../src/cli/run-cli.js";
import fixture from "./fixtures/adoc-inline-compaction.json";
import { buildAdocPackage } from "./helpers/fake-alidocs-http.js";
import type { FakeAlidocsServer } from "./helpers/fake-alidocs-server.js";
import { createTestServerHarness } from "./helpers/test-env.js";

const harness = createTestServerHarness({
  tempDirPrefix: "dtdoc-inline-test-",
  cookieHeader: "doc_atoken=INLINE_COOKIE_SECRET; XSRF-TOKEN=INLINE_XSRF_SECRET",
});
afterEach(() => harness.cleanup());

const nodeId = "nodeInlineText01";
const keep: JsonMlElement = ["p", { uuid: "untouched" }, ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, "其他段落"]]];

async function setup(
  paragraph = fixture.paragraphAppend.before as JsonMlElement,
  packageOptions?: Parameters<typeof buildAdocPackage>[1],
) {
  const server = await harness.startServer();
  server.setDocument({ nodeId, title: "测试文字文档", baseVersion: 178, packageContent: buildAdocPackage([keep, paragraph], packageOptions) });
  const env = harness.createTestEnv(server);
  return {
    server,
    update: (args: string[], fetchImpl?: CliDependencies["fetchImpl"]) =>
      runCli(["doc", "update", nodeId, "--mode", "inline", "--block-id", "sample-p-1", ...args], { env, fetchImpl }),
    read: () => runCli(["doc", "read", nodeId, "--format", "json"], { env }),
  };
}

function submittedDeltas(server: FakeAlidocsServer) {
  return server.wsConnections.flatMap(({ frames }) =>
    frames.filter(({ direction, frame }) => direction === "inbound" && frame.path === "/s/delta")
      .map(({ frame }) => frame.payload as { operations: string }),
  );
}

it("只在指定段落末尾追加默认样式纯文本并从压缩快照核验", async () => {
  const { server, update, read } = await setup();
  const args = ["--content", " 后续文字"];

  const preview = await update([...args, "--dry-run"]);
  expect(preview.response, preview.stdout).toMatchObject({
    ok: true,
    data: {
      applied: false,
      baseRevision: 178,
      inlineChange: {
        blockId: "sample-p-1",
        beforeText: "DTDOC45 锚点实测 原始值 评论片段乙[1]锚点链接 结尾样式",
        afterText: "DTDOC45 锚点实测 原始值 评论片段乙[1]锚点链接 结尾样式 后续文字",
      },
    },
  });
  expect(server.wsConnections).toHaveLength(0);

  const written = await update([...args, "--revision", "178", "--yes"]);
  expect(written.response, written.stdout).toMatchObject({
    ok: true,
    data: {
      applied: true,
      verified: true,
      verificationStatus: "verified",
      verification: { snapshotCompacted: true, readBackBaseVersion: 179, readBackAppliedDeltaCount: 0 },
    },
  });
  const [delta] = submittedDeltas(server);
  const operations = JSON.parse(delta!.operations) as { value: unknown }[];
  expect(operations.map(({ value }) => value)).toEqual(
    fixture.paragraphAppend.operationValues.map((value) => ({ ...value, p: [1, 2] })),
  );
  expect((await read()).response).toMatchObject({
    ok: true,
    data: { blocks: [{ raw: keep }, { blockId: "sample-p-1", raw: fixture.paragraphAppend.after }] },
  });
});

it("替换唯一的加粗原文并保留段落 UUID、链接、批注、脚注与其余样式", async () => {
  const { server, update, read } = await setup(fixture.paragraphReplace.before as JsonMlElement);

  const written = await update(["--match", "原始值", "--content", "新内容乙", "--revision", "178", "--yes"]);
  expect(written.response, written.stdout).toMatchObject({
    ok: true,
    data: {
      verified: true,
      operationCount: 2,
      inlineChange: {
        blockId: "sample-p-1",
        beforeText: "DTDOC45 锚点实测 原始值 评论片段乙[1]锚点链接 结尾样式 后续文字",
        afterText: "DTDOC45 锚点实测 新内容乙 评论片段乙[1]锚点链接 结尾样式 后续文字",
      },
    },
  });
  const deltas = submittedDeltas(server);
  expect(deltas).toHaveLength(1);
  const operations = JSON.parse(deltas[0]!.operations) as { value: unknown }[];
  expect(operations.map(({ value }) => value)).toEqual(
    fixture.paragraphReplace.operationValues.map((value) => ({ ...value, p: [1, 0] })),
  );
  expect((await read()).response).toMatchObject({
    ok: true,
    data: { blocks: [{ raw: keep }, { blockId: "sample-p-1", raw: fixture.paragraphReplace.after }] },
  });
});

it.each([
  ["缺少值", "TARGET_NOT_FOUND", "未找到指定原文"],
  ["锚点", "AMBIGUOUS_MATCH", "匹配多处"],
  ["实测 原始值", "INVALID_ARGUMENT", "不同样式"],
  ["锚点链接", "INVALID_ARGUMENT", "触及链接"],
  ["评论片段乙", "INVALID_ARGUMENT", "批注锚点"],
  ["[1]", "INVALID_ARGUMENT", "脚注锚点"],
])("预检拒绝不安全的匹配 %s", async (match, errorCode, message) => {
  const { server, update } = await setup();
  const result = await update(["--match", match, "--content", "新值", "--dry-run"]);
  expect(result.response, result.stdout).toMatchObject({
    ok: false,
    errorCode,
    message: expect.stringContaining(message),
  });
  expect(server.wsConnections).toHaveLength(0);
});

it("提交必须使用预检的修订版本，即使传入 --force 也会阻断过期计划", async () => {
  const { server, update, read } = await setup();
  const args = ["--content", " 新句子"];
  const preview = await update([...args, "--dry-run"]);
  expect(preview.response).toMatchObject({ ok: true, data: { baseRevision: 178 } });

  const missing = await update([...args, "--yes"]);
  expect(missing.response, missing.stdout).toMatchObject({
    ok: false,
    errorCode: "INVALID_ARGUMENT",
    message: expect.stringContaining("--revision"),
  });

  server.setDocument({ nodeId, title: "测试文字文档", baseVersion: 179, packageContent: buildAdocPackage([keep, fixture.paragraphAppend.before as JsonMlElement]) });
  const outdated = await update([...args, "--revision", "178", "--yes", "--force"]);
  expect(outdated.response, outdated.stdout).toMatchObject({
    ok: false,
    errorCode: "REVISION_CONFLICT",
    details: { expectedRevision: 178, currentRevision: 179 },
  });
  expect(server.wsConnections).toHaveLength(0);
  expect((await read()).response).toMatchObject({
    ok: true,
    data: { revision: 179, blocks: [{ raw: keep }, { raw: fixture.paragraphAppend.before }] },
  });
});

it("确认接收后仅回读，未压缩的追加结果保持待核验", async () => {
  const { server, update, read } = await setup();
  server.setWsBehavior({ kind: "ack_pending_compaction" });

  const preview = await update(["--content", " 后续文字", "--dry-run"]);
  const written = await update(["--content", " 后续文字", "--revision", "178", "--yes"]);
  expect(written.response, written.stdout).toMatchObject({
    ok: true,
    data: {
      applied: true,
      ackVersion: 179,
      verified: false,
      verificationStatus: "pending",
      verification: { snapshotCompacted: false, readBackBaseVersion: 178, readBackAppliedDeltaCount: 1 },
      inlineChange: {
        expectedRaw: fixture.paragraphAppend.after,
        expectedContentFingerprint: expect.stringMatching(/^[a-f0-9]{64}$/),
      },
    },
  });

  if (!written.response.ok) throw new Error(written.stdout);
  const { expectedContentFingerprint } = written.response.data.inlineChange as {
    expectedContentFingerprint: string;
  };
  expect(preview.response).toMatchObject({ ok: true, data: { inlineChange: { expectedContentFingerprint } } });

  for (let i = 0; i < 2; i += 1) {
    expect((await read()).response).toMatchObject({
      ok: true,
      data: { revision: 179, baseVersion: 178, appliedDeltaCount: 1, blocks: [{ raw: keep }, { raw: fixture.paragraphAppend.after }] },
    });
  }
  // Object property order can differ after compaction.
  const reordered = JSON.parse(JSON.stringify(fixture.paragraphAppend.after, (_key, value) =>
    value && typeof value === "object" && !Array.isArray(value)
      ? Object.fromEntries(Object.entries(value).reverse())
      : value,
  )) as JsonMlElement;
  server.setDocument({
    nodeId,
    baseVersion: 179,
    packageContent: buildAdocPackage([keep, reordered]),
  });
  expect((await read()).response).toMatchObject({
    ok: true,
    data: {
      revision: 179,
      baseVersion: 179,
      appliedDeltaCount: 0,
      contentFingerprint: expectedContentFingerprint,
      blocks: [{ raw: keep }, { raw: fixture.paragraphAppend.after }],
    },
  });
  server.setDocument({ nodeId, baseVersion: 180, packageContent: buildAdocPackage([reordered]) });
  const altered = await read();
  expect(altered.response).toMatchObject({
    ok: true,
    data: { appliedDeltaCount: 0, blocks: [{ raw: fixture.paragraphAppend.after }] },
  });
  if (!altered.response.ok) throw new Error(altered.stdout);
  expect(altered.response.data.contentFingerprint).toMatch(/^[a-f0-9]{64}$/);
  expect(altered.response.data.contentFingerprint).not.toBe(expectedContentFingerprint);
  expect(submittedDeltas(server)).toHaveLength(1);
});

it.each([
  [1, "verified"],
  [3, "pending"],
] as const)("已确认提交的 HTTP 回读中断 %s 次，状态为 %s", async (interruptions, status) => {
  const { server, update, read } = await setup();
  let documentDataRequests = 0;
  const fetchImpl: typeof fetch = (input, init) => {
    if (String(input).endsWith("/api/document/data")) {
      documentDataRequests += 1;
      if (documentDataRequests > 1 && documentDataRequests <= interruptions + 1) {
        return Promise.resolve(new Response(new ReadableStream({
          start(controller) {
            controller.error(new TypeError("测试响应流中断"));
          },
        })));
      }
    }
    return fetch(input, init);
  };

  const written = await update(["--content", " 后续文字", "--revision", "178", "--yes"], fetchImpl);
  expect(written.response, written.stdout).toMatchObject({
    ok: true,
    data: {
      applied: true,
      ackVersion: 179,
      verified: status === "verified",
      verificationStatus: status,
      verification: {
        snapshotCompacted: status === "verified",
        ...(status === "pending" ? { readBackError: expect.stringContaining("测试响应流中断") } : {}),
      },
    },
  });
  expect(documentDataRequests).toBe(status === "pending" ? 4 : 3);
  expect((await read()).response).toMatchObject({
    ok: true,
    data: { baseVersion: 179, appliedDeltaCount: 0, blocks: [{ raw: keep }, { raw: fixture.paragraphAppend.after }] },
  });
  expect(submittedDeltas(server)).toHaveLength(1);
});

it("确认接收但回读的压缩快照版本尚未覆盖 ack 时保持待核验", async () => {
  const { server, update } = await setup();
  server.setWsBehavior({ kind: "ack_without_persist" });
  const written = await update(["--content", " 后续文字", "--revision", "178", "--yes"]);
  expect(written.response, written.stdout).toMatchObject({
    ok: true,
    data: {
      applied: true,
      ackVersion: 179,
      verified: false,
      verificationStatus: "pending",
      verification: { snapshotCompacted: false, readBackBaseVersion: 178, readBackAppliedDeltaCount: 0 },
    },
  });
});

it("压缩快照确认版本但丢失改动时返回核验失败", async () => {
  const { server, update } = await setup();
  server.setWsBehavior({ kind: "ack_without_persist", bumpRevisionOnly: true });
  const written = await update(["--content", " 后续文字", "--revision", "178", "--yes"]);
  expect(written.response, written.stdout).toMatchObject({
    ok: false,
    errorCode: "WRITE_VERIFICATION_FAILED",
    details: { ackVersion: 179, snapshotCompacted: true, readBackBaseVersion: 179 },
  });
});

it("提交后连接断开且无 ack 时先回读，追加只写入一次", async () => {
  const { server, update, read } = await setup();
  server.setWsBehavior({ kind: "persist_then_disconnect" });

  const written = await update(["--content", " 后续文字", "--revision", "178", "--yes"]);
  expect(written.response, written.stdout).toMatchObject({
    ok: false,
    errorCode: "PROTOCOL_ERROR",
    message: expect.stringContaining("先用 doc read 回读"),
    details: {
      submissionStatus: "unknown",
      baseRevision: 178,
      inlineChange: { expectedRaw: fixture.paragraphAppend.after },
    },
  });
  if (written.response.ok || !written.response.details) throw new Error(written.stdout);
  const { expectedContentFingerprint } = written.response.details.inlineChange as {
    expectedContentFingerprint: string;
  };
  expect(expectedContentFingerprint).toMatch(/^[a-f0-9]{64}$/);
  expect((await read()).response).toMatchObject({
    ok: true,
    data: { revision: 179, baseVersion: 179, appliedDeltaCount: 0, contentFingerprint: expectedContentFingerprint, blocks: [{ raw: keep }, { raw: fixture.paragraphAppend.after }] },
  });
  expect(submittedDeltas(server)).toHaveLength(1);
});

it("替换统一组合样式的局部文字，保留叶子其余文本", async () => {
  const style = { "data-type": "leaf", bold: true, strike: true, underline: { value: "single" } };
  const { update, read } = await setup([
    "p", { uuid: "sample-p-1" },
    ["span", { "data-type": "text" }, ["span", style, "前😀原值后"]],
  ]);

  const written = await update(["--match", "原值", "--content", "**新值**", "--revision", "178", "--yes"]);
  expect(written.response, written.stdout).toMatchObject({ ok: true, data: { verified: true } });
  expect((await read()).response).toMatchObject({
    ok: true,
    data: { blocks: [{ raw: keep }, { raw: [
      "p", { uuid: "sample-p-1" },
      ["span", { "data-type": "text" }, ["span", style, "前😀**新值**后"]],
    ] }] },
  });
});

it("段落内公式参与原文唯一性判定，普通文字仍按所属文本 span 的偏移替换", async () => {
  const id = "sample-inline-formula-part";
  const type = "application/x-alidocs-plugin-formula";
  const formula = ["tag", {
    uuid: "sample-inline-formula", tagType: "hetu", metadata: { id, type },
  }];
  const paragraph = (text: string): JsonMlElement => [
    "p", { uuid: "sample-p-1" }, formula,
    ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, text]],
  ];
  const { server, update, read } = await setup(paragraph("x^2：旧值"), {
    extraParts: { [id]: { id, type, version: 1, data: { formula: "x^2" } } },
  });

  const duplicate = await update(["--match", "x^2", "--content", "y", "--dry-run"]);
  expect(duplicate.response, duplicate.stdout).toMatchObject({ ok: false, errorCode: "AMBIGUOUS_MATCH" });
  expect(server.wsConnections).toHaveLength(0);

  const result = await update(["--match", "旧值", "--content", "新值", "--revision", "178", "--yes"]);
  expect(result.response, result.stdout).toMatchObject({
    ok: true,
    data: {
      verified: true,
      inlineChange: { beforeText: "x^2x^2：旧值", afterText: "x^2x^2：新值" },
    },
  });
  expect((await read()).response).toMatchObject({
    ok: true,
    data: { blocks: [{ raw: keep }, { raw: paragraph("x^2：新值") }] },
  });
});

it("压缩快照丢失非目标段落时返回核验失败", async () => {
  const { server, update } = await setup();
  server.setWsBehavior({
    kind: "ack_mutate_persisted_document",
    mutateDocument({ body }) {
      body.splice(2, 1);
    },
  });

  const written = await update(["--content", " 后续文字", "--revision", "178", "--yes"]);
  expect(written.response, written.stdout).toMatchObject({
    ok: false,
    errorCode: "WRITE_VERIFICATION_FAILED",
    details: { ackVersion: 179, snapshotCompacted: true },
  });
});
