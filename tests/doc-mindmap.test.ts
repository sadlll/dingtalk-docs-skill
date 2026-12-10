import { afterEach, expect, it } from "vitest";
import { runCli } from "../src/cli/run-cli.js";
import { validateAdocBlocksSchema } from "./helpers/adoc-jsonml-validator.js";
import { buildAdocPackage } from "./helpers/fake-alidocs-http.js";
import { createTestServerHarness } from "./helpers/test-env.js";

const harness = createTestServerHarness({
  tempDirPrefix: "dtdoc-mindmap-test-",
  cookieHeader: "doc_atoken=MINDMAP_COOKIE_SECRET; XSRF-TOKEN=MINDMAP_XSRF_SECRET",
});
afterEach(() => harness.cleanup());

const nodeId = "nodeMindmapTest01";
const pluginType = "application/x-alidocs-plugin-mind";
const mindmap = {
  schemaVersion: "1.0",
  root: {
    text: "发布计划",
    children: [
      { text: "准备", children: [{ text: "核对清单" }] },
      { text: "发布" },
    ],
  },
};
const fence = (body: string) => `\`\`\`dingtalk-mindmap\n${body}\n\`\`\``;
const markdown = fence(JSON.stringify(mindmap));

async function setup(packageContent = buildAdocPackage([
  ["p", { uuid: "anchor" }, ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, "发布说明"]]],
  ["toc", { uuid: "preserved-toc" }],
])) {
  const server = await harness.startServer();
  server.setDocument({
    nodeId,
    title: "测试文字文档",
    baseVersion: 5,
    packageContent,
  });
  const env = harness.createTestEnv(server);
  return {
    server,
    update: (args: string[]) => runCli(["doc", "update", nodeId, ...args], { env }),
    read: (args: string[]) => runCli(["doc", "read", nodeId, ...args], { env }),
  };
}

it("在指定位置预览和原子插入脑图，并从压缩后的快照读取有序树", async () => {
  const { server, update, read } = await setup();
  const args = ["--mode", "insert", "--block-id", "anchor", "--position", "after", "--revision", "5", "--content", markdown];

  const preview = await update([...args, "--dry-run"]);
  expect(preview.exitCode, preview.stdout).toBe(0);
  expect(server.wsConnections).toHaveLength(0);
  expect(preview.response).toMatchObject({
    transport: "http",
    data: {
      insertStartIndex: 1,
      operationCount: 2,
      addedBlocks: [{ index: 1, type: "card", opaque: true, opaqueSubtype: "mindmap", opaqueSummary: "发布计划 · 准备 · 核对清单 · 发布" }],
    },
  });

  const written = await update([...args, "--yes"]);
  expect(written.exitCode, written.stdout).toBe(0);
  expect(written.response).toMatchObject({
    data: {
      operationCount: 2,
      verified: true,
      verification: { readBackRevision: 6, readBackBaseVersion: 6, readBackAppliedDeltaCount: 0 },
    },
  });

  const result = await read(["--format", "json", "--omit-raw"]);
  expect(result.response).toMatchObject({
    data: {
      blocks: [
        { blockId: "anchor", text: "发布说明" },
        { index: 1, type: "card", opaque: true, opaqueSubtype: "mindmap", mindmap },
        { blockId: "preserved-toc", opaque: true },
      ],
    },
  });
  expect(result.stdout).not.toContain('"raw":');
});

interface NativeTopic {
  id: string;
  subject: string;
  children: NativeTopic[];
  style?: string;
}

async function writeWithStoredTreeChange(mutate: (topic: NativeTopic) => void, content = markdown) {
  const { server, update } = await setup();
  server.setWsBehavior({
    kind: "ack_mutate_persisted_document",
    mutateDocument({ parts }) {
      const part = Object.values(parts).find(({ type }) => type === pluginType);
      const native = part!.data!.data as { sheets: [{ root: NativeTopic }] };
      mutate(native.sheets[0].root);
    },
  });
  return update(["--mode", "append", "--revision", "5", "--content", content, "--yes"]);
}

