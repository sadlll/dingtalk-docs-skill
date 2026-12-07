import { isPlainObject } from "../../utils/guards.js";
import type { AlidocsPackagePart } from "../types.js";
import {
  hasCommentAnchorAttr,
  hasFootnoteRefAttr,
  type OpaqueDetection,
} from "./jsonml.js";

/**
 * 同文档包 Hetu 插件 part 共享解析与锚点保护：
 * 统一校验评论锚点、脚注引用、metadata.id 查表及 part.type 一致性，
 * 供公式（formula）与文本绘图（text-diagram）模块复用。
 */

export const TEXT_DIAGRAM_PLUGIN_TYPE =
  "application/x-alidocs-plugin-text-diagram";
export const FORMULA_PLUGIN_TYPE = "application/x-alidocs-plugin-formula";
export const WHITEBOARD_PLUGIN_TYPE = "application/x-alidocs-plugin-draw";

export interface ResolveHetuPluginPartOptions {
  attrs: Record<string, unknown>;
  parts: Record<string, AlidocsPackagePart> | undefined;
  expectedPluginType: string;
  invalidOpaqueType: string;
  invalidOpaqueReason: string;
  missingOpaqueType: string;
  missingOpaqueReason: string;
}

export type ResolvedHetuPluginPart =
  | {
      ok: true;
      partId: string;
      part: AlidocsPackagePart;
      data: Record<string, unknown>;
    }
  | {
      ok: false;
      opaque: OpaqueDetection;
    };

export function resolveHetuPluginPart(
  options: ResolveHetuPluginPartOptions,
): ResolvedHetuPluginPart {
  const {
    attrs,
    parts,
    expectedPluginType,
    invalidOpaqueType,
    invalidOpaqueReason,
    missingOpaqueType,
    missingOpaqueReason,
  } = options;

  if (hasCommentAnchorAttr(attrs)) {
    return {
      ok: false,
      opaque: { type: "comment", reason: "comment_anchor" },
    };
  }
  if (hasFootnoteRefAttr(attrs)) {
    return {
      ok: false,
      opaque: { type: "footnote", reason: "footnote_ref" },
    };
  }

  const metadata = isPlainObject(attrs.metadata) ? attrs.metadata : undefined;
  const partId =
    metadata && typeof metadata.id === "string" ? metadata.id.trim() : "";
  const part = partId ? parts?.[partId] : undefined;

  if (
    part &&
    typeof part.type === "string" &&
    part.type.length > 0 &&
    part.type !== expectedPluginType
  ) {
    return {
      ok: false,
      opaque: { type: invalidOpaqueType, reason: invalidOpaqueReason },
    };
  }

  if (!part || !isPlainObject(part.data)) {
    return {
      ok: false,
      opaque: { type: missingOpaqueType, reason: missingOpaqueReason },
    };
  }

  return {
    ok: true,
    partId,
    part,
    data: part.data,
  };
}
