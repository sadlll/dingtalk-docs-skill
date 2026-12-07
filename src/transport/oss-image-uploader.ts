import crypto from "node:crypto";
import fs from "node:fs";
import { extractDocAtoken } from "../auth/session-store.js";
import { CliError } from "../cli/errors.js";
import { isPlainObject } from "../utils/guards.js";
import type { DingTalkHttpClient } from "./http-client.js";

/**
 * 本地 PNG 内联图片纯 HTTP 两步上传器（零第三方 SDK）：
 * 1. GET /core/api/resources/1/sts_access_info 获取临时 STS 凭据、callback 模板与 OSS Bucket 路由信息
 * 2. 使用 node:crypto 计算 Aliyun OSS V1 HMAC-SHA1 签名直传 PUT，由 OSS 回调返回 resourceId 与 resourceUrl
 * 全程将 STS 凭据、doc_atoken、回调变量与上传 URL 注册至 SecretRedactor 脱敏。
 */

export interface UploadLocalPngInput {
  httpClient: DingTalkHttpClient;
  nodeId: string;
  docKey: string;
  filePath: string;
  fileName: string;
  generateUuid?: () => string;
  now?: () => Date;
}

export interface UploadedPngMediaResult {
  resourceId: string;
  resourceUrl: string;
}

interface ParsedStsAccessInfo {
  accessKeyId: string;
  accessKeySecret: string;
  securityToken: string;
  callbackJson: string;
  bucketName: string;
  endpoint: string;
  uploadPathPrefix: string;
}

function readNonEmptyString(
  obj: Record<string, unknown>,
  key: string,
): string | undefined {
  const val = obj[key];
  return typeof val === "string" && val.trim().length > 0
    ? val.trim()
    : undefined;
}

function parseStsAccessInfo(
  payload: unknown,
  httpStatus: number,
  rawSnippet: string,
  fileName: string,
): ParsedStsAccessInfo {
  const root = isPlainObject(payload) ? payload : undefined;
  const data = root && isPlainObject(root.data) ? root.data : undefined;
  if (!data) {
    throw new CliError(
      "PROTOCOL_ERROR",
      "获取图片上传 STS 凭据响应缺少 data 字段。",
      { httpStatus, fileName, bodySnippet: rawSnippet },
    );
  }

  const accessKeyId = readNonEmptyString(data, "accessKeyId");
  const accessKeySecret = readNonEmptyString(data, "accessKeySecret");
  const securityToken = readNonEmptyString(data, "securityToken");
  const rawCallback = data.callback;
  const callbackJson =
    typeof rawCallback === "string" && rawCallback.trim().length > 0
      ? rawCallback.trim()
      : isPlainObject(rawCallback)
        ? JSON.stringify(rawCallback)
        : undefined;

  const ossMap = isPlainObject(data.resTypeToOssInfoMap)
    ? data.resTypeToOssInfoMap
    : undefined;
  const ossInfo = ossMap && isPlainObject(ossMap["0"]) ? ossMap["0"] : undefined;
  const bucketName = ossInfo ? readNonEmptyString(ossInfo, "bucketName") : undefined;
  const endpoint = ossInfo ? readNonEmptyString(ossInfo, "endpoint") : undefined;
  const uploadPathPrefix =
    ossInfo && typeof ossInfo.uploadPathPrefix === "string"
      ? ossInfo.uploadPathPrefix
      : undefined;

  if (
    !accessKeyId ||
    !accessKeySecret ||
    !securityToken ||
    !callbackJson ||
    !bucketName ||
    !endpoint ||
    uploadPathPrefix === undefined
  ) {
    throw new CliError(
      "PROTOCOL_ERROR",
      "获取图片上传 STS 凭据响应缺少必要字段（accessKeyId/accessKeySecret/securityToken/callback/resTypeToOssInfoMap[\"0\"]）。",
      { httpStatus, fileName },
    );
  }

  return {
    accessKeyId,
    accessKeySecret,
    securityToken,
    callbackJson,
    bucketName,
    endpoint,
    uploadPathPrefix,
  };
}