it("按主题树核对写后回读，接受钉钉补充样式等非语义数据", async () => {
  const result = await writeWithStoredTreeChange((root) => { root.style = "server-style"; });
  expect(result.exitCode, result.stdout).toBe(0);
  expect(result.response).toMatchObject({ data: { verified: true } });
});

it.each<[string, (root: NativeTopic) => void]>([
  ["改写", (root) => { root.children[0]!.subject = "改写主题"; }],
  ["丢失", (root) => { root.children[0]!.children.pop(); }],
  ["换序", (root) => { root.children.reverse(); }],
  ["移到错误父主题", (root) => { root.children[1]!.children.push(root.children[0]!.children.pop()!); }],
])("压缩回读发现主题%s时返回校验失败", async (_change, mutate) => {
  const result = await writeWithStoredTreeChange(mutate);
  expect(result.response).toMatchObject({
    ok: false,
    errorCode: "WRITE_VERIFICATION_FAILED",
    details: { snapshotCompacted: true, readBackAppliedDeltaCount: 0 },
  });
  expect(result.stdout).toContain("内嵌脑图主题树");
});

it.each<[string, (root: NativeTopic) => void]>([
  ["调换同级顺序", (root) => { root.children[0]!.children.reverse(); }],
  ["在不同父主题间互换", (root) => {
    const first = root.children[0]!.children;
    const second = root.children[1]!.children;
    [first[0], second[0]] = [second[0]!, first[0]!];
  }],
])("拒绝同名主题%s", async (_change, mutate) => {
  const content = fence(JSON.stringify({
    schemaVersion: "1.0",
    root: { text: "根", children: [
      { text: "准备", children: [{ text: "检查" }, { text: "检查" }] },
      { text: "发布", children: [{ text: "检查" }] },
    ] },
  }));
  const result = await writeWithStoredTreeChange(mutate, content);
  expect(result.response).toMatchObject({ errorCode: "WRITE_VERIFICATION_FAILED" });
});

it.each(["卡片关联", "插件类型"])("压缩后脑图丢失%s时返回写后校验失败", async (field) => {
  const { server, update } = await setup();
  server.setWsBehavior({
    kind: "ack_mutate_persisted_document",
    mutateDocument({ body, parts }) {
      const [, { metadata }] = body.at(-1) as [string, { metadata: { id: string } }];
      if (field === "卡片关联") metadata.id = "wrong-part";
      else delete parts[metadata.id]!.type;
    },
  });
  const result = await update(["--mode", "append", "--content", markdown, "--yes"]);
  expect(result.response).toMatchObject({ errorCode: "WRITE_VERIFICATION_FAILED" });
});

it("保留既有卡片及 Mermaid，并要求确认后整块替换脑图", async () => {
  const { server, update, read } = await setup();
  const appended = await update([
    "--mode", "append", "--revision", "5", "--yes", "--content",
    `${markdown}\n\n\`\`\`mermaid\nflowchart LR\n  A --> B\n\`\`\``,
  ]);
  expect(appended.exitCode, appended.stdout).toBe(0);
  const before = JSON.parse((await read(["--format", "json"])).stdout).data.blocks;
  expect(validateAdocBlocksSchema([before[2].raw])).toEqual([]);
  const updatedMindmap = { schemaVersion: "1.0", root: { text: "发布完成" } };
  const args = ["--mode", "replace", "--block-id", before[2].blockId, "--content", fence(JSON.stringify(updatedMindmap))];

  const stale = await update([...args, "--revision", "5", "--yes"]);
  expect(stale.response).toMatchObject({ errorCode: "REVISION_CONFLICT" });
  const protectedResult = await update([...args, "--revision", "6", "--yes"]);
  expect(protectedResult.response).toMatchObject({ errorCode: "OPAQUE_BLOCK_PROTECTED" });
  expect(server.wsConnections).toHaveLength(1);

  const replaced = await update([...args, "--revision", "6", "--force", "--yes"]);
  expect(replaced.exitCode, replaced.stdout).toBe(0);
  const after = JSON.parse((await read(["--format", "json"])).stdout).data.blocks;
  expect(after).toEqual([before[0], before[1], expect.objectContaining({ mindmap: updatedMindmap }), before[3]]);
  expect(after[3]).toMatchObject({ type: "text_diagram", markdown: expect.stringContaining("A --> B") });
});

