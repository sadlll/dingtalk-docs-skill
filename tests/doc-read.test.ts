import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runCli } from "../src/cli/run-cli.js";
import {
  buildAdocPackage,
  startFakeAlidocsHttpServer,
  type FakeAlidocsHttpServer,
} from "./helpers/fake-alidocs-http.js";

const tempDirs: string[] = [];
const activeServers: FakeAlidocsHttpServer[] = [];

function createTempSessionPath(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dtdoc-doc-read-test-"));
  tempDirs.push(dir);
  return path.join(dir, "session.json");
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

describe("dtdoc doc read 纯 HTTP 文字文档读取", () => {
  it("当传入无效文档节点引用或非法参数时返回 INVALID_NODE_REF / INVALID_ARGUMENT，未登录时返回 AUTH_MISSING", async () => {
    const sessionPath = createTempSessionPath();
    const envWithCookie = {
      DTDOC_SESSION_PATH: sessionPath,
      DINGTALK_COOKIE: "doc_atoken=VALID_TOKEN_123456; XSRF-TOKEN=XSRF_123456",
    };

    // 1. 非钉钉文档域名的 URL -> INVALID_NODE_REF
    const badHost = await runCli(
      ["doc", "read", "https://example.com/i/nodes/abc12345"],
      { env: envWithCookie },
    );
    expect(badHost.exitCode).toBe(2);
    expect(JSON.parse(badHost.stdout)).toMatchObject({
      ok: false,
      command: "doc.read",
      errorCode: "INVALID_NODE_REF",
    });

    // 2. 钉钉域名但非 /i/nodes/<nodeId> 路径 -> INVALID_NODE_REF
    const badPath = await runCli(
      ["doc", "read", "https://alidocs.dingtalk.com/i/spaces/space123"],
      { env: envWithCookie },
    );
    expect(badPath.exitCode).toBe(2);
    expect(JSON.parse(badPath.stdout)).toMatchObject({
      ok: false,
      command: "doc.read",
      errorCode: "INVALID_NODE_REF",
    });

    // 3. 含非法字符的原始 nodeId -> INVALID_NODE_REF
    const badId = await runCli(["doc", "read", "../etc/passwd"], {
      env: envWithCookie,
    });
    expect(badId.exitCode).toBe(2);
    expect(JSON.parse(badId.stdout)).toMatchObject({
      ok: false,
      command: "doc.read",
      errorCode: "INVALID_NODE_REF",
    });

    // 4. 非法 --format 参数 -> INVALID_ARGUMENT
    const badFormat = await runCli(
      ["doc", "read", "nodeValid12345", "--format", "html"],
      { env: envWithCookie },
    );
    expect(badFormat.exitCode).toBe(2);
    expect(JSON.parse(badFormat.stdout)).toMatchObject({
      ok: false,
      command: "doc.read",
      errorCode: "INVALID_ARGUMENT",
    });

    // 5. 合法引用但未配置网页会话 -> AUTH_MISSING
    const noAuth = await runCli(["doc", "read", "nodeValid12345"], {
      env: { DTDOC_SESSION_PATH: sessionPath },
    });
    expect(noAuth.exitCode).toBe(3);
    expect(JSON.parse(noAuth.stdout)).toMatchObject({
      ok: false,
      command: "doc.read",
      errorCode: "AUTH_MISSING",
    });
  });

  it("通过纯 HTTP 三段链路读取完整 URL 与纯 nodeId，校验请求头、标题、revision 与 AUTH_EXPIRED", async () => {
    const alidocsServer = await startFakeAlidocsHttpServer();
    const collabServer = await startFakeAlidocsHttpServer();
    activeServers.push(alidocsServer, collabServer);

    const nodeId = "14dA3GK8gQQ5a2L0iL10bK3n89ejz7x6";
    const dentryKey = "dentryKey_wiki_001";
    const docKey = "docKey_wiki_001";
    const accessToken = "ACCESS_TOKEN_READ_SECRET_889900";
    const docConfig = {
      nodeId,
      dentryKey,
      docKey,
      title: "架构设计评审纪要",
      accessToken,
      baseVersion: 3,
      escapedHtmlJson: true,
      packageContent: buildAdocPackage([
        [
          "h1",
          { uuid: "blk-h1" },
          ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, "背景目标"]],
        ],
        [
          "p",
          { uuid: "blk-p1" },
          ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, "第一段正文内容"]],
        ],
      ]),
    };

    alidocsServer.setDocument(docConfig);
    collabServer.setDocument(docConfig);

    const sessionPath = createTempSessionPath();
    const env = {
      DTDOC_SESSION_PATH: sessionPath,
      DTDOC_ALIDOCS_BASE_URL: alidocsServer.baseUrl,
      DTDOC_COLLAB_BASE_URL: collabServer.baseUrl,
      DINGTALK_COOKIE:
        "doc_atoken=DOC_ATOKEN_READ_SECRET_112233; XSRF-TOKEN=XSRF_READ_SECRET_445566",
    };

    // 1. 完整知识库 URL（含 query 与 hash）
    const urlRes = await runCli(
      [
        "doc",
        "read",
        `https://alidocs.dingtalk.com/i/nodes/${nodeId}?utm_scene=team_space#section-1`,
      ],
      { env },
    );
    expect(urlRes.exitCode).toBe(0);
    const parsedUrlRes = JSON.parse(urlRes.stdout);
    expect(parsedUrlRes).toMatchObject({
      ok: true,
      command: "doc.read",
      nodeId,
      transport: "http",
      data: {
        title: "架构设计评审纪要",
        revision: 3,
        contentType: "adoc",
        rawContentType: "application/x-alidocs-word",
        format: "markdown",
        withIds: false,
        dentryKey,
        docKey,
        markdown: "# 背景目标\n\n第一段正文内容",
      },
    });

    // 验证三段 HTTP 链路与关键 Header
    expect(alidocsServer.requests).toHaveLength(2);
    expect(alidocsServer.requests[0]?.method).toBe("GET");
    expect(alidocsServer.requests[0]?.url).toBe(`/i/nodes/${nodeId}`);

    expect(alidocsServer.requests[1]?.method).toBe("POST");
    expect(alidocsServer.requests[1]?.url).toBe("/api/document/data");
    expect(alidocsServer.requests[1]?.headers["a-dentry-key"]).toBe(dentryKey);
    expect(JSON.parse(alidocsServer.requests[1]?.body ?? "{}")).toEqual({
      fetchBody: true,
    });

    expect(collabServer.requests).toHaveLength(1);
    expect(collabServer.requests[0]?.method).toBe("GET");
    expect(collabServer.requests[0]?.url).toBe(
      "/api/collab/v2/getDeltasWithVersion?version=3&limit=500",
    );
    expect(collabServer.requests[0]?.headers["a-token"]).toBe(accessToken);
    expect(collabServer.requests[0]?.headers["a-doc-key"]).toBe(docKey);
    expect(collabServer.requests[0]?.headers["a-host-doc-key"]).toBe("");
    expect(collabServer.requests[0]?.headers["x-xsrf-token"]).toBe(
      "XSRF_READ_SECRET_445566",
    );

    // 2. 纯 nodeId 读取个人空间文档表现一致
    const rawIdRes = await runCli(["doc", "read", nodeId], { env });
    expect(rawIdRes.exitCode).toBe(0);
    expect(JSON.parse(rawIdRes.stdout)).toMatchObject({
      ok: true,
      command: "doc.read",
      nodeId,
      transport: "http",
      data: {
        title: "架构设计评审纪要",
        revision: 3,
        markdown: "# 背景目标\n\n第一段正文内容",
      },
    });

    // 3. 当 /i/nodes/<nodeId> 302 重定向到登录页时返回 AUTH_EXPIRED
    alidocsServer.setDocument({
      ...docConfig,
      nodePageBehavior: {
        kind: "redirect_login",
        location:
          "https://login.dingtalk.com/oauth2/auth?token=REDIRECT_SECRET_999",
      },
    });
    const expiredRedirect = await runCli(["doc", "read", nodeId], { env });
    expect(expiredRedirect.exitCode).toBe(3);
    expect(JSON.parse(expiredRedirect.stdout)).toMatchObject({
      ok: false,
      command: "doc.read",
      errorCode: "AUTH_EXPIRED",
      details: {
        httpStatus: 302,
        redirectTarget: "https://login.dingtalk.com/oauth2/auth",
      },
    });
    expect(expiredRedirect.stdout).not.toContain("REDIRECT_SECRET_999");

    // 4. 当 /api/document/data 返回 401 时返回 AUTH_EXPIRED
    alidocsServer.setDocument({
      ...docConfig,
      nodePageBehavior: { kind: "ok" },
      documentDataBehavior: { kind: "unauthorized", status: 401 },
    });
    const expiredApi = await runCli(["doc", "read", nodeId], { env });
    expect(expiredApi.exitCode).toBe(3);
    expect(JSON.parse(expiredApi.stdout)).toMatchObject({
      ok: false,
      command: "doc.read",
      errorCode: "AUTH_EXPIRED",
      details: {
        httpStatus: 401,
      },
    });
  });

  it("自动合并并折叠 inline deltas 与 collab 未合并增量（t=1/6/7/9），准确计算最新权威 revision", async () => {
    const server = await startFakeAlidocsHttpServer();
    activeServers.push(server);

    const nodeId = "nodeDeltaFold001";
    const mainPartId = "00000000-0000-0000-0000-000000000001";

    server.setDocument({
      nodeId,
      title: "增量折叠验证文档",
      baseVersion: 2,
      packageContent: buildAdocPackage([
        [
          "p",
          { uuid: "blk-1" },
          ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, "保留并删词：旧前缀正文"]],
        ],
        [
          "p",
          { uuid: "blk-2" },
          ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, "将被删除的段落"]],
        ],
        [
          "p",
          { uuid: "blk-3" },
          ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, "将被改为引用的段落"]],
        ],
      ]),
      // inlineDeltas 含：过期 version=2（应忽略）与 version=3（删除 blk-2）
      inlineDeltas: [
        {
          version: 2,
          operations: [
            {
              targetId: mainPartId,
              targetType: "application/x-alidocs-word",
              value: { t: 6, p: [0], n: ["p", { uuid: "blk-1" }], v: 1, rt: "body" },
              version: 1,
            },
          ],
        },
        {
          version: 3,
          operations: [
            {
              targetId: mainPartId,
              targetType: "application/x-alidocs-word",
              value: {
                t: 6,
                p: [1],
                n: ["p", { uuid: "blk-2" }],
                v: 1,
                rt: "body",
              },
              version: 1,
            },
          ],
        },
      ],
      // collabDeltas 含：重复 version=3（应去重不重复删除）、version=4（t=1 插入新段落）、
      // version=5（t=7 删除 "旧前缀" 3 字）、version=6（t=9 将原 blk-3 设为 quote=true，且忽略非 body/非主部件 op）
      collabDeltas: [
        {
          version: 3,
          operations: [
            {
              targetId: mainPartId,
              targetType: "application/x-alidocs-word",
              value: {
                t: 6,
                p: [1],
                n: ["p", { uuid: "blk-2" }],
                v: 1,
                rt: "body",
              },
              version: 1,
            },
          ],
        },
        {
          version: 4,
          operations: [
            {
              targetId: mainPartId,
              targetType: "application/x-alidocs-word",
              value: {
                t: 1,
                p: [2],
                n: [
                  "p",
                  { uuid: "blk-4" },
                  [
                    "span",
                    { "data-type": "text" },
                    ["span", { "data-type": "leaf" }, "增量追加的新段落"],
                  ],
                ],
                v: 1,
                rt: "body",
              },
              version: 1,
            },
          ],
        },
        {
          version: 5,
          operations: [
            {
              targetId: mainPartId,
              targetType: "application/x-alidocs-word",
              value: {
                t: 7,
                p: [0, 0, 0, 0],
                o: 6,
                txt: "旧前缀",
                v: 1,
                rt: "body",
              },
              version: 1,
            },
          ],
        },
        {
          version: 6,
          operations: [
            {
              targetId: mainPartId,
              targetType: "application/x-alidocs-word",
              value: {
                t: 9,
                p: [1],
                pr: { quote: true },
                ppr: {},
                v: 1,
                rt: "body",
              },
              version: 1,
            },
            {
              targetId: mainPartId,
              targetType: "application/x-alidocs-word",
              value: {
                t: 6,
                p: [0],
                n: ["p", { uuid: "ignored" }],
                v: 1,
                rt: "comments",
              },
              version: 1,
            },
          ],
        },
      ],
    });

    const sessionPath = createTempSessionPath();
    const res = await runCli(["doc", "read", nodeId, "--format", "json"], {
      env: {
        DTDOC_SESSION_PATH: sessionPath,
        DTDOC_ALIDOCS_BASE_URL: server.baseUrl,
        DTDOC_COLLAB_BASE_URL: server.baseUrl,
        DINGTALK_COOKIE: "doc_atoken=DELTA_SECRET_123456; XSRF-TOKEN=XSRF_123456",
      },
    });

    expect(res.exitCode).toBe(0);
    const parsed = JSON.parse(res.stdout);
    expect(parsed).toMatchObject({
      ok: true,
      command: "doc.read",
      nodeId,
      transport: "http",
      data: {
        title: "增量折叠验证文档",
        baseVersion: 2,
        revision: 6,
        appliedDeltaCount: 4,
        blockCount: 3,
      },
    });

    expect(parsed.data.blocks.map((b: { blockId: string }) => b.blockId)).toEqual([
      "blk-1",
      "blk-3",
      "blk-4",
    ]);
    expect(parsed.data.blocks[0]).toMatchObject({
      blockId: "blk-1",
      text: "保留并删词：正文",
    });
    expect(parsed.data.blocks[1]).toMatchObject({
      blockId: "blk-3",
      text: "将被改为引用的段落",
    });
    // 验证 t=9 属性设置已落到 raw attrs 上
    expect(parsed.data.blocks[1].raw[1]).toMatchObject({
      uuid: "blk-3",
      quote: true,
    });
    expect(parsed.data.blocks[2]).toMatchObject({
      blockId: "blk-4",
      text: "增量追加的新段落",
    });
  });

  it("完整还原常见 Markdown 元素（标题、段落、多级/有序/任务列表、引用、行内代码、代码块、加粗/斜体/删除线/链接、分割线）并支持 --format json 与 --with-ids", async () => {
    const server = await startFakeAlidocsHttpServer();
    activeServers.push(server);

    const nodeId = "nodeRichMarkdown001";
    server.setDocument({
      nodeId,
      title: "全量 Markdown 还原测试",
      baseVersion: 5,
      packageContent: buildAdocPackage([
        [
          "h2",
          { uuid: "u-h2" },
          ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, "二级标题"]],
        ],
        [
          "p",
          { uuid: "u-p-inline" },
          [
            "span",
            { "data-type": "text" },
            ["span", { "data-type": "leaf" }, "包含 "],
            ["span", { "data-type": "leaf", bold: true }, "加粗"],
            ["span", { "data-type": "leaf" }, "、"],
            ["span", { "data-type": "leaf", italic: true }, "斜体"],
            ["span", { "data-type": "leaf" }, "、"],
            ["span", { "data-type": "leaf", strike: true }, "删除线"],
            ["span", { "data-type": "leaf" }, "、"],
          ],
          ["inlineCode", {}, "const x = 1"],
          ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, " 和 "]],
          ["a", { href: "https://example.com/docs" }, "官网文档"],
        ],
        [
          "p",
          { uuid: "u-ul-1", list: { listId: "ul1", level: 0, isOrdered: false } },
          ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, "无序项一"]],
        ],
        [
          "p",
          { uuid: "u-ul-2", list: { listId: "ul1", level: 1, isOrdered: false } },
          ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, "二级嵌套项"]],
        ],
        [
          "p",
          {
            uuid: "u-ol-1",
            list: { listId: "ol1", level: 0, isOrdered: true, start: 1 },
          },
          ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, "有序第一步"]],
        ],
        [
          "p",
          { uuid: "u-ol-2", list: { listId: "ol1", level: 0, isOrdered: true } },
          ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, "有序第二步"]],
        ],
        [
          "p",
          {
            uuid: "u-task-1",
            list: {
              listId: "tk1",
              level: 0,
              isOrdered: false,
              isTaskList: true,
              isChecked: false,
            },
          },
          ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, "待办任务"]],
        ],
        [
          "p",
          {
            uuid: "u-task-2",
            list: {
              listId: "tk1",
              level: 0,
              isOrdered: false,
              isTaskList: true,
              isChecked: true,
            },
          },
          ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, "已完成任务"]],
        ],
        [
          "p",
          { uuid: "u-quote", quote: true },
          ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, "这是一段引用文字"]],
        ],
        [
          "code",
          {
            uuid: "u-code",
            syntax: "ts",
            code: "export const ok = true;\nconsole.log(ok);",
          },
        ],
        ["hr", { uuid: "u-hr" }],
      ]),
    });

    const env = {
      DTDOC_SESSION_PATH: createTempSessionPath(),
      DTDOC_ALIDOCS_BASE_URL: server.baseUrl,
      DTDOC_COLLAB_BASE_URL: server.baseUrl,
      DINGTALK_COOKIE: "doc_atoken=RICH_MD_SECRET_123456; XSRF-TOKEN=XSRF_123456",
    };

    // 1. 默认 --format markdown
    const mdRes = await runCli(["doc", "read", nodeId], { env });
    expect(mdRes.exitCode).toBe(0);
    const mdJson = JSON.parse(mdRes.stdout);
    expect(mdJson.data.hasOpaqueBlocks).toBe(false);
    expect(mdJson.data.markdown).toBe(
      [
        "## 二级标题",
        "",
        "包含 **加粗**、*斜体*、~~删除线~~、`const x = 1` 和 [官网文档](https://example.com/docs)",
        "",
        "- 无序项一",
        "  - 二级嵌套项",
        "1. 有序第一步",
        "2. 有序第二步",
        "- [ ] 待办任务",
        "- [x] 已完成任务",
        "",
        "> 这是一段引用文字",
        "",
        "```ts\nexport const ok = true;\nconsole.log(ok);\n```",
        "",
        "---",
      ].join("\n"),
    );

    // 2. --format markdown --with-ids：每个块附带稳定 blockId 与类型
    const withIdsRes = await runCli(["doc", "read", nodeId, "--with-ids"], {
      env,
    });
    expect(withIdsRes.exitCode).toBe(0);
    const withIdsJson = JSON.parse(withIdsRes.stdout);
    expect(withIdsJson.data.withIds).toBe(true);
    expect(withIdsJson.data.markdown).toContain("<!-- block:u-h2 type:heading -->\n## 二级标题");
    expect(withIdsJson.data.markdown).toContain("<!-- block:u-p-inline type:paragraph -->");
    expect(withIdsJson.data.markdown).toContain("<!-- block:u-quote type:blockquote -->\n> 这是一段引用文字");
    expect(withIdsJson.data.markdown).toContain("<!-- block:u-code type:code -->\n```ts");
    expect(withIdsJson.data.markdown).toContain("<!-- block:u-hr type:hr -->\n---");
    expect(withIdsJson.data.blocks).toHaveLength(11);
    expect(withIdsJson.data.blocks[0]).toMatchObject({
      index: 0,
      blockId: "u-h2",
      type: "heading",
      opaque: false,
    });

    // 3. --format json：返回完整结构化 blocks（含 raw JSONML）
    const jsonRes = await runCli(
      ["doc", "read", nodeId, "--format", "json", "--with-ids"],
      { env },
    );
    expect(jsonRes.exitCode).toBe(0);
    const jsonData = JSON.parse(jsonRes.stdout).data;
    expect(jsonData.format).toBe("json");
    expect(jsonData.blocks).toHaveLength(11);
    expect(jsonData.blocks[9]).toMatchObject({
      index: 9,
      blockId: "u-code",
      uuid: "u-code",
      type: "code",
      opaque: false,
      markdown: "```ts\nexport const ok = true;\nconsole.log(ok);\n```",
      text: "export const ok = true;\nconsole.log(ok);",
    });
    expect(jsonData.blocks[9].raw[0]).toBe("code");
  });

  it("保留块（表格、分栏、高亮块、白板卡片、图片段落、提及/公式/评论挂载块、未知标签）绝不静默丢弃，Markdown 输出显式占位注释且 JSON 标注 opaque: true", async () => {
    const server = await startFakeAlidocsHttpServer();
    activeServers.push(server);

    const nodeId = "nodeOpaqueBlocks001";
    server.setDocument({
      nodeId,
      title: "含复杂保留块的文档",
      baseVersion: 1,
      packageContent: buildAdocPackage([
        [
          "p",
          { uuid: "b-intro" },
          ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, "普通开头段落"]],
        ],
        [
          "table",
          { uuid: "b-table", colsWidth: [200, 200] },
          [
            "tr",
            { uuid: "tr1" },
            [
              "tc",
              { uuid: "tc1" },
              ["p", { uuid: "tcp1" }, ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, "单元格"]]],
            ],
          ],
        ],
        [
          "table",
          { uuid: "b-cols", sr: true, colsWidth: [300, 300] },
          ["tr", { uuid: "colr" }],
        ],
        [
          "container",
          { uuid: "b-callout", subType: "colorBlocks", metadata: { bgcolor: "#E8F2FE" } },
          [
            "p",
            { uuid: "co-p" },
            ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, "含图片的复杂高亮块"]],
            ["img", { uuid: "co-img-1", src: "https://example.com/callout.png", width: 200 }],
          ],
        ],
        [
          "card",
          { uuid: "b-card", cardType: "whiteboard", metadata: { id: "wb-1" } },
          ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, ""]],
        ],
        [
          "embed",
          { uuid: "b-embed", name: "spec.pdf", type: "pdf", src: "https://example.com/spec.pdf" },
        ],
        ["onlineVideo", { uuid: "b-video", src: "https://example.com/demo.mp4" }],
        ["toc", { uuid: "b-toc", title: "目录", mode: "outline", styles: {}, content: [] }],
        ["refblock", { uuid: "b-ref", docKey: "d1", refblockUUID: "r1" }],
        ["cangjie-voidblock", { uuid: "b-cj" }],
        [
          "p",
          { uuid: "b-img-p" },
          ["img", { uuid: "img-1", src: "https://example.com/a.png", width: 400 }],
        ],
        [
          "p",
          { uuid: "b-mention-p" },
          ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, "请查看 "]],
          ["span", { "data-type": "mention", id: "u1", name: "张三" }, "@张三"],
        ],
        [
          "p",
          { uuid: "b-formula-p" },
          ["tag", { tagType: "formula", metadata: { formula: "E=mc^2" } }],
        ],
        [
          "p",
          { uuid: "b-comment-p" },
          [
            "span",
            { "data-type": "text" },
            [
              "span",
              { "data-type": "leaf", commentIds: ["cmt-100"] },
              "挂载了评论的段落",
            ],
          ],
        ],
        ["futureWidget", { uuid: "b-unknown" }],
      ]),
    });

    const env = {
      DTDOC_SESSION_PATH: createTempSessionPath(),
      DTDOC_ALIDOCS_BASE_URL: server.baseUrl,
      DTDOC_COLLAB_BASE_URL: server.baseUrl,
      DINGTALK_COOKIE: "doc_atoken=OPAQUE_SECRET_123456; XSRF-TOKEN=XSRF_123456",
    };

    // 1. Markdown 输出：普通段落正常呈现，其余 14 个保留块全部以显式占位注释保留
    const mdRes = await runCli(["doc", "read", nodeId], { env });
    expect(mdRes.exitCode).toBe(0);
    const mdData = JSON.parse(mdRes.stdout).data;
    expect(mdData.blockCount).toBe(15);
    expect(mdData.opaqueBlockCount).toBe(14);
    expect(mdData.hasOpaqueBlocks).toBe(true);
    const opaquePlaceholders = [
      '<!-- block:b-table type:table subtype:complex_table summary:"1行×1列，含复杂样式、结构或内容 · 首行：单元格" -->',
      '<!-- block:b-cols type:columns subtype:columns summary:"分栏布局" -->',
      "<!-- block:b-callout type:callout -->",
      '<!-- block:b-card type:card subtype:whiteboard -->',
      '<!-- block:b-embed type:embed subtype:attachment summary:"spec.pdf" -->',
      '<!-- block:b-video type:onlineVideo subtype:video summary:"example.com/demo.mp4" -->',
      "<!-- block:b-toc type:toc -->",
      "<!-- block:b-ref type:refblock -->",
      "<!-- block:b-cj type:cangjie-voidblock -->",
      '<!-- block:b-img-p type:img subtype:image summary:"example.com/a.png" -->',
      "<!-- block:b-mention-p type:mention -->",
      "<!-- block:b-formula-p type:formula -->",
      '<!-- block:b-comment-p type:comment subtype:comment_anchored summary:"含评论锚点 · 挂载了评论的段落" -->',
      "<!-- block:b-unknown type:futureWidget -->",
    ];
    expect(mdData.markdown).toBe(["普通开头段落", ...opaquePlaceholders].join("\n\n"));

    // 2. JSON 输出：每个保留块均显式标记 opaque: true 与 opaqueReason，且保留完整 raw JSONML
    const jsonRes = await runCli(["doc", "read", nodeId, "--format", "json"], {
      env,
    });
    expect(jsonRes.exitCode).toBe(0);
    const jsonData = JSON.parse(jsonRes.stdout).data;
    expect(jsonData.blocks[0]).toMatchObject({
      blockId: "b-intro",
      type: "paragraph",
      opaque: false,
    });
    const opaqueBlocks = jsonData.blocks.slice(1);
    expect(opaqueBlocks).toHaveLength(14);
    for (const [index, blk] of opaqueBlocks.entries()) {
      expect(blk.opaque).toBe(true);
      expect(typeof blk.opaqueReason).toBe("string");
      expect(blk.markdown).toBe(opaquePlaceholders[index]);
      expect(Array.isArray(blk.raw)).toBe(true);
    }
  });

  it("非 adoc 内容类型返回 UNSUPPORTED_CONTENT_TYPE 并附实际类型信息，且正常与异常链路全程零凭据泄露", async () => {
    const server = await startFakeAlidocsHttpServer();
    activeServers.push(server);

    const secretDocAtoken = "DOC_ATOKEN_ZERO_LEAK_SECRET_778899";
    const secretXsrf = "XSRF_ZERO_LEAK_SECRET_445566";
    const secretAccessToken = "ACCESS_TOKEN_ZERO_LEAK_SECRET_11223344";

    // 1. 电子表格（application/x-alidocs-sheet）-> UNSUPPORTED_CONTENT_TYPE
    const sheetNodeId = "nodeSheetUnsupported01";
    server.setDocument({
      nodeId: sheetNodeId,
      title: "季度预算表",
      accessToken: secretAccessToken,
      fileMetaType: 1,
      packageContent: buildAdocPackage([], {
        partType: "application/x-alidocs-sheet",
      }),
    });

    const env = {
      DTDOC_SESSION_PATH: createTempSessionPath(),
      DTDOC_ALIDOCS_BASE_URL: server.baseUrl,
      DTDOC_COLLAB_BASE_URL: server.baseUrl,
      DINGTALK_COOKIE: `doc_atoken=${secretDocAtoken}; XSRF-TOKEN=${secretXsrf}`,
    };

    const sheetRes = await runCli(["doc", "read", sheetNodeId], { env });
    expect(sheetRes.exitCode).toBe(5);
    expect(JSON.parse(sheetRes.stdout)).toMatchObject({
      ok: false,
      command: "doc.read",
      errorCode: "UNSUPPORTED_CONTENT_TYPE",
      details: {
        contentType: "application/x-alidocs-sheet",
        supportedContentTypes: ["application/x-alidocs-word"],
      },
    });

    // 2. 脑图（application/x-alidocs-mind）-> UNSUPPORTED_CONTENT_TYPE
    const mindNodeId = "nodeMindUnsupported02";
    server.setDocument({
      nodeId: mindNodeId,
      title: "产品脑图",
      accessToken: secretAccessToken,
      fileMetaType: 2,
      packageContent: {
        version: 1,
        type: "application/x-alidocs-mind",
      },
    });
    const mindRes = await runCli(["doc", "read", mindNodeId], { env });
    expect(mindRes.exitCode).toBe(5);
    expect(JSON.parse(mindRes.stdout)).toMatchObject({
      ok: false,
      command: "doc.read",
      errorCode: "UNSUPPORTED_CONTENT_TYPE",
      details: {
        contentType: "application/x-alidocs-mind",
      },
    });

    // 3. 当 collab 增量接口返回 500 并回显 accessToken、Cookie 与 XSRF 时，stdout/stderr 零明文泄露
    const leakNodeId = "nodeLeakGuard03";
    server.setDocument({
      nodeId: leakNodeId,
      title: "脱敏测试文档",
      accessToken: secretAccessToken,
      packageContent: buildAdocPackage([
        [
          "p",
          { uuid: "p-safe" },
          ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, "正常内容"]],
        ],
      ]),
      collabDeltasBehavior: {
        kind: "error",
        status: 500,
        body: `collab error echo bare=${secretAccessToken} raw_only ${secretAccessToken} cookie=doc_atoken=${secretDocAtoken}; XSRF-TOKEN=${secretXsrf}`,
      },
    });

    const leakRes = await runCli(["doc", "read", leakNodeId], { env });
    expect(leakRes.exitCode).toBe(6);
    expect(JSON.parse(leakRes.stdout)).toMatchObject({
      ok: false,
      command: "doc.read",
      errorCode: "PROTOCOL_ERROR",
    });

    const allOutputs = [
      sheetRes.stdout,
      sheetRes.stderr,
      mindRes.stdout,
      mindRes.stderr,
      leakRes.stdout,
      leakRes.stderr,
    ].join("\n");

    for (const secret of [secretAccessToken, secretDocAtoken, secretXsrf]) {
      expect(allOutputs).not.toContain(secret);
    }

    // 4. 正常读取响应中也绝不包含 accessToken / Cookie / XSRF
    server.setDocument({
      nodeId: leakNodeId,
      title: "脱敏测试文档",
      accessToken: secretAccessToken,
      packageContent: buildAdocPackage([
        [
          "p",
          { uuid: "p-safe" },
          ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, "正常内容"]],
        ],
      ]),
    });
    const okRes = await runCli(["doc", "read", leakNodeId, "--format", "json"], {
      env,
    });
    expect(okRes.exitCode).toBe(0);
    const okCombined = `${okRes.stdout}\n${okRes.stderr}`;
    for (const secret of [secretAccessToken, secretDocAtoken, secretXsrf]) {
      expect(okCombined).not.toContain(secret);
    }
  });

  it("协同增量 operations 为非法 JSON 或非数组时返回 PROTOCOL_ERROR，绝不静默跳过并推进 revision", async () => {
    const server = await startFakeAlidocsHttpServer();
    activeServers.push(server);

    const env = {
      DTDOC_SESSION_PATH: createTempSessionPath(),
      DTDOC_ALIDOCS_BASE_URL: server.baseUrl,
      DTDOC_COLLAB_BASE_URL: server.baseUrl,
      DINGTALK_COOKIE: "doc_atoken=MALFORMED_DELTA_SECRET_1234; XSRF-TOKEN=XSRF_1234",
    };

    // 1. operations JSON 语法损坏
    const corruptJsonNodeId = "nodeMalformedDeltaJson01";
    server.setDocument({
      nodeId: corruptJsonNodeId,
      title: "损坏增量 JSON 文档",
      baseVersion: 2,
      packageContent: buildAdocPackage([
        [
          "p",
          { uuid: "blk-1" },
          ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, "初始段落"]],
        ],
      ]),
      collabDeltas: [
        {
          version: 3,
          operations: "{invalid-json-operations",
        },
      ],
    });

    const badJsonRes = await runCli(["doc", "read", corruptJsonNodeId], { env });
    expect(badJsonRes.exitCode).toBe(6);
    expect(JSON.parse(badJsonRes.stdout)).toMatchObject({
      ok: false,
      command: "doc.read",
      errorCode: "PROTOCOL_ERROR",
      details: {
        deltaVersion: 3,
      },
    });

    // 2. operations 为合法 JSON 但不是数组（如对象）
    const nonArrayNodeId = "nodeMalformedDeltaObj02";
    server.setDocument({
      nodeId: nonArrayNodeId,
      title: "非数组增量文档",
      baseVersion: 2,
      packageContent: buildAdocPackage([
        [
          "p",
          { uuid: "blk-1" },
          ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, "初始段落"]],
        ],
      ]),
      inlineDeltas: [
        {
          version: 4,
          operations: '{"not":"an-array"}',
        },
      ],
    });

    const nonArrayRes = await runCli(["doc", "read", nonArrayNodeId], { env });
    expect(nonArrayRes.exitCode).toBe(6);
    expect(JSON.parse(nonArrayRes.stdout)).toMatchObject({
      ok: false,
      command: "doc.read",
      errorCode: "PROTOCOL_ERROR",
      details: {
        deltaVersion: 4,
      },
    });
  });

  it("非 adoc 节点在 HTML 暴露非 adoc 类型、/api/document/data 返回非 JSON 或 checkpoint 为非 JSON 表格载荷时，优先返回 UNSUPPORTED_CONTENT_TYPE", async () => {
    const server = await startFakeAlidocsHttpServer();
    activeServers.push(server);

    const env = {
      DTDOC_SESSION_PATH: createTempSessionPath(),
      DTDOC_ALIDOCS_BASE_URL: server.baseUrl,
      DTDOC_COLLAB_BASE_URL: server.baseUrl,
      DINGTALK_COOKIE: "doc_atoken=NON_ADOC_DETECT_SECRET_1234; XSRF-TOKEN=XSRF_1234",
    };

    // 1. HTML 明确标注 contentType="axls"，且 /api/document/data 对表格节点返回 400 错误
    const axlsHtmlNodeId = "nodeAxlsHtmlError01";
    server.setDocument({
      nodeId: axlsHtmlNodeId,
      title: "季度营收电子表格",
      htmlContentType: "axls",
      packageContent: "NOT_JSON_SPREADSHEET_PAYLOAD",
      documentDataBehavior: {
        kind: "error",
        status: 400,
        body: "unsupported doc app for axls",
      },
    });
    const axlsHtmlRes = await runCli(["doc", "read", axlsHtmlNodeId], { env });
    expect(axlsHtmlRes.exitCode).toBe(5);
    expect(JSON.parse(axlsHtmlRes.stdout)).toMatchObject({
      ok: false,
      command: "doc.read",
      errorCode: "UNSUPPORTED_CONTENT_TYPE",
      details: {
        contentType: "axls",
      },
    });

    // 2. fileMetaInfo 标注 able / 非零 type，且 checkpoint.content 为非 JSON 原始载荷
    const ableBinaryNodeId = "nodeAbleNonJson02";
    server.setDocument({
      nodeId: ableBinaryNodeId,
      title: "项目多维表",
      fileMetaType: 3,
      fileMetaExtension: "able",
      packageContent: "BINARY_OR_NON_JSON_TABLE_CHECKPOINT_DATA",
    });
    const ableRes = await runCli(["doc", "read", ableBinaryNodeId], { env });
    expect(ableRes.exitCode).toBe(5);
    expect(JSON.parse(ableRes.stdout)).toMatchObject({
      ok: false,
      command: "doc.read",
      errorCode: "UNSUPPORTED_CONTENT_TYPE",
      details: {
        contentType: "able",
        fileMetaType: 3,
      },
    });

    // 3. 仅有 fileMetaInfo.type !== 0（无 extension/contentType），且 checkpoint.content 为非 JSON 载荷
    const rawTypeOnlyNodeId = "nodeNonZeroFileMetaType03";
    server.setDocument({
      nodeId: rawTypeOnlyNodeId,
      title: "未知非文字文档",
      fileMetaType: 5,
      packageContent: "RAW_NON_JSON_PAYLOAD",
    });
    const rawTypeRes = await runCli(["doc", "read", rawTypeOnlyNodeId], { env });
    expect(rawTypeRes.exitCode).toBe(5);
    expect(JSON.parse(rawTypeRes.stdout)).toMatchObject({
      ok: false,
      command: "doc.read",
      errorCode: "UNSUPPORTED_CONTENT_TYPE",
      details: {
        contentType: "fileMetaInfo.type:5",
        fileMetaType: 5,
      },
    });
  });

  it("嵌套行内子节点携带 attrs.refs（脚注/引用挂载）时递归识别为保留块（Opaque Block）", async () => {
    const server = await startFakeAlidocsHttpServer();
    activeServers.push(server);

    const nodeId = "nodeInlineRefsOpaque01";
    server.setDocument({
      nodeId,
      title: "行内脚注保留块测试",
      baseVersion: 1,
      packageContent: buildAdocPackage([
        [
          "p",
          { uuid: "b-inline-ref-p" },
          [
            "span",
            { "data-type": "text" },
            ["span", { "data-type": "leaf" }, "正文带脚注"],
            ["span", { "data-type": "leaf", refs: ["fn-ref-001"] }, "[1]"],
          ],
        ],
      ]),
    });

    const env = {
      DTDOC_SESSION_PATH: createTempSessionPath(),
      DTDOC_ALIDOCS_BASE_URL: server.baseUrl,
      DTDOC_COLLAB_BASE_URL: server.baseUrl,
      DINGTALK_COOKIE: "doc_atoken=INLINE_REF_SECRET_1234; XSRF-TOKEN=XSRF_1234",
    };

    const res = await runCli(["doc", "read", nodeId, "--format", "json"], { env });
    expect(res.exitCode).toBe(0);
    const data = JSON.parse(res.stdout).data;
    expect(data.hasOpaqueBlocks).toBe(true);
    expect(data.opaqueBlockCount).toBe(1);
    expect(data.blocks[0]).toMatchObject({
      blockId: "b-inline-ref-p",
      type: "footnote",
      opaque: true,
      opaqueReason: "footnote_ref",
      markdown: '<!-- block:b-inline-ref-p type:footnote subtype:footnote_anchored summary:"含脚注引用 · 正文带脚注[1]" -->',
    });
  });

  it("支持 --summary 紧凑摘要模式：省略 markdown 与 raw，仅输出 revision、统计与每块短摘要", async () => {
    const server = await startFakeAlidocsHttpServer();
    activeServers.push(server);

    const nodeId = "nodeDocReadSummary01";
    server.setDocument({
      nodeId,
      title: "摘要测试文档",
      baseVersion: 7,
      packageContent: buildAdocPackage([
        [
          "h1",
          { uuid: "b-sum-h1" },
          ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, "第一章 概述"]],
        ],
        [
          "p",
          { uuid: "b-sum-p1" },
          ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, "正文内容比较长，用于验证 summary 模式不返回全文 markdown 与 raw 原始节点。"]],
        ],
        [
          "card",
          {
            uuid: "b-sum-card",
            cardType: "hetu",
            metadata: { id: "part-wb-01", type: "application/x-alidocs-plugin-draw" },
          },
          ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, ""]],
        ],
      ]),
    });

    const env = {
      DTDOC_SESSION_PATH: createTempSessionPath(),
      DTDOC_ALIDOCS_BASE_URL: server.baseUrl,
      DTDOC_COLLAB_BASE_URL: server.baseUrl,
      DINGTALK_COOKIE: "doc_atoken=SUMMARY_SECRET_1234; XSRF-TOKEN=XSRF_1234",
    };

    const res = await runCli(["doc", "read", nodeId, "--summary"], { env });
    expect(res.exitCode, res.stdout).toBe(0);
    const parsed = JSON.parse(res.stdout);
    expect(parsed).toMatchObject({
      ok: true,
      command: "doc.read",
      nodeId,
      transport: "http",
      data: {
        title: "摘要测试文档",
        revision: 7,
        baseVersion: 7,
        appliedDeltaCount: 0,
        summary: true,
        blockCount: 3,
        opaqueBlockCount: 1,
        hasOpaqueBlocks: true,
      },
    });
    expect(parsed.data.markdown).toBeUndefined();
    expect(parsed.data.blocks).toHaveLength(3);
    expect(parsed.data.blocks[0]).toEqual({
      index: 0,
      blockId: "b-sum-h1",
      type: "heading",
      opaque: false,
      summary: "第一章 概述",
    });
    expect(parsed.data.blocks[2]).toMatchObject({
      index: 2,
      blockId: "b-sum-card",
      type: "card",
      opaque: true,
      opaqueSubtype: "whiteboard",
    });
    expect(parsed.data.blocks[0].raw).toBeUndefined();
  });
});