function buildOssUploadTarget(
  bucketName: string,
  endpoint: string,
  objectKey: string,
): string {
  const cleanKey = objectKey.replace(/^\/+/, "");
  if (/^https?:\/\//i.test(endpoint)) {
    const parsed = new URL(endpoint);
    const basePath = parsed.pathname.replace(/\/+$/, "");
    if (parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost") {
      return `${parsed.origin}${basePath}/${bucketName}/${cleanKey}`;
    }
    const hostWithBucket = parsed.hostname.startsWith(`${bucketName}.`)
      ? parsed.host
      : `${bucketName}.${parsed.host}`;
    return `${parsed.protocol}//${hostWithBucket}${basePath}/${cleanKey}`;
  }
  const cleanEndpoint = endpoint.replace(/^\/+/, "").replace(/\/+$/, "");
  return `https://${bucketName}.${cleanEndpoint}/${cleanKey}`;
}

export function signOssV1Request(options: {
  method: string;
  contentMd5?: string;
  contentType: string;
  ossDate: string;
  ossHeaders: Record<string, string>;
  canonicalResource: string;
  accessKeySecret: string;
}): string {
  const canonicalOssHeaders = Object.entries(options.ossHeaders)
    .map(([key, value]) => [key.toLowerCase(), value.trim()] as const)
    .filter(([key]) => key.startsWith("x-oss-"))
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([key, value]) => `${key}:${value}\n`)
    .join("");

  const stringToSign = [
    options.method.toUpperCase(),
    options.contentMd5 ?? "",
    options.contentType,
    options.ossDate,
    `${canonicalOssHeaders}${options.canonicalResource}`,
  ].join("\n");

  return crypto
    .createHmac("sha1", options.accessKeySecret)
    .update(stringToSign, "utf8")
    .digest("base64");
}