it.each([
  ["{", "JSON"],
  ['{"schemaVersion":"1.0"}', "root"],
  ['{"schemaVersion":"1.0","root":{"text":"  "}}', "root.text"],
  ['{"schemaVersion":"1.0","root":{"text":"根","children":{}}}', "root.children"],
  ['{"schemaVersion":"1.0","root":{"text":"根","children":[null]}}', "root.children[0]"],
])("拒绝无效脑图字段 %s，不提交更新", async (value, field) => {
  const { server, update } = await setup();
  const result = await update(["--mode", "append", "--yes", "--content", fence(value)]);
  expect(result.response).toMatchObject({ errorCode: "INVALID_ARGUMENT", message: expect.stringContaining(field) });
  expect(server.wsConnections).toHaveLength(0);
});

it("将列表内缩进的脑图围栏保留为代码块", async () => {
  const { update } = await setup();
  const indented = markdown.split("\n").map((line) => `  ${line}`).join("\n");
  const result = await update(["--mode", "append", "--content", `- 示例\n\n${indented}`, "--dry-run"]);
  expect(result.response).toMatchObject({
    ok: true,
    data: { operationCount: 2, addedBlocks: [{ type: "bullet_list_item" }, { type: "code" }] },
  });

  const topLevel = await update(["--mode", "append", "--content", indented, "--dry-run"]);
  expect(topLevel.response).toMatchObject({ ok: true, data: { addedBlocks: [{ opaqueSubtype: "mindmap" }] } });
});

it("整篇覆写在预览阶段拒绝脑图围栏", async () => {
  const { server, update } = await setup();
  const result = await update(["--mode", "overwrite", "--content", markdown, "--dry-run"]);
  expect(result.response).toMatchObject({ errorCode: "INVALID_ARGUMENT", message: expect.stringContaining("overwrite") });
  expect(server.wsConnections).toHaveLength(0);
});

it("只在 JSON 块中返回可解码的树，并保留无法解码的原生卡片", async () => {
  const card = (id: string) => ["card", { uuid: id, cardType: "hetu", metadata: { id, type: pluginType } }];
  const nativePart = (sheets: unknown[]) => ({ type: pluginType, data: { data: { sheets } } });
  const { read } = await setup(buildAdocPackage(
    [card("valid"), card("missing"), card("malformed"), card("multi-sheet")],
    { extraParts: {
      valid: nativePart([{ root: { subject: "https://example.com/mind?token=hidden", children: [
        { subject: "同名" }, { subject: "同名", children: [] },
      ] } }]),
      malformed: nativePart([{ root: { subject: "主题", children: [{}] } }]),
      "multi-sheet": nativePart([{ root: { subject: "甲" } }, { root: { subject: "乙" } }]),
    } },
  ));

  const json = JSON.parse((await read(["--format", "json"])).stdout).data.blocks;
  expect(json[0]).toMatchObject({
    raw: expect.any(Array),
    mindmap: { schemaVersion: "1.0", root: {
      text: "https://example.com/mind?token=<REDACTED>", children: [{ text: "同名" }, { text: "同名" }],
    } },
    opaqueSummary: "example.com/mind · 同名 · 同名",
  });
  for (const block of json.slice(1)) {
    expect(block).toMatchObject({ opaque: true, opaqueSubtype: "mindmap" });
    expect(block).not.toHaveProperty("mindmap");
  }
  for (const args of [[], ["--with-ids"], ["--format", "json", "--summary"]]) {
    const result = await read(args);
    expect(result.exitCode, result.stdout).toBe(0);
    expect(result.stdout).not.toContain('"mindmap":');
    expect(result.stdout).not.toContain("token=hidden");
    expect(result.stdout).toContain("example.com/mind · 同名 · 同名");
  }
});
