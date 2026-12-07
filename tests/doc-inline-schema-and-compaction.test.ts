import { afterEach, describe, expect, it } from "vitest";
import { markdownToAdoc } from "../src/adapters/adoc/markdown-to-jsonml.js";
import type { JsonMlElement } from "../src/adapters/types.js";
import { CliError } from "../src/cli/errors.js";
import { runCli } from "../src/cli/run-cli.js";
import { resolveRuntimeConfig } from "../src/config/runtime.js";
import { readDocumentNode } from "../src/doc/http-reader.js";
import { executeDocumentUpdate } from "../src/doc/update-pipeline.js";
import { SecretRedactor } from "../src/security/redaction.js";
import { DingTalkHttpClient } from "../src/transport/http-client.js";
import { validateAdocBlocksSchema } from "./helpers/adoc-jsonml-validator.js";
import {
  startFakeAlidocsServer,
  type FakeAlidocsServer,
} from "./helpers/fake-alidocs-server.js";

function createSeedPackage(): Record<string, unknown> {
  return {
    version: 1,
    type: "application/x-alidocs-package",
    main: "00000000-0000-0000-0000-000000000001",
    parts: {
      "00000000-0000-0000-0000-000000000001": {
        type: "application/x-alidocs-word",
        data: {
          body: [
            "root",
            { sectPr: {} },
            [
              "p",
              { uuid: "seed-p-1" },
              [
                "span",
                { "data-type": "text" },
                ["span", { "data-type": "leaf" }, "初始段落"],
              ],
            ],
          ],
        },
      },
    },
  };
}

function createClient(server: FakeAlidocsServer): DingTalkHttpClient {
  const redactor = new SecretRedactor();
  const config = resolveRuntimeConfig({
    DTDOC_ALIDOCS_BASE_URL: server.baseUrl,
    DTDOC_COLLAB_BASE_URL: server.baseUrl,
    DTDOC_COLLAB_WS_URL: server.wsBaseUrl,
  });
  return new DingTalkHttpClient({
    config,
    session: {
      source: "env",
      cookieHeader: "doc_atoken=fake_token_abc; XSRF-TOKEN=fake_xsrf_123",
      xsrfToken: "fake_xsrf_123",
      cookieCount: 2,
    },
    redactor,
  });
}

function findElementsByTag(node: unknown, targetTag: string): JsonMlElement[] {
  const found: JsonMlElement[] = [];
  const walk = (curr: unknown): void => {
    if (!Array.isArray(curr) || typeof curr[0] !== "string") {
      return;
    }
    if (curr[0] === targetTag) {
      found.push(curr as JsonMlElement);
    }
    const children =
      curr[1] && typeof curr[1] === "object" && !Array.isArray(curr[1])
        ? curr.slice(2)
        : curr.slice(1);
    for (const child of children) {
      walk(child);
    }
  };
  walk(node);
  return found;
}

