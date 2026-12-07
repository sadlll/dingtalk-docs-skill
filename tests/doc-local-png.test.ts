import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import type { JsonMlElement } from "../src/adapters/types.js";
import { runCli } from "../src/cli/run-cli.js";
import { validateAdocBlocksSchema } from "./helpers/adoc-jsonml-validator.js";
import { buildAdocPackage } from "./helpers/fake-alidocs-http.js";
import { createTestServerHarness } from "./helpers/test-env.js";

const nodeId = "nodeLocalPngTest00001";
const DOC_ATOKEN = "FAKE_PNG_DOC_ATOKEN_SECRET_27";
const XSRF_TOKEN = "FAKE_PNG_XSRF_SECRET_27";

const harness = createTestServerHarness({
  tempDirPrefix: "dtdoc-local-png-test-",
  cookieHeader: `doc_atoken=${DOC_ATOKEN}; XSRF-TOKEN=${XSRF_TOKEN}`,
});

const extraTempDirs: string[] = [];

function createTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dtdoc-png-fixtures-"));
  extraTempDirs.push(dir);
  return dir;
}

function crc32(buf: Buffer): number {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    crc ^= buf[i]!;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc & 1) !== 0 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1;
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function makePngChunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, "ascii");
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

function createValidPngBuffer(width = 240, height = 120): Buffer {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdrData = Buffer.alloc(13);
  ihdrData.writeUInt32BE(width, 0);
  ihdrData.writeUInt32BE(height, 4);
  ihdrData[8] = 8; // bit depth
  ihdrData[9] = 2; // RGB color type
  ihdrData[10] = 0;
  ihdrData[11] = 0;
  ihdrData[12] = 0;
  // 1x1-style tiny zlib payload (valid deflate stream)
  const idatData = zlib.deflateSync(Buffer.from([0, 0, 0, 0]));
  return Buffer.concat([
    signature,
    makePngChunk("IHDR", ihdrData),
    makePngChunk("IDAT", idatData),
    makePngChunk("IEND", Buffer.alloc(0)),
  ]);
}

function paragraph(blockId: string, text: string): JsonMlElement {
  return [
    "p",
    { uuid: blockId },
    ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, text]],
  ];
}

async function setup(blocks: JsonMlElement[] = [paragraph("blk-seed-1", "已有段落")]) {
  const server = await harness.startServer();
  server.setDocument({
    nodeId,
    docKey: "doc_key_png_001",
    baseVersion: 5,
    packageContent: buildAdocPackage(blocks),
  });
  const env = harness.createTestEnv(server);
  return {
    server,
    env,
    update: (args: string[], mode = "append") =>
      runCli(["doc", "update", nodeId, "--mode", mode, ...args], { env }),
    read: (extraArgs: string[] = []) =>
      runCli(["doc", "read", nodeId, "--format", "json", ...extraArgs], { env }),
  };
}

