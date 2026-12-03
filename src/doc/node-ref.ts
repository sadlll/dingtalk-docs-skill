import { CliError } from "../cli/errors.js";

/**
 * 文档节点（Document Node）引用解析：
 * 同时支持完整 `alidocs.dingtalk.com/i/nodes/<nodeId>` 链接（含查询参数与锚点，兼容知识库与个人文档空间）
 * 以及纯 `nodeId`，对无效输入统一抛出 INVALID_NODE_REF。
 */

const NODE_ID_PATTERN = /^[A-Za-z0-9_-]{4,128}$/;
const NODE_URL_PATH_PATTERN = /^\/i\/nodes\/([A-Za-z0-9_-]{4,128})\/?$/;
const ALLOWED_NODE_HOSTS = new Set(["alidocs.dingtalk.com"]);

export interface ParsedNodeRef {
  nodeId: string;
  source: "url" | "nodeId";
  canonicalUrl: string;
}

export function parseNodeRef(rawRef: string | undefined): ParsedNodeRef {
  const trimmed = (rawRef ?? "").trim();
  if (!trimmed) {
    throw new CliError(
      "INVALID_NODE_REF",
      "文档节点引用不能为空，请提供 alidocs.dingtalk.com/i/nodes/<nodeId> 链接或有效的 nodeId。",
    );
  }

  const looksLikeUrl =
    /^https?:\/\//i.test(trimmed) ||
    trimmed.includes("://") ||
    trimmed.includes("/") ||
    trimmed.includes("?") ||
    trimmed.includes("#");

  if (looksLikeUrl) {
    const candidate = /^https?:\/\//i.test(trimmed)
      ? trimmed
      : trimmed.startsWith("alidocs.dingtalk.com/")
        ? `https://${trimmed}`
        : trimmed;

    let parsed: URL;
    try {
      parsed = new URL(candidate);
    } catch {
      throw new CliError(
        "INVALID_NODE_REF",
        "无效的文档节点链接或 nodeId，请提供 alidocs.dingtalk.com/i/nodes/<nodeId> 格式链接或合法 nodeId。",
        { input: trimmed },
      );
    }

    if (
      (parsed.protocol !== "https:" && parsed.protocol !== "http:") ||
      !ALLOWED_NODE_HOSTS.has(parsed.hostname.toLowerCase())
    ) {
      throw new CliError(
        "INVALID_NODE_REF",
        `不支持的文档域名：${parsed.hostname || "(空)"}，仅支持 alidocs.dingtalk.com/i/nodes/<nodeId>。`,
        { host: parsed.hostname },
      );
    }

    const match = NODE_URL_PATH_PATTERN.exec(parsed.pathname);
    if (!match?.[1]) {
      throw new CliError(
        "INVALID_NODE_REF",
        `文档链接路径必须为 /i/nodes/<nodeId>，实际为：${parsed.pathname}`,
        { pathname: parsed.pathname },
      );
    }

    const nodeId = match[1];
    return {
      nodeId,
      source: "url",
      canonicalUrl: `https://alidocs.dingtalk.com/i/nodes/${nodeId}`,
    };
  }

  if (!NODE_ID_PATTERN.test(trimmed)) {
    throw new CliError(
      "INVALID_NODE_REF",
      "无效的 nodeId：仅允许 4–128 位字母、数字、下划线或连字符。",
      { input: trimmed },
    );
  }

  return {
    nodeId: trimmed,
    source: "nodeId",
    canonicalUrl: `https://alidocs.dingtalk.com/i/nodes/${trimmed}`,
  };
}