describe("DingTalk inlineCode / link / br JSONML schema & compaction verification regressions", () => {
  const servers: FakeAlidocsServer[] = [];

  afterEach(async () => {
    while (servers.length > 0) {
      const server = servers.pop();
      if (server) {
        await server.close();
      }
    }
  });

  it("serializes inlineCode, link (a), and br using DingTalk canonical nested span[data-type=text] > span[data-type=leaf] schema", () => {
    let seq = 0;
    const { blocks } = markdownToAdoc(
      "前缀 `0x32` 与 [设计文档](https://example.com/spec)\n换行后 `ModeA`",
      { generateUuid: () => `uuid-${++seq}` },
    );
    expect(blocks).toHaveLength(1);
    const para = blocks[0]!;

    const inlineCodes = findElementsByTag(para, "inlineCode");
    expect(inlineCodes).toHaveLength(2);
    for (const ic of inlineCodes) {
      const attrs = ic[1] as Record<string, unknown>;
      expect(typeof attrs.uuid).toBe("string");
      expect((attrs.uuid as string).length).toBeGreaterThan(0);
      // 绝不允许出现原始字符串子节点，必须包裹在 span[data-type=text] -> span[data-type=leaf] 中
      expect(ic.slice(2).every((child) => Array.isArray(child))).toBe(true);
      expect(ic[2]).toEqual([
        "span",
        { "data-type": "text" },
        ["span", { "data-type": "leaf" }, expect.any(String)],
      ]);
    }

    const links = findElementsByTag(para, "a");
    expect(links).toHaveLength(1);
    const link = links[0]!;
    const linkAttrs = link[1] as Record<string, unknown>;
    expect(linkAttrs.href).toBe("https://example.com/spec");
    expect(typeof linkAttrs.uuid).toBe("string");
    expect(link.slice(2).every((child) => Array.isArray(child))).toBe(true);
    expect(link[2]).toEqual([
      "span",
      { "data-type": "text" },
      ["span", { "data-type": "leaf" }, "设计文档"],
    ]);

    const brs = findElementsByTag(para, "br");
    expect(brs).toHaveLength(1);
    expect(brs[0]).toEqual([
      "br",
      { type: "textWrapping" },
      ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, ""]],
    ]);
    expect(validateAdocBlocksSchema(blocks)).toEqual([]);
  });

  it("satisfies deterministic DingTalk adoc JSONML invariants across all supported block and inline syntaxes", () => {
    const corpus = [
      "# 主标题 `v2.0` [文档](https://example.com/doc)",
      "",
      "`leadingCode` 中间 **粗体** *斜体* ~~删除~~ `midCode`[相邻链接](https://example.com/a)$E=mc^2$`trailingCode`",
      "",
      "$$",
      "a^2 + b^2 = c^2",
      "$$",
      "",
      "> [!WARNING]",
      "> 第一段含 `inlineCode` 与 [说明](https://example.com/warn)",
      ">",
      "> - 列表项 `item_1`",
      "",
      "| 列一 | 列二 | 列三 |",
      "| --- | --- | --- |",
      "| `a`<br>`b` | [链接一](https://example.com/1) | **加粗** $x+y$ |",
      "",
      "```mermaid",
      "flowchart LR",
      "    A --> B",
      "```",
      "",
      "```ts",
      "export const ok = true;",
      "```",
    ].join("\n");

    const { blocks } = markdownToAdoc(corpus);
    expect(blocks.length).toBeGreaterThanOrEqual(7);
    expect(validateAdocBlocksSchema(blocks)).toEqual([]);
  });

  it("persists tables, callouts, paragraphs with inlineCode and Markdown links through DingTalk server compaction without data loss", async () => {
    const server = await startFakeAlidocsServer();
    servers.push(server);
    const nodeId = "nodeRichInlineSchema01";
    server.setDocument({
      nodeId,
      title: "富文本内联压缩测试",
      baseVersion: 12,
      packageContent: createSeedPackage(),
    });

    const markdown = [
      "# 协议兼容性评估",
      "",
      "> [!IMPORTANT]",
      "> 需重点处理 `v2.1` 解析缺口与 **指标 A / 指标 B** 口径差异。",
      "",
      "| 模块 | 版本 | 代码位置 |",
      "| --- | --- | --- |",
      "| **核心解析器** | `v2.1`<br>`ModeA` | [parser.ts#L54](https://example.com/repo/src/parser.ts#L54) |",
      "",
      "```mermaid",
      "flowchart LR",
      "    A --> B",
      "```",
    ].join("\n");

    const httpClient = createClient(server);
    const res = await executeDocumentUpdate({
      nodeId,
      mode: "overwrite",
      markdownContent: markdown,
      expectedRevision: 12,
      dryRun: false,
      yes: true,
      force: true,
      httpClient,
    });

    expect(res.data.verified).toBe(true);
    expect(res.data.newRevision).toBe(13);

    const readBack = await readDocumentNode({ nodeId, httpClient });
    expect(readBack.baseVersion).toBe(13);
    expect(readBack.appliedDeltaCount).toBe(0);
    expect(readBack.document.blocks.map((b) => b.type)).toEqual([
      "heading",
      "callout",
      "table",
      "text_diagram",
    ]);
    const fullMarkdown = readBack.document.blocks
      .map((b) => b.markdown)
      .join("\n\n");
    expect(fullMarkdown).toContain("`v2.1`");
    expect(fullMarkdown).toContain(
      "[parser.ts#L54](https://example.com/repo/src/parser.ts#L54)",
    );
  });

  it("detects blocks dropped during delayed server compaction instead of falsely reporting verified: true", async () => {
    const server = await startFakeAlidocsServer();
    servers.push(server);
    const nodeId = "nodeDelayedCompaction01";
    server.setDocument({
      nodeId,
      title: "延迟压缩校验",
      baseVersion: 12,
      packageContent: createSeedPackage(),
    });
    // 模拟真实钉钉故障：首次回读返回未压缩 delta（含全部块），随后快照压缩丢弃第 1 个块
    server.setWsBehavior({
      kind: "delayed_compaction_drop",
      dropBlockIndices: [1],
    });

    const httpClient = createClient(server);
    let caught: unknown;
    try {
      await executeDocumentUpdate({
        nodeId,
        mode: "overwrite",
        markdownContent: "# 标题\n\n正文章节",
        expectedRevision: 12,
        dryRun: false,
        yes: true,
        force: true,
        httpClient,
        readBackSettleMs: 10,
      });
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(CliError);
    expect((caught as CliError).errorCode).toBe("WRITE_VERIFICATION_FAILED");
  });

  it("treats htmlContentType=alidoc as valid adoc hint so transient /api/document/data failure throws PROTOCOL_ERROR instead of UNSUPPORTED_CONTENT_TYPE", async () => {
    const server = await startFakeAlidocsServer();
    servers.push(server);
    const nodeId = "nodeAlidocHint01";
    server.setDocument({
      nodeId,
      title: "alidoc 节点",
      htmlContentType: "alidoc",
      packageContent: createSeedPackage(),
      documentDataBehavior: {
        kind: "error",
        status: 500,
        body: "temporary upstream error",
      },
    });

    const httpClient = createClient(server);
    let caught: unknown;
    try {
      await readDocumentNode({ nodeId, httpClient });
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(CliError);
    expect((caught as CliError).errorCode).toBe("PROTOCOL_ERROR");
  });

  it("supports doc read --format json --omit-raw to drop verbose raw JSONML payloads while preserving block metadata", async () => {
    const server = await startFakeAlidocsServer();
    servers.push(server);
    const nodeId = "nodeOmitRaw01";
    server.setDocument({
      nodeId,
      title: "精简 JSON 输出测试",
      packageContent: createSeedPackage(),
    });

    const env = {
      DTDOC_ALIDOCS_BASE_URL: server.baseUrl,
      DTDOC_COLLAB_BASE_URL: server.baseUrl,
      DTDOC_COLLAB_WS_URL: server.wsBaseUrl,
      DINGTALK_COOKIE: "doc_atoken=fake_token_abc; XSRF-TOKEN=fake_xsrf_123",
    };

    const compactRes = await runCli(
      ["doc", "read", nodeId, "--format", "json", "--omit-raw"],
      { env },
    );
    expect(compactRes.exitCode).toBe(0);
    const compactPayload = JSON.parse(compactRes.stdout);
    expect(compactPayload.data.omitRaw).toBe(true);
    expect(compactPayload.data.blocks).toHaveLength(1);
    expect(compactPayload.data.blocks[0]).toMatchObject({
      blockId: "seed-p-1",
      type: "paragraph",
      text: "初始段落",
    });
    expect(compactPayload.data.blocks[0]).not.toHaveProperty("raw");

    const fullRes = await runCli(["doc", "read", nodeId, "--format", "json"], {
      env,
    });
    expect(fullRes.exitCode).toBe(0);
    const fullPayload = JSON.parse(fullRes.stdout);
    expect(fullPayload.data.blocks[0]).toHaveProperty("raw");
  });
});