afterEach(async () => {
  await harness.cleanup();
  while (extraTempDirs.length > 0) {
    const dir = extraTempDirs.pop();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("local PNG inline image (/tp) upload, write & read-back (#27)", () => {
  it("append 模式上传本地 PNG（两步纯 HTTP STS + OSS V1 签名）并原子写入规范 p > img 且通过写后回读校验", async () => {
    const { server, update, read } = await setup();
    const dir = createTempDir();
    const pngBytes = createValidPngBuffer(240, 120);
    const pngPath = path.join(dir, "diagram.png");
    fs.writeFileSync(pngPath, pngBytes);

    const res = await update(["--content", `![架构图](${pngPath})`, "--yes"], "append");
    expect(res.exitCode, res.stdout).toBe(0);

    const payload = JSON.parse(res.stdout) as {
      ok: boolean;
      transport: string;
      data: {
        applied: boolean;
        verified: boolean;
        newRevision: number;
        addedBlocks: Array<{
          blockId: string;
          type: string;
          opaque: boolean;
          image?: {
            name: string;
            width: number;
            height: number;
            size: number;
            resourceId?: string;
            src?: string;
          };
        }>;
      };
    };
    expect(payload.ok).toBe(true);
    expect(payload.transport).toBe("ws");
    expect(payload.data.applied).toBe(true);
    expect(payload.data.verified).toBe(true);
    expect(payload.data.newRevision).toBe(6);

    // 验证两步纯 HTTP 上传（STS + OSS V1 PUT 回调）
    expect(server.ossUploads).toHaveLength(1);
    const upload = server.ossUploads[0]!;
    expect(upload.contentType).toBe("image/png");
    expect(upload.body.equals(pngBytes)).toBe(true);
    expect(upload.callbackVars).toMatchObject({
      "x:resource_type": "12",
      "x:sub_resource_type": "png",
      "x:a_token": DOC_ATOKEN,
      "x:doc_key": "doc_key_png_001",
      "x:res_name": "diagram.png",
    });
    // OSS PUT 请求不得泄露钉钉 Cookie 或 x-xsrf-token
    expect(upload.headers.cookie).toBeUndefined();
    expect(upload.headers["x-xsrf-token"]).toBeUndefined();

    // 验证写后回读 JSONML 符合 Slate 内联边界不变式与实测 Schema
    const readRes = await read();
    expect(readRes.exitCode, readRes.stdout).toBe(0);
    const readData = JSON.parse(readRes.stdout).data as {
      blocks: Array<{
        blockId: string;
        type: string;
        opaque: boolean;
        opaqueSubtype?: string;
        opaqueSummary?: string;
        raw: JsonMlElement;
      }>;
    };
    expect(readData.blocks).toHaveLength(2);
    expect(validateAdocBlocksSchema(readData.blocks.map((b) => b.raw))).toEqual([]);

    const imgBlock = readData.blocks[1]!;
    expect(imgBlock.type).toBe("img");
    expect(imgBlock.opaque).toBe(true);
    expect(imgBlock.opaqueSubtype).toBe("image");
    expect(imgBlock.opaqueSummary).toBe("diagram.png");

    // 校验规范 p > [empty text, img, empty text] 结构与回填媒体字段
    expect(imgBlock.raw[0]).toBe("p");
    expect(imgBlock.raw[2]).toEqual([
      "span",
      { "data-type": "text" },
      ["span", { "data-type": "leaf" }, ""],
    ]);
    expect(imgBlock.raw[4]).toEqual([
      "span",
      { "data-type": "text" },
      ["span", { "data-type": "leaf" }, ""],
    ]);
    const imgEl = imgBlock.raw[3] as JsonMlElement;
    expect(imgEl[0]).toBe("img");
    expect(imgEl[1]).toMatchObject({
      name: "diagram.png",
      size: pngBytes.length,
      width: 240,
      height: 120,
      src: upload.resourceUrl,
      extraData: {
        resourceId: upload.resourceId,
        metaData: {
          size: pngBytes.length,
          originWidth: 240,
          originHeight: 120,
          format: "png",
          ratio: 1,
        },
      },
    });
  });

  it("insert 模式支持锚定普通块前后与保留块前后（无需 --force）定点写入 PNG，并完整保留既有块", async () => {
    const existingOpaqueCard: JsonMlElement = [
      "card",
      {
        uuid: "blk-opaque-card",
        cardType: "hetu",
        height: 402,
        metadata: { id: "part-flowchart-1", type: "application/x-alidocs-plugin-flowchart" },
      },
      ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, ""]],
    ];
    const { server, update, read } = await setup([
      paragraph("blk-p-1", "第一段"),
      existingOpaqueCard,
      paragraph("blk-p-2", "尾段"),
    ]);
    const dir = createTempDir();
    const img1 = path.join(dir, "before-opaque.png");
    const img2 = path.join(dir, "after-normal.png");
    fs.writeFileSync(img1, createValidPngBuffer(160, 90));
    fs.writeFileSync(img2, createValidPngBuffer(320, 180));

    // 锚定保留块之前插入（无需 --force）
    const resBeforeOpaque = await update(
      [
        "--block-id", "blk-opaque-card",
        "--position", "before",
        "--revision", "5",
        "--content", `![插在保留块前](${img1})`,
        "--yes",
      ],
      "insert",
    );
    expect(resBeforeOpaque.exitCode, resBeforeOpaque.stdout).toBe(0);
    expect(JSON.parse(resBeforeOpaque.stdout).data).toMatchObject({
      applied: true,
      verified: true,
      newRevision: 6,
      insertStartIndex: 1,
    });

    // 锚定普通块之后插入
    const resAfterNormal = await update(
      [
        "--block-id", "blk-p-2",
        "--position", "after",
        "--revision", "6",
        "--content", `![插在普通块后](${img2})`,
        "--yes",
      ],
      "insert",
    );
    expect(resAfterNormal.exitCode, resAfterNormal.stdout).toBe(0);
    expect(server.ossUploads).toHaveLength(2);

    const readData = JSON.parse((await read()).stdout).data as {
      blocks: Array<{ blockId: string; type: string; opaque: boolean; raw: JsonMlElement }>;
    };
    expect(readData.blocks.map((b) => b.type)).toEqual([
      "paragraph",
      "img",
      "card",
      "paragraph",
      "img",
    ]);
    expect(readData.blocks[2]!.blockId).toBe("blk-opaque-card");
    expect(validateAdocBlocksSchema(readData.blocks.map((b) => b.raw))).toEqual([]);
  });

  it("replace 模式替换普通块为多张本地 PNG 与文本（串行上传并精确回填各自 resourceId/src）", async () => {
    const { server, update, read } = await setup([
      paragraph("blk-keep-1", "保留开头"),
      paragraph("blk-target", "待替换段落"),
      paragraph("blk-keep-2", "保留结尾"),
    ]);
    const dir = createTempDir();
    const imgA = path.join(dir, "step-1.png");
    const imgB = path.join(dir, "step-2.png");
    fs.writeFileSync(imgA, createValidPngBuffer(100, 50));
    fs.writeFileSync(imgB, createValidPngBuffer(200, 100));

    const content = `图前说明\n\n![图一](${imgA})\n\n![图二](${imgB})`;
    const res = await update(
      ["--block-id", "blk-target", "--content", content, "--yes"],
      "replace",
    );
    expect(res.exitCode, res.stdout).toBe(0);
    expect(server.ossUploads).toHaveLength(2);
    expect(server.ossUploads[0]!.callbackVars["x:res_name"]).toBe("step-1.png");
    expect(server.ossUploads[1]!.callbackVars["x:res_name"]).toBe("step-2.png");

    const readData = JSON.parse((await read()).stdout).data as {
      blocks: Array<{ blockId: string; type: string; raw: JsonMlElement }>;
    };
    expect(readData.blocks.map((b) => b.type)).toEqual([
      "paragraph",
      "paragraph",
      "img",
      "img",
      "paragraph",
    ]);
    const imgEl1 = readData.blocks[2]!.raw[3] as JsonMlElement;
    const imgEl2 = readData.blocks[3]!.raw[3] as JsonMlElement;
    expect(imgEl1[1]).toMatchObject({
      name: "step-1.png",
      src: server.ossUploads[0]!.resourceUrl,
      extraData: { resourceId: server.ossUploads[0]!.resourceId },
    });
    expect(imgEl2[1]).toMatchObject({
      name: "step-2.png",
      src: server.ossUploads[1]!.resourceUrl,
      extraData: { resourceId: server.ossUploads[1]!.resourceId },
    });
    expect(validateAdocBlocksSchema(readData.blocks.map((b) => b.raw))).toEqual([]);
  });

  it("支持 --content-file 相对路径（含 <path with spaces> 与可选标题）以及 --content 相对 cwd 路径解析", async () => {
    const { server, update } = await setup();
    const dir = createTempDir();
    const subDir = path.join(dir, "sub folder", "assets dir");
    fs.mkdirSync(subDir, { recursive: true });
    const spacedPng = path.join(subDir, "my arch chart.png");
    fs.writeFileSync(spacedPng, createValidPngBuffer(128, 64));

    const mdFile = path.join(dir, "sub folder", "update.md");
    fs.writeFileSync(
      mdFile,
      '![带空格与标题](<./assets dir/my arch chart.png> "系统架构图")\n',
      "utf8",
    );

    // 1. --content-file 相对 Markdown 文件所在目录解析
    const fileRes = await update(["--content-file", mdFile, "--yes"], "append");
    expect(fileRes.exitCode, fileRes.stdout).toBe(0);
    expect(server.ossUploads).toHaveLength(1);
    expect(server.ossUploads[0]!.callbackVars["x:res_name"]).toBe("my arch chart.png");

    // 2. --content 相对当前工作目录（cwd）解析
    const cwdRelPath = path.relative(process.cwd(), spacedPng);
    const cwdRes = await update(
      ["--content", `![相对cwd](<${cwdRelPath}> '单引号标题')`, "--yes"],
      "append",
    );
    expect(cwdRes.exitCode, cwdRes.stdout).toBe(0);
    expect(server.ossUploads).toHaveLength(2);
    expect(server.ossUploads[1]!.callbackVars["x:res_name"]).toBe("my arch chart.png");
  });

  it("--dry-run、修订版本冲突、保留块拦截与缺少 --yes 时严格零 STS 请求、零 OSS 上传、零 WS 建连，且 --dry-run 返回清晰 PNG 预览元信息", async () => {
    const existingOpaqueCard: JsonMlElement = [
      "card",
      {
        uuid: "blk-opaque-1",
        cardType: "hetu",
        metadata: { id: "part-1", type: "application/x-alidocs-plugin-flowchart" },
      },
      ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, ""]],
    ];
    const { server, update } = await setup([
      paragraph("blk-normal-1", "普通段落"),
      existingOpaqueCard,
    ]);
    const dir = createTempDir();
    const pngBytes = createValidPngBuffer(640, 360);
    const pngPath = path.join(dir, "preview-chart.png");
    fs.writeFileSync(pngPath, pngBytes);

    const assertZeroUploadAndWs = (): void => {
      const stsRequests = server.requests.filter((r) =>
        r.url.includes("/core/api/resources/1/sts_access_info"),
      );
      expect(stsRequests).toHaveLength(0);
      expect(server.ossUploads).toHaveLength(0);
      expect(server.wsConnections).toHaveLength(0);
    };

    // 1. --dry-run 返回文件名、像素宽高与字节数，零上传零 WS
    const dryRes = await update(
      ["--content", `![预览图](${pngPath})`, "--dry-run"],
      "append",
    );
    expect(dryRes.exitCode, dryRes.stdout).toBe(0);
    expect(JSON.parse(dryRes.stdout)).toMatchObject({
      ok: true,
      transport: "http",
      data: {
        dryRun: true,
        applied: false,
        addedBlocks: [
          {
            type: "img",
            opaque: true,
            image: {
              name: "preview-chart.png",
              width: 640,
              height: 360,
              size: pngBytes.length,
              alt: "预览图",
            },
          },
        ],
      },
    });
    assertZeroUploadAndWs();

    // 2. 修订版本冲突 -> REVISION_CONFLICT，零上传零 WS
    const conflictRes = await update(
      ["--content", `![图](${pngPath})`, "--revision", "999", "--yes"],
      "append",
    );
    expect(conflictRes.exitCode).toBe(4);
    expect(JSON.parse(conflictRes.stdout)).toMatchObject({
      ok: false,
      errorCode: "REVISION_CONFLICT",
    });
    assertZeroUploadAndWs();

    // 3. replace 命中保留块且未传 --force -> OPAQUE_BLOCK_PROTECTED，零上传零 WS
    const opaqueReplaceRes = await update(
      ["--block-id", "blk-opaque-1", "--content", `![图](${pngPath})`, "--yes"],
      "replace",
    );
    expect(opaqueReplaceRes.exitCode).toBe(4);
    expect(JSON.parse(opaqueReplaceRes.stdout)).toMatchObject({
      ok: false,
      errorCode: "OPAQUE_BLOCK_PROTECTED",
    });
    assertZeroUploadAndWs();

    // 4. overwrite 含保留块文档且未传 --force -> UNSUPPORTED_OVERWRITE_RISK，零上传零 WS
    const opaqueOverwriteRes = await update(
      ["--content", `![图](${pngPath})`, "--yes"],
      "overwrite",
    );
    expect(opaqueOverwriteRes.exitCode).toBe(4);
    expect(JSON.parse(opaqueOverwriteRes.stdout)).toMatchObject({
      ok: false,
      errorCode: "UNSUPPORTED_OVERWRITE_RISK",
    });
    assertZeroUploadAndWs();

    // 5. 缺少 --yes -> CONFIRMATION_REQUIRED，零上传零 WS
    const confirmRes = await update(
      ["--content", `![图](${pngPath})`],
      "append",
    );
    expect(confirmRes.exitCode).toBe(4);
    expect(JSON.parse(confirmRes.stdout)).toMatchObject({
      ok: false,
      errorCode: "CONFIRMATION_REQUIRED",
    });
    assertZeroUploadAndWs();
  });

  it("Fail-Fast 预检在发起任何网络请求前拒绝远程 URL、图文混排、不存在路径、目录、空文件、超限体积、非 PNG 魔数与损坏 IHDR", async () => {
    const { server, update } = await setup();
    const dir = createTempDir();
    const validPngPath = path.join(dir, "valid.png");
    fs.writeFileSync(validPngPath, createValidPngBuffer(80, 40));

    const emptyPath = path.join(dir, "empty.png");
    fs.writeFileSync(emptyPath, Buffer.alloc(0));

    const nonPngPath = path.join(dir, "fake.png");
    fs.writeFileSync(nonPngPath, Buffer.from("not a png file at all"));

    const badIhdrPath = path.join(dir, "zero-dim.png");
    const badIhdr = createValidPngBuffer(10, 10);
    badIhdr.writeUInt32BE(0, 16); // width = 0
    fs.writeFileSync(badIhdrPath, badIhdr);

    const oversizePath = path.join(dir, "oversize.png");
    fs.writeFileSync(oversizePath, createValidPngBuffer(10, 10));
    fs.truncateSync(oversizePath, 20 * 1024 * 1024 + 1);

    const invalidCases: Array<{ label: string; content: string }> = [
      { label: "https URL", content: "![远程](https://example.com/demo.png)" },
      { label: "http URL", content: "![远程](http://example.com/demo.png)" },
      { label: "data URI", content: "![内联](data:image/png;base64,iVBORw0KGgo=)" },
      { label: "protocol-relative URL", content: "![协议相对](//example.com/demo.png)" },
      { label: "空路径", content: "![空]()" },
      { label: "不存在文件", content: `![缺失](${path.join(dir, "not-found.png")})` },
      { label: "目录路径", content: `![目录](${dir})` },
      { label: "空文件", content: `![空文件](${emptyPath})` },
      { label: "非 PNG 魔数", content: `![非PNG](${nonPngPath})` },
      { label: "无效 IHDR 尺寸", content: `![坏IHDR](${badIhdrPath})` },
      { label: "超 20 MiB 体积", content: `![超大](${oversizePath})` },
      { label: "同段前文混排", content: `前缀文字 ![图](${validPngPath})` },
      { label: "同段后文混排", content: `![图](${validPngPath}) 后缀文字` },
      { label: "同行双图混排", content: `![图1](${validPngPath}) ![图2](${validPngPath})` },
      { label: "多行前文混排", content: `第一行文本\n![图](${validPngPath})` },
      { label: "多行后文混排", content: `![图](${validPngPath})\n第二行文本` },
      { label: "标题内图片", content: `# 标题 ![图](${validPngPath})` },
      { label: "列表内图片", content: `- 列表项 ![图](${validPngPath})` },
      { label: "高亮块内图片", content: `> [!NOTE]\n> ![图](${validPngPath})` },
    ];

    for (const tc of invalidCases) {
      server.clearRequests();
      server.clearOssUploads();
      server.clearWsConnections();

      const res = await update(["--content", tc.content, "--yes"], "append");
      expect(res.exitCode, `${tc.label}: ${res.stdout}`).toBe(2);
      expect(JSON.parse(res.stdout), tc.label).toMatchObject({
        ok: false,
        errorCode: "INVALID_ARGUMENT",
      });
      // 严格零网络请求（包括零文档读取、零 STS、零 OSS 上传、零 WS）
      expect(server.requests, `${tc.label} should make 0 HTTP requests`).toHaveLength(0);
      expect(server.ossUploads, `${tc.label} should make 0 OSS uploads`).toHaveLength(0);
      expect(server.wsConnections, `${tc.label} should make 0 WS connections`).toHaveLength(0);
    }

    // 确认围栏代码块、行内代码、数学公式块（$$...$$）与转义文本中的 ![...] 不会被误判拦截
    const safeMarkdown = [
      "行内代码示例：`![示例](https://example.com/a.png)` 与转义 \\![不触发](./missing.png)",
      "```markdown\n![代码块内不触发](https://example.com/b.png)\n```",
      "$$\n\\text{![公式块内不触发](x.png)}\n$$",
      "$$\\text{![单行公式内不触发](y.png)}$$",
    ].join("\n\n");
    const safeRes = await update(["--content", safeMarkdown, "--dry-run"], "append");
    expect(safeRes.exitCode, safeRes.stdout).toBe(0);
    expect(server.ossUploads).toHaveLength(0);
  });

  it("正常路径、STS 异常与 OSS PUT 异常下，STS 凭据、doc_atoken、回调变量与完整上传 URL 100% 脱敏", async () => {
    const { server, update } = await setup();
    const dir = createTempDir();
    const pngPath = path.join(dir, "secret-check.png");
    fs.writeFileSync(pngPath, createValidPngBuffer(120, 80));

    const akId = "STS.SECRET_AK_ID_998877";
    const akSecret = "SECRET_AK_SECRET_AABBCCDD";
    const secToken = "SECRET_SECURITY_TOKEN_EEFFGGHH";
    server.setStsBehavior({
      kind: "ok",
      accessKeyId: akId,
      accessKeySecret: akSecret,
      securityToken: secToken,
      bucketName: "secret-test-bucket",
      uploadPathPrefix: "private/prefix/",
    });

    // 1. 正常写入路径 stdout/stderr 零泄露
    const okRes = await update(["--content", `![正常](${pngPath})`, "--yes"], "append");
    expect(okRes.exitCode, okRes.stdout).toBe(0);
    const okAllText = `${okRes.stdout}\n${okRes.stderr}`;
    for (const secret of [
      akId,
      akSecret,
      secToken,
      DOC_ATOKEN,
      XSRF_TOKEN,
      "/oss-upload/secret-test-bucket/",
    ]) {
      expect(okAllText).not.toContain(secret);
    }

    // 2. STS 接口返回 500 并回显凭据 -> 100% 脱敏且零 OSS 上传
    server.clearOssUploads();
    server.setStsBehavior({
      kind: "error",
      status: 500,
      body: `sts failed {"accessKeyId":"${akId}","accessKeySecret":"${akSecret}","securityToken":"${secToken}"} doc_atoken=${DOC_ATOKEN} x-xsrf-token=${XSRF_TOKEN}`,
    });
    const stsErrRes = await update(["--content", `![STS错](${pngPath})`, "--yes"], "append");
    expect(stsErrRes.exitCode).toBe(6);
    expect(JSON.parse(stsErrRes.stdout)).toMatchObject({
      ok: false,
      errorCode: "PROTOCOL_ERROR",
    });
    expect(server.ossUploads).toHaveLength(0);
    const stsErrText = `${stsErrRes.stdout}\n${stsErrRes.stderr}`;
    for (const secret of [akId, akSecret, secToken, DOC_ATOKEN, XSRF_TOKEN]) {
      expect(stsErrText).not.toContain(secret);
    }

    // 3. OSS PUT 返回 500 并以无键名裸串回显真实动态 uploadUrl、x-oss-security-token 与 x-oss-callback-var -> 100% 脱敏且零 WS 建连
    server.clearWsConnections();
    server.setStsBehavior({
      kind: "ok",
      accessKeyId: akId,
      accessKeySecret: akSecret,
      securityToken: secToken,
      bucketName: "secret-test-bucket",
      uploadPathPrefix: "private/prefix/",
    });
    server.setOssUploadBehavior({
      kind: "echo_error",
      status: 500,
    });
    const ossErrRes = await update(["--content", `![OSS错](${pngPath})`, "--yes"], "append");
    expect(ossErrRes.exitCode).toBe(6);
    expect(JSON.parse(ossErrRes.stdout)).toMatchObject({
      ok: false,
      errorCode: "PROTOCOL_ERROR",
    });
    expect(server.wsConnections).toHaveLength(0);
    const ossErrText = `${ossErrRes.stdout}\n${ossErrRes.stderr}`;
    const lastPutReq = [...server.requests]
      .reverse()
      .find((r) => r.method === "PUT" && r.url.startsWith("/oss-upload/"));
    expect(lastPutReq).toBeDefined();
    const actualUploadUrl = `${server.baseUrl}${lastPutReq!.url}`;
    const actualCallbackVar = String(lastPutReq!.headers["x-oss-callback-var"] ?? "");
    expect(actualCallbackVar.length).toBeGreaterThan(10);
    for (const secret of [
      akId,
      akSecret,
      secToken,
      DOC_ATOKEN,
      XSRF_TOKEN,
      actualUploadUrl,
      actualCallbackVar,
    ]) {
      expect(ossErrText).not.toContain(secret);
    }

    // 4. STS 返回 401 -> 准确映射为 AUTH_EXPIRED（exitCode 3）
    server.setStsBehavior({ kind: "unauthorized", status: 401 });
    server.setOssUploadBehavior({ kind: "ok" });
    const stsAuthErrRes = await update(["--content", `![未登录](${pngPath})`, "--yes"], "append");
    expect(stsAuthErrRes.exitCode).toBe(3);
    expect(JSON.parse(stsAuthErrRes.stdout)).toMatchObject({
      ok: false,
      errorCode: "AUTH_EXPIRED",
    });
  });

  it("overwrite 模式在无保留块文档上支持写入 PNG，且延迟快照压缩丢弃图片块时返回 WRITE_VERIFICATION_FAILED", async () => {
    const { server, update, read } = await setup([paragraph("blk-old", "旧文本")]);
    const dir = createTempDir();
    const pngPath = path.join(dir, "overwrite-img.png");
    fs.writeFileSync(pngPath, createValidPngBuffer(180, 90));

    const overwriteRes = await update(
      ["--content", `新标题段落\n\n![覆写图](${pngPath})`, "--yes"],
      "overwrite",
    );
    expect(overwriteRes.exitCode, overwriteRes.stdout).toBe(0);
    expect(server.ossUploads).toHaveLength(1);
    const readData = JSON.parse((await read()).stdout).data as {
      blocks: Array<{ type: string; raw: JsonMlElement }>;
    };
    expect(readData.blocks.map((b) => b.type)).toEqual(["paragraph", "img"]);
    expect(validateAdocBlocksSchema(readData.blocks.map((b) => b.raw))).toEqual([]);

    // 模拟服务端异步压缩时静默丢弃新增图片块（索引 2） -> 必须检测为 WRITE_VERIFICATION_FAILED
    server.setWsBehavior({
      kind: "delayed_compaction_drop",
      dropBlockIndices: [2],
    });
    const droppedRes = await update(["--content", `![被丢弃图](${pngPath})`, "--yes"], "append");
    expect(droppedRes.exitCode).toBe(6);
    expect(JSON.parse(droppedRes.stdout)).toMatchObject({
      ok: false,
      errorCode: "WRITE_VERIFICATION_FAILED",
      details: {
        snapshotCompacted: true,
      },
    });
    expect(server.ossUploads).toHaveLength(2);
  });

  it("离线 JSONML schema 校验器能捕获违反 Slate 内联边界或缺失媒体字段的非法 img 节点", () => {
    const badMissingBoundary: JsonMlElement = [
      "p",
      { uuid: "p-bad-1" },
      [
        "img",
        {
          uuid: "img-1",
          name: "a.png",
          size: 100,
          width: 10,
          height: 10,
          src: "/core/api/resources/img/x",
          extraData: {
            resourceId: "r1",
            metaData: { size: 100, originWidth: 10, originHeight: 10, format: "png", ratio: 1 },
          },
        },
        ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, ""]],
      ],
    ];
    const violations = validateAdocBlocksSchema([badMissingBoundary]);
    expect(violations).toEqual(
      expect.arrayContaining([
        expect.stringContaining("first child must be span[data-type=\"text\"]"),
        expect.stringContaining("last child must be span[data-type=\"text\"]"),
      ]),
    );

    const badMissingMeta: JsonMlElement = [
      "p",
      { uuid: "p-bad-2" },
      ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, ""]],
      ["img", { uuid: "img-2", name: "a.png", size: 100, width: 10, height: 10, src: "" }],
      ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, ""]],
    ];
    const metaViolations = validateAdocBlocksSchema([badMissingMeta]);
    expect(metaViolations).toEqual(
      expect.arrayContaining([
        expect.stringContaining("missing src"),
        expect.stringContaining("missing extraData.resourceId"),
        expect.stringContaining("expected empty span[data-type=\"text\"]"),
      ]),
    );
  });

  it("写后回读中 img.src 或 extraData.resourceId 失配时返回 WRITE_VERIFICATION_FAILED 且绝不自动重传", async () => {
    const { server, update } = await setup();
    const dir = createTempDir();
    const pngPath = path.join(dir, "verify-mismatch.png");
    fs.writeFileSync(pngPath, createValidPngBuffer(150, 75));

    // 1. 篡改回读落盘中的 img.src 与 extraData.resourceId
    server.setWsBehavior({
      kind: "ack_mutate_persisted_document",
      mutateDocument(folded) {
        const body = folded.body;
        const lastBlock = body[body.length - 1] as JsonMlElement | undefined;
        const imgEl = Array.isArray(lastBlock) ? (lastBlock[3] as JsonMlElement | undefined) : undefined;
        if (Array.isArray(imgEl) && imgEl[0] === "img" && imgEl[1] && typeof imgEl[1] === "object") {
          const attrs = imgEl[1] as Record<string, unknown>;
          attrs.src = "/core/api/resources/img/tampered_wrong_url";
          (attrs.extraData as Record<string, unknown>).resourceId = "tampered_wrong_id";
        }
      },
    });

    const mismatchRes = await update(["--content", `![失配](${pngPath})`, "--yes"], "append");
    expect(mismatchRes.exitCode).toBe(6);
    expect(JSON.parse(mismatchRes.stdout)).toMatchObject({
      ok: false,
      errorCode: "WRITE_VERIFICATION_FAILED",
      details: {
        snapshotCompacted: true,
        reasons: expect.arrayContaining([
          expect.stringContaining("img.src"),
          expect.stringContaining("img.extraData.resourceId"),
        ]),
      },
    });
    // 严格仅上传 1 次，失败后绝不自动重传
    expect(server.ossUploads).toHaveLength(1);
  });

  it("新写入的 PNG 块在后续操作中作为受保护保留块（Opaque Block）：replace/delete 触发 OPAQUE_BLOCK_PROTECTED，overwrite 触发 UNSUPPORTED_OVERWRITE_RISK，insert 锚定无需 --force", async () => {
    const { update, read } = await setup([paragraph("blk-intro", "引言")]);
    const dir = createTempDir();
    const pngPath = path.join(dir, "architecture.png");
    fs.writeFileSync(pngPath, createValidPngBuffer(200, 100));

    // 先写入一张 PNG 图片
    const addRes = await update(["--content", `![架构](${pngPath})`, "--yes"], "append");
    expect(addRes.exitCode, addRes.stdout).toBe(0);
    const imgBlockId = JSON.parse(addRes.stdout).data.addedBlocks[0].blockId as string;

    // 1. replace 命中该图片块 -> OPAQUE_BLOCK_PROTECTED
    const replaceRes = await update(
      ["--block-id", imgBlockId, "--content", "改为文字", "--yes"],
      "replace",
    );
    expect(replaceRes.exitCode).toBe(4);
    expect(JSON.parse(replaceRes.stdout)).toMatchObject({
      ok: false,
      errorCode: "OPAQUE_BLOCK_PROTECTED",
    });

    // 2. delete 命中该图片块 -> OPAQUE_BLOCK_PROTECTED
    const deleteRes = await update(["--block-id", imgBlockId, "--yes"], "delete");
    expect(deleteRes.exitCode).toBe(4);
    expect(JSON.parse(deleteRes.stdout)).toMatchObject({
      ok: false,
      errorCode: "OPAQUE_BLOCK_PROTECTED",
    });

    // 3. overwrite 整篇覆写 -> UNSUPPORTED_OVERWRITE_RISK
    const overwriteRes = await update(["--content", "全新内容", "--yes"], "overwrite");
    expect(overwriteRes.exitCode).toBe(4);
    expect(JSON.parse(overwriteRes.stdout)).toMatchObject({
      ok: false,
      errorCode: "UNSUPPORTED_OVERWRITE_RISK",
    });

    // 4. insert 锚定在该图片块之后（无需 --force）-> 成功写入且图片完整保留
    const insertAfterImg = await update(
      [
        "--block-id", imgBlockId,
        "--position", "after",
        "--content", "图注说明文字",
        "--yes",
      ],
      "insert",
    );
    expect(insertAfterImg.exitCode, insertAfterImg.stdout).toBe(0);
    const readData = JSON.parse((await read()).stdout).data as {
      blocks: Array<{ blockId: string; type: string; opaque: boolean; text: string }>;
    };
    expect(readData.blocks.map((b) => ({ type: b.type, opaque: b.opaque }))).toEqual([
      { type: "paragraph", opaque: false },
      { type: "img", opaque: true },
      { type: "paragraph", opaque: false },
    ]);
    expect(readData.blocks[1]!.blockId).toBe(imgBlockId);
    expect(readData.blocks[2]!.text).toBe("图注说明文字");
  });

  it("多张本地 PNG 串行上传发生部分失败（OSS PUT 或 STS 失败）时，错误详情清晰列出 uploadedFiles / failedFile / remainingFiles，且零 WS 写入、零自动重传、零凭据泄露", async () => {
    const { server, update } = await setup();
    const dir = createTempDir();
    const png1Bytes = createValidPngBuffer(110, 55);
    const png2Bytes = createValidPngBuffer(220, 110);
    const png3Bytes = createValidPngBuffer(330, 165);
    const png1 = path.join(dir, "first.png");
    const png2 = path.join(dir, "second.png");
    const png3 = path.join(dir, "third.png");
    fs.writeFileSync(png1, png1Bytes);
    fs.writeFileSync(png2, png2Bytes);
    fs.writeFileSync(png3, png3Bytes);

    const akId = "STS.PARTIAL_AK_ID_112233";
    const akSecret = "PARTIAL_AK_SECRET_445566";
    const secToken = "PARTIAL_SEC_TOKEN_778899";

    // 场景 A：3 张图串行上传，第 1 张成功、第 2 张 OSS PUT 返回 500 并回显凭据与上传 URL
    server.setStsBehavior({
      kind: "ok",
      accessKeyId: akId,
      accessKeySecret: akSecret,
      securityToken: secToken,
      bucketName: "partial-fail-bucket",
      uploadPathPrefix: "partial/prefix/",
    });
    server.setOssUploadBehavior((callIndex) =>
      callIndex === 0 ? { kind: "ok" } : { kind: "echo_error", status: 500 },
    );

    const markdown3 = `![图1](${png1})\n\n![图2](${png2})\n\n![图3](${png3})`;
    const ossFailRes = await update(["--content", markdown3, "--yes"], "append");
    expect(ossFailRes.exitCode, ossFailRes.stdout).toBe(6);

    const ossFailParsed = JSON.parse(ossFailRes.stdout) as {
      ok: boolean;
      errorCode: string;
      details: {
        fileName?: string;
        failedFile?: { fileName: string; index: number; total: number };
        uploadedFiles?: Array<{
          fileName: string;
          resourceId: string;
          resourceUrl: string;
          width: number;
          height: number;
          size: number;
        }>;
        remainingFiles?: string[];
      };
    };

    expect(ossFailParsed.ok).toBe(false);
    expect(ossFailParsed.errorCode).toBe("PROTOCOL_ERROR");
    expect(server.ossUploads).toHaveLength(1);
    const firstUpload = server.ossUploads[0]!;
    expect(ossFailParsed.details).toMatchObject({
      fileName: "second.png",
      failedFile: { fileName: "second.png", index: 1, total: 3 },
      uploadedFiles: [
        {
          fileName: "first.png",
          resourceId: firstUpload.resourceId,
          resourceUrl: firstUpload.resourceUrl,
          width: 110,
          height: 55,
          size: png1Bytes.length,
        },
      ],
      remainingFiles: ["third.png"],
    });
    // 严格零 WS 建连，且 PUT 总次数恰好为 2（第 1 张成功 + 第 2 张失败即停止，无自动重传且不尝试第 3 张）
    expect(server.wsConnections).toHaveLength(0);
    const putReqsA = server.requests.filter(
      (r) => r.method === "PUT" && r.url.startsWith("/oss-upload/"),
    );
    expect(putReqsA).toHaveLength(2);
    const failedPutUrl = `${server.baseUrl}${putReqsA[1]!.url}`;
    const failedCbVar = String(putReqsA[1]!.headers["x-oss-callback-var"] ?? "");
    const ossFailAllText = `${ossFailRes.stdout}\n${ossFailRes.stderr}`;
    for (const secret of [akId, akSecret, secToken, DOC_ATOKEN, XSRF_TOKEN, failedPutUrl, failedCbVar]) {
      expect(ossFailAllText).not.toContain(secret);
    }

    // 场景 B：2 张图串行上传，第 1 张成功、第 2 张在 STS 阶段返回 500 并回显凭据
    server.clearRequests();
    server.clearOssUploads();
    server.clearWsConnections();
    server.setOssUploadBehavior({ kind: "ok" });
    server.setStsBehavior((callIndex) =>
      callIndex === 0
        ? {
            kind: "ok",
            accessKeyId: akId,
            accessKeySecret: akSecret,
            securityToken: secToken,
            bucketName: "partial-fail-bucket",
            uploadPathPrefix: "partial/prefix/",
          }
        : {
            kind: "error",
            status: 500,
            body: `sts err ${akId} ${akSecret} ${secToken} doc_atoken=${DOC_ATOKEN}`,
          },
    );

    const markdown2 = `![图1](${png1})\n\n![图2](${png2})`;
    const stsFailRes = await update(["--content", markdown2, "--yes"], "append");
    expect(stsFailRes.exitCode, stsFailRes.stdout).toBe(6);

    const stsFailParsed = JSON.parse(stsFailRes.stdout) as {
      ok: boolean;
      errorCode: string;
      details: Record<string, unknown>;
    };
    expect(stsFailParsed.ok).toBe(false);
    expect(stsFailParsed.errorCode).toBe("PROTOCOL_ERROR");
    expect(server.ossUploads).toHaveLength(1);
    const secondScenarioFirstUpload = server.ossUploads[0]!;
    expect(stsFailParsed.details).toMatchObject({
      fileName: "second.png",
      failedFile: { fileName: "second.png", index: 1, total: 2 },
      uploadedFiles: [
        {
          fileName: "first.png",
          resourceId: secondScenarioFirstUpload.resourceId,
          resourceUrl: secondScenarioFirstUpload.resourceUrl,
          width: 110,
          height: 55,
          size: png1Bytes.length,
        },
      ],
      remainingFiles: [],
    });
    expect(server.wsConnections).toHaveLength(0);
    const stsReqsB = server.requests.filter((r) =>
      r.url.includes("/core/api/resources/1/sts_access_info"),
    );
    expect(stsReqsB).toHaveLength(2);
    const stsFailAllText = `${stsFailRes.stdout}\n${stsFailRes.stderr}`;
    for (const secret of [akId, akSecret, secToken, DOC_ATOKEN, XSRF_TOKEN]) {
      expect(stsFailAllText).not.toContain(secret);
    }
  });
});