export async function uploadLocalPngToDingTalk(
  input: UploadLocalPngInput,
): Promise<UploadedPngMediaResult> {
  const {
    httpClient,
    nodeId,
    docKey,
    filePath,
    fileName,
    generateUuid = () => crypto.randomUUID(),
    now = () => new Date(),
  } = input;

  const docAtoken = extractDocAtoken(httpClient.session.cookies);
  if (!docAtoken) {
    throw new CliError(
      "AUTH_EXPIRED",
      "当前网页会话缺少 doc_atoken 凭据，无法上传本地 PNG 图片，请执行 dtdoc auth login 重新登录。",
      { source: httpClient.session.source, fileName },
    );
  }
  httpClient.redactor.registerSecret(docAtoken);

  let pngBytes: Buffer;
  try {
    pngBytes = fs.readFileSync(filePath);
  } catch (err) {
    throw new CliError(
      "INVALID_ARGUMENT",
      `读取本地 PNG 文件失败（${fileName}）：${err instanceof Error ? err.message : String(err)}`,
      { fileName },
    );
  }

  // Step 1: 获取临时 STS 凭据与 OSS 路由信息
  const stsUrl = `${httpClient.config.alidocsBaseUrl}/core/api/resources/1/sts_access_info`;
  const stsResponse = await httpClient.request(stsUrl, {
    method: "GET",
    headers: {
      accept: "application/json, text/plain, */*",
      "a-doc-key": docKey,
      "a-token": docAtoken,
      referer: `${httpClient.config.alidocsBaseUrl}/i/nodes/${encodeURIComponent(nodeId)}`,
    },
    includeXsrf: true,
  });
  try {
    httpClient.assertAuthenticatedResponse(stsResponse);
  } catch (err) {
    if (err instanceof CliError) {
      throw new CliError(err.errorCode, err.message, {
        ...(err.details ?? {}),
        fileName,
      });
    }
    throw err;
  }

  const stsRawText = await stsResponse.text();
  if (stsResponse.status !== 200) {
    throw new CliError(
      "PROTOCOL_ERROR",
      `获取图片上传 STS 凭据失败（HTTP ${stsResponse.status}）。`,
      {
        httpStatus: stsResponse.status,
        fileName,
        bodySnippet: httpClient.redactor.redactSnippet(stsRawText, 200),
      },
    );
  }

  let stsParsedJson: unknown;
  try {
    stsParsedJson = JSON.parse(stsRawText);
  } catch {
    throw new CliError(
      "PROTOCOL_ERROR",
      "获取图片上传 STS 凭据返回非 JSON 响应。",
      {
        httpStatus: stsResponse.status,
        fileName,
        bodySnippet: httpClient.redactor.redactSnippet(stsRawText, 200),
      },
    );
  }

  const sts = parseStsAccessInfo(
    stsParsedJson,
    stsResponse.status,
    httpClient.redactor.redactSnippet(stsRawText, 200),
    fileName,
  );

  // 立即将全部 STS 临时凭据纳入全局脱敏器
  httpClient.redactor.registerSecret(sts.accessKeyId);
  httpClient.redactor.registerSecret(sts.accessKeySecret);
  httpClient.redactor.registerSecret(sts.securityToken);

  // Step 2: Aliyun OSS V1 HMAC-SHA1 签名直传 PUT（触发钉钉回调返回 resourceId 与 resourceUrl）
  const normalizedPrefix = sts.uploadPathPrefix.replace(/^\/+/, "");
  const objectKey = `${normalizedPrefix}${generateUuid()}.png`;
  const uploadUrl = buildOssUploadTarget(sts.bucketName, sts.endpoint, objectKey);
  httpClient.redactor.registerSecret(uploadUrl);

  const ossDate = now().toUTCString();
  const callbackBase64 = Buffer.from(sts.callbackJson, "utf8").toString("base64");
  const callbackVarJson = JSON.stringify({
    "x:resource_type": "12",
    "x:sub_resource_type": "png",
    "x:a_token": docAtoken,
    "x:doc_key": docKey,
    "x:res_name": fileName,
  });
  const callbackVarBase64 = Buffer.from(callbackVarJson, "utf8").toString("base64");

  // 回调变量中包含 Base64 编码的 doc_atoken，一并注册至脱敏器防止异常回显泄露
  httpClient.redactor.registerSecret(callbackVarBase64);
  httpClient.redactor.registerSecret(callbackBase64);

  const ossHeaders: Record<string, string> = {
    "x-oss-date": ossDate,
    "x-oss-security-token": sts.securityToken,
    "x-oss-callback": callbackBase64,
    "x-oss-callback-var": callbackVarBase64,
  };
  const signature = signOssV1Request({
    method: "PUT",
    contentType: "image/png",
    ossDate,
    ossHeaders,
    canonicalResource: `/${sts.bucketName}/${objectKey}`,
    accessKeySecret: sts.accessKeySecret,
  });

  const putResponse = await httpClient.requestRaw(uploadUrl, {
    method: "PUT",
    headers: {
      "content-type": "image/png",
      ...ossHeaders,
      authorization: `OSS ${sts.accessKeyId}:${signature}`,
    },
    body: pngBytes,
  });

  const putRawText = await putResponse.text();
  if (putResponse.status < 200 || putResponse.status >= 300) {
    throw new CliError(
      "PROTOCOL_ERROR",
      `本地 PNG 上传至 OSS 失败（HTTP ${putResponse.status}）。`,
      {
        httpStatus: putResponse.status,
        fileName,
        bodySnippet: httpClient.redactor.redactSnippet(putRawText, 200),
      },
    );
  }

  let putParsedJson: unknown;
  try {
    putParsedJson = JSON.parse(putRawText);
  } catch {
    throw new CliError(
      "PROTOCOL_ERROR",
      "OSS 上传回调返回非 JSON 响应。",
      {
        httpStatus: putResponse.status,
        fileName,
        bodySnippet: httpClient.redactor.redactSnippet(putRawText, 200),
      },
    );
  }

  const putRoot = isPlainObject(putParsedJson) ? putParsedJson : undefined;
  const putData =
    putRoot && isPlainObject(putRoot.data) ? putRoot.data : putRoot;
  const resourceId = putData ? readNonEmptyString(putData, "resourceId") : undefined;
  const resourceUrl = putData ? readNonEmptyString(putData, "resourceUrl") : undefined;

  if (!resourceId || !resourceUrl) {
    throw new CliError(
      "PROTOCOL_ERROR",
      "OSS 上传回调响应缺少 resourceId 或 resourceUrl。",
      {
        httpStatus: putResponse.status,
        fileName,
        bodySnippet: httpClient.redactor.redactSnippet(putRawText, 200),
      },
    );
  }

  return { resourceId, resourceUrl };
}
