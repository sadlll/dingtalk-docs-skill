import { isPlainObject } from "../../utils/guards.js";
import type { AlidocsPackagePart, JsonMlElement } from "../types.js";
import {
  getElementAttrs,
  getElementChildren,
  isJsonMlElement,
  type AdocBuildContext,
  type OpaqueDetection,
} from "./jsonml.js";
import { FORMULA_PLUGIN_TYPE, resolveHetuPluginPart } from "./plugin-parts.js";

/**
 * 数学公式（$...$ / $$...$$ ↔ 钉钉原生 application/x-alidocs-plugin-formula 插件标签）
 * 双向转换模块。
 */

export type FormulaTagResolution =
  | { ok: true; formula: string }
  | { ok: false; opaque: OpaqueDetection };

export function tryResolveFormulaTag(
  attrs: Record<string, unknown>,
  parts: Record<string, AlidocsPackagePart> | undefined,
): FormulaTagResolution | undefined {
  if (
    attrs.tagType !== "hetu" ||
    !isPlainObject(attrs.metadata) ||
    attrs.metadata.type !== FORMULA_PLUGIN_TYPE
  ) {
    return undefined;
  }

  const resolved = resolveHetuPluginPart({
    attrs,
    parts,
    expectedPluginType: FORMULA_PLUGIN_TYPE,
    invalidOpaqueType: "formula",
    invalidOpaqueReason: "invalid_formula_part",
    missingOpaqueType: "formula",
    missingOpaqueReason: "missing_formula_part",
  });
  if (!resolved.ok) {
    return resolved;
  }

  const rawFormula =
    typeof resolved.data.formula === "string" ? resolved.data.formula : "";
  if (rawFormula.trim().length === 0) {
    return {
      ok: false,
      opaque: { type: "formula", reason: "missing_formula_part" },
    };
  }

  return { ok: true, formula: rawFormula };
}

function collectStandaloneFormula(
  children: unknown[],
  parts: Record<string, AlidocsPackagePart> | undefined,
  found: string[],
): boolean {
  for (const child of children) {
    if (typeof child === "string") {
      if (child.trim().length > 0) {
        return false;
      }
      continue;
    }
    if (!isJsonMlElement(child)) {
      continue;
    }
    const tag = child[0];
    const attrs = getElementAttrs(child);
    const subChildren = getElementChildren(child);

    if (tag === "tag") {
      const formulaResolution = tryResolveFormulaTag(attrs, parts);
      if (!formulaResolution?.ok) {
        return false;
      }
      found.push(formulaResolution.formula);
      if (found.length > 1) {
        return false;
      }
      continue;
    }
    if (tag === "span" || tag === "text") {
      if (!collectStandaloneFormula(subChildren, parts, found)) {
        return false;
      }
      continue;
    }
    return false;
  }
  return true;
}

export function extractStandaloneFormula(
  children: unknown[],
  parts: Record<string, AlidocsPackagePart> | undefined,
): string | undefined {
  const found: string[] = [];
  if (!collectStandaloneFormula(children, parts, found) || found.length !== 1) {
    return undefined;
  }
  return found[0];
}

export function formatStandaloneFormula(formula: string): string {
  const trimmed = formula.trim();
  return trimmed.includes("\n") ? `$$\n${trimmed}\n$$` : `$$${trimmed}$$`;
}

export function createFormulaTagNode(
  formula: string,
  buildContext: AdocBuildContext,
): JsonMlElement {
  const tagUuid = buildContext.generateUuid();
  const partUuid = buildContext.generateUuid();
  buildContext.pluginParts.push({
    partId: partUuid,
    partType: FORMULA_PLUGIN_TYPE,
    data: {
      formula,
    },
  });
  return [
    "tag",
    {
      tagType: "hetu",
      height: 28,
      width: 98,
      metadata: {
        id: partUuid,
        type: FORMULA_PLUGIN_TYPE,
      },
      uuid: tagUuid,
    },
    ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, ""]],
  ];
}

export function tryFindInlineFormulaEnd(input: string, openIdx: number): number {
  if (input[openIdx] !== "$") {
    return -1;
  }
  const prev = openIdx > 0 ? input[openIdx - 1] : undefined;
  const next = input[openIdx + 1];

  // 不匹配 $$、首字符为空白或紧跟在 ASCII 字母/数字/$ 后的开分隔符
  if (!next || next === "$" || /\s/.test(next)) {
    return -1;
  }
  if (prev && /[A-Za-z0-9$]/.test(prev)) {
    return -1;
  }

  let idx = openIdx + 1;
  while (idx < input.length) {
    if (input[idx] === "\\") {
      // 跳过转义字符（如 \$ 或 \\），避免把公式内的 \$ 误判为闭合符
      idx += 2;
      continue;
    }
    if (input[idx] === "$") {
      const beforeClose = input[idx - 1] ?? "";
      const afterClose = input[idx + 1];
      // 闭合 $ 之前不得为空白，之后不得紧跟 $ 或 ASCII 字母/数字（防误伤 $100-$200 / $HOME/$PATH 等）
      if (
        idx > openIdx + 1 &&
        !/\s/.test(beforeClose) &&
        (!afterClose || !/[A-Za-z0-9$]/.test(afterClose))
      ) {
        return idx;
      }
      // 遇到未转义但非法的 $ 时中止扫描，防止跨过货币/变量符号强行吞并文本
      return -1;
    }
    idx += 1;
  }

  return -1;
}

export function tryParseBlockFormula(
  lines: readonly string[],
  startIndex: number,
): { formula: string; nextIndex: number } | undefined {
  const trimmed = (lines[startIndex] ?? "").trim();
  if (!trimmed.startsWith("$$")) {
    return undefined;
  }

  // 单行独立公式段：$$ E = mc^2 $$
  if (trimmed.length >= 4 && trimmed.endsWith("$$")) {
    const inner = trimmed.slice(2, -2).trim();
    if (inner.length > 0 && !inner.includes("$$")) {
      return { formula: inner, nextIndex: startIndex + 1 };
    }
    return undefined;
  }

  const firstRemainder = trimmed.slice(2);
  if (firstRemainder.includes("$$")) {
    return undefined;
  }

  // 多行独立公式段：$$ ... $$（独立关闭行 "$$" 为 closingPrefix === "" 的特例）
  for (let j = startIndex + 1; j < lines.length; j += 1) {
    const candTrimmed = (lines[j] ?? "").trim();
    if (!candTrimmed.endsWith("$$")) {
      continue;
    }
    const closingPrefix = candTrimmed.slice(0, -2);
    if (closingPrefix.includes("$$")) {
      return undefined;
    }
    const bodyLines: string[] = [];
    if (firstRemainder.trim().length > 0) {
      bodyLines.push(firstRemainder.trimEnd());
    }
    bodyLines.push(...lines.slice(startIndex + 1, j));
    if (closingPrefix.trim().length > 0) {
      bodyLines.push(closingPrefix.trimEnd());
    }
    const formula = bodyLines.join("\n").trim();
    return formula.length > 0 ? { formula, nextIndex: j + 1 } : undefined;
  }

  return undefined;
}
