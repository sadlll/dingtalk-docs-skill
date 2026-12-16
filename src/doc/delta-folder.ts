import {
  applyTextSpanDelta,
  applyTextSpanMarkDelta,
  isTextSpan,
  type InlineTextMark,
} from "../adapters/adoc/inline-text.js";
import type {
  AlidocsPackagePart,
  JsonMlElement,
  RawDeltaEntry,
} from "../adapters/types.js";
import { CliError } from "../cli/errors.js";
import { isPlainObject } from "../utils/guards.js";

/**
 * 协同增量（Delta）折叠与权威修订版本（Revision）计算：
 * 支持将 POST /api/document/data 的 deltas.list 与 GET /api/collab/v2/getDeltasWithVersion
 * 的未合并增量按 version 去重并升序折叠到 JSONML body 树与同文档包插件 parts 映射上。
 *
 * 支持的核心主文档操作码（rt === "body"）：
 * - t=0: 在文本 span 内按偏移与长度添加/覆盖样式标记（o + l + m）
 * - t=1: 插入节点（n）或按偏移插入文本（o + txt）
 * - t=2: 在文本 span 内按偏移和样式插入文本
 * - t=4: 将节点从源路径（p）移动到目标路径（np）
 * - t=5: 在文本 span 内按偏移与长度精确移除样式标记（o + l + m）
 * - t=6: 删除节点
 * - t=7: 删除文本字符（o + txt）
 * - t=9: 更新/移除节点属性（pr / ppr）
 *
 * 支持的同文档包非主插件部件操作（targetId !== mainPartId）：
 * - init_we_plugin: 初始化插件部件 parts[targetId]
 * - set_data: 合并更新插件部件 parts[targetId].data
 */

export interface DeltaOperationValue {
  t: number;
  p?: number[];
  np?: number[];
  n?: unknown;
  o?: number;
  l?: number;
  txt?: string;
  m?: InlineTextMark;
  ms?: InlineTextMark[];
  pr?: Record<string, unknown>;
  ppr?: Record<string, unknown>;
  v?: number;
  rt?: string;
}

export interface InitWePluginOperationValue {
  type: "init_we_plugin";
  payload: {
    id: string;
    type: string;
    version: number;
    data: Record<string, unknown>;
    [key: string]: unknown;
  };
}

export interface SetDataPluginOperationValue {
  type: "set_data";
  payload: {
    data: Record<string, unknown>;
    prevData?: Record<string, unknown>;
    [key: string]: unknown;
  };
}

export type PluginDeltaOperationValue =
  | InitWePluginOperationValue
  | SetDataPluginOperationValue;

export type AnyDeltaOperationValue =
  | DeltaOperationValue
  | PluginDeltaOperationValue;

export interface DeltaOperationEnvelope {
  targetId?: string;
  targetType?: string;
  value?: AnyDeltaOperationValue;
  version?: number;
  groupKey?: string;
}

export interface FoldDeltasInput {
  body: JsonMlElement;
  baseVersion: number;
  mainPartId: string;
  /** 文档包 checkpoint 中的完整部件映射（含主文档与已存在的插件 part） */
  parts?: Record<string, AlidocsPackagePart>;
  inlineDeltas?: readonly RawDeltaEntry[];
  remoteDeltas?: readonly RawDeltaEntry[];
}

export interface FoldDeltasResult {
  body: JsonMlElement;
  /** 折叠全部未合并增量（含 init_we_plugin / set_data）后的完整部件映射 */
  parts: Record<string, AlidocsPackagePart>;
  revision: number;
  appliedDeltaCount: number;
}

function deepClone<T>(value: T): T {
  return structuredClone(value);
}

function isElement(value: unknown): value is JsonMlElement {
  return Array.isArray(value) && typeof value[0] === "string";
}

function getChildrenStart(element: JsonMlElement): number {
  return isPlainObject(element[1]) ? 2 : 1;
}

function resolveElementAtPath(
  root: JsonMlElement,
  path: readonly number[],
): JsonMlElement | undefined {
  let current: unknown = root;
  for (const childIdx of path) {
    if (!isElement(current)) {
      return undefined;
    }
    const rawIdx = getChildrenStart(current) + childIdx;
    if (rawIdx < getChildrenStart(current) || rawIdx >= current.length) {
      return undefined;
    }
    current = current[rawIdx];
  }
  return isElement(current) ? current : undefined;
}

function resolveParentAndRawIndex(
  root: JsonMlElement,
  path: readonly number[],
): { parent: JsonMlElement; rawIndex: number; childrenStart: number } | undefined {
  if (path.length === 0) {
    return undefined;
  }
  const parent = resolveElementAtPath(root, path.slice(0, -1));
  if (!parent) {
    return undefined;
  }
  const childIdx = path[path.length - 1];
  if (typeof childIdx !== "number" || !Number.isInteger(childIdx) || childIdx < 0) {
    return undefined;
  }
  const childrenStart = getChildrenStart(parent);
  return {
    parent,
    rawIndex: childrenStart + childIdx,
    childrenStart,
  };
}

function deleteTextAtOffset(source: string, offset: number, txt: string): string {
  if (offset < 0 || offset > source.length || txt.length === 0) {
    return source;
  }
  const deleteLen = txt.length;
  return source.slice(0, offset) + source.slice(offset + deleteLen);
}

function insertTextAtOffset(source: string, offset: number, txt: string): string {
  const clamped = Math.max(0, Math.min(offset, source.length));
  return source.slice(0, clamped) + txt + source.slice(clamped);
}

function applySingleOperation(
  root: JsonMlElement,
  opValue: DeltaOperationValue,
): void {
  if (opValue.rt && opValue.rt !== "body") {
    return;
  }

  const opPath = Array.isArray(opValue.p) ? opValue.p : [];

  switch (opValue.t) {
    case 0:
    case 5: {
      const target = resolveElementAtPath(root, opPath);
      if (
        isTextSpan(target) &&
        typeof opValue.o === "number" &&
        typeof opValue.l === "number" &&
        isPlainObject(opValue.m) &&
        typeof opValue.m.t === "string" &&
        isPlainObject(opValue.m.d)
      ) {
        applyTextSpanMarkDelta(target, opValue.t, opValue.o, opValue.l, opValue.m);
      }
      return;
    }

    case 1: {
      // 插入节点（规范形式：n 存在）
      if (opValue.n !== undefined) {
        const located = resolveParentAndRawIndex(root, opPath);
        if (!located) {
          return;
        }
        const insertAt = Math.max(
          located.childrenStart,
          Math.min(located.rawIndex, located.parent.length),
        );
        located.parent.splice(insertAt, 0, deepClone(opValue.n));
        return;
      }

      // 兼容文本插入形态（o + txt）
      if (typeof opValue.o === "number" && typeof opValue.txt === "string") {
        const located = resolveParentAndRawIndex(root, opPath);
        if (!located || located.rawIndex >= located.parent.length) {
          return;
        }
        const target = located.parent[located.rawIndex];
        if (typeof target === "string") {
          located.parent[located.rawIndex] = insertTextAtOffset(
            target,
            opValue.o,
            opValue.txt,
          );
        } else if (isElement(target)) {
          const textIdx = getChildrenStart(target);
          if (typeof target[textIdx] === "string") {
            target[textIdx] = insertTextAtOffset(
              target[textIdx] as string,
              opValue.o,
              opValue.txt,
            );
          }
        }
      }
      return;
    }

    case 2: {
      const target = resolveElementAtPath(root, opPath);
      if (
        isTextSpan(target) && typeof opValue.o === "number" && typeof opValue.txt === "string" &&
        Array.isArray(opValue.ms) && opValue.ms.every((mark) => isPlainObject(mark) && typeof mark.t === "string" && isPlainObject(mark.d))
      ) {
        applyTextSpanDelta(target, 2, opValue.o, opValue.txt, opValue.ms);
      }
      return;
    }

    case 4: {
      // 移动节点（p -> np）：先从源路径摘除，再按目标路径插入；若目标路径无效则回滚
      const targetPath = Array.isArray(opValue.np) ? opValue.np : undefined;
      if (!targetPath || opPath.length === 0 || targetPath.length === 0) {
        return;
      }
      if (
        opPath.length <= targetPath.length &&
        opPath.every((segment, index) => targetPath[index] === segment)
      ) {
        return;
      }
      const source = resolveParentAndRawIndex(root, opPath);
      if (
        !source ||
        source.rawIndex < source.childrenStart ||
        source.rawIndex >= source.parent.length
      ) {
        return;
      }
      const [moved] = source.parent.splice(source.rawIndex, 1);
      const destination = resolveParentAndRawIndex(root, targetPath);
      if (!destination) {
        source.parent.splice(source.rawIndex, 0, moved);
        return;
      }
      const insertAt = Math.max(
        destination.childrenStart,
        Math.min(destination.rawIndex, destination.parent.length),
      );
      destination.parent.splice(insertAt, 0, moved);
      return;
    }

    case 6: {
      // 删除节点
      const located = resolveParentAndRawIndex(root, opPath);
      if (!located) {
        return;
      }
      if (
        located.rawIndex >= located.childrenStart &&
        located.rawIndex < located.parent.length
      ) {
        located.parent.splice(located.rawIndex, 1);
      }
      return;
    }

    case 7: {
      // 删除文本字符
      if (typeof opValue.o !== "number" || typeof opValue.txt !== "string") {
        return;
      }
      const textSpan = resolveElementAtPath(root, opPath);
      if (isTextSpan(textSpan) && Array.isArray(opValue.ms)) {
        applyTextSpanDelta(textSpan, 7, opValue.o, opValue.txt, []);
        return;
      }
      const located = resolveParentAndRawIndex(root, opPath);
      if (!located || located.rawIndex >= located.parent.length) {
        return;
      }
      const target = located.parent[located.rawIndex];
      if (typeof target === "string") {
        located.parent[located.rawIndex] = deleteTextAtOffset(
          target,
          opValue.o,
          opValue.txt,
        );
      } else if (isElement(target)) {
        const textIdx = getChildrenStart(target);
        if (typeof target[textIdx] === "string") {
          target[textIdx] = deleteTextAtOffset(
            target[textIdx] as string,
            opValue.o,
            opValue.txt,
          );
        }
      }
      return;
    }

    case 9: {
      // 更新/移除节点属性
      const target = resolveElementAtPath(root, opPath);
      if (!target) {
        return;
      }
      if (!isPlainObject(target[1])) {
        target.splice(1, 0, {});
      }
      const attrs = target[1] as Record<string, unknown>;
      const nextProps = isPlainObject(opValue.pr) ? opValue.pr : {};
      const prevProps = isPlainObject(opValue.ppr) ? opValue.ppr : {};

      // 钉钉表格单元格等属性更新将属性包裹在 pr.data / ppr.data 中，服务端压缩后展平至节点 attrs
      if (isPlainObject(nextProps.data) || isPlainObject(prevProps.data)) {
        const nextData = isPlainObject(nextProps.data) ? nextProps.data : {};
        const prevData = isPlainObject(prevProps.data) ? prevProps.data : {};
        for (const prevKey of Object.keys(prevData)) {
          if (!(prevKey in nextData)) {
            delete attrs[prevKey];
          }
        }
        for (const [key, value] of Object.entries(nextData)) {
          if (value === undefined) {
            delete attrs[key];
          } else {
            attrs[key] = deepClone(value);
          }
        }
        return;
      }

      // 若属性出现在 ppr 但未出现在 pr，视为属性移除
      for (const prevKey of Object.keys(prevProps)) {
        if (!(prevKey in nextProps)) {
          delete attrs[prevKey];
        }
      }

      for (const [key, value] of Object.entries(nextProps)) {
        if (value === null || value === undefined) {
          delete attrs[key];
        } else {
          attrs[key] = deepClone(value);
        }
      }
      return;
    }

    default:
      return;
  }
}

function parseDeltaOperations(
  rawOperations: unknown,
  deltaVersion: number,
): DeltaOperationEnvelope[] {
  if (Array.isArray(rawOperations)) {
    return rawOperations as DeltaOperationEnvelope[];
  }
  if (typeof rawOperations === "string") {
    if (rawOperations.trim().length === 0) {
      return [];
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawOperations) as unknown;
    } catch (err) {
      throw new CliError(
        "PROTOCOL_ERROR",
        `协同增量（version=${deltaVersion}）的 operations 字段不是合法 JSON，拒绝返回过期的文档内容。`,
        {
          deltaVersion,
          reason: err instanceof Error ? err.message : String(err),
        },
      );
    }
    if (!Array.isArray(parsed)) {
      throw new CliError(
        "PROTOCOL_ERROR",
        `协同增量（version=${deltaVersion}）的 operations 字段格式无效，预期为 JSON 操作数组。`,
        { deltaVersion },
      );
    }
    return parsed as DeltaOperationEnvelope[];
  }
  if (rawOperations === undefined || rawOperations === null) {
    return [];
  }
  throw new CliError(
    "PROTOCOL_ERROR",
    `协同增量（version=${deltaVersion}）的 operations 字段类型无效，预期为 JSON 字符串或操作数组。`,
    { deltaVersion },
  );
}

function isBodyDeltaOperationValue(
  value: unknown,
): value is DeltaOperationValue {
  return isPlainObject(value) && typeof value.t === "number";
}

function applyPluginOperation(
  parts: Record<string, AlidocsPackagePart>,
  targetId: string,
  targetType: string | undefined,
  opValue: unknown,
): void {
  if (!isPlainObject(opValue) || typeof opValue.type !== "string") {
    return;
  }

  if (opValue.type === "init_we_plugin" && isPlainObject(opValue.payload)) {
    const clonedPayload = deepClone(opValue.payload) as AlidocsPackagePart;
    if (typeof clonedPayload.id !== "string" || clonedPayload.id.length === 0) {
      clonedPayload.id = targetId;
    }
    if (
      (typeof clonedPayload.type !== "string" || clonedPayload.type.length === 0) &&
      targetType
    ) {
      clonedPayload.type = targetType;
    }
    parts[targetId] = clonedPayload;
    return;
  }

  if (
    opValue.type === "set_data" &&
    isPlainObject(opValue.payload) &&
    isPlainObject(opValue.payload.data)
  ) {
    const existing = parts[targetId] ?? {
      id: targetId,
      ...(targetType ? { type: targetType } : {}),
      version: 1,
      data: {},
    };
    const prevData = isPlainObject(existing.data) ? existing.data : {};
    existing.data = {
      ...prevData,
      ...deepClone(opValue.payload.data),
    };
    parts[targetId] = existing;
  }
}

export function foldDocumentDeltas(input: FoldDeltasInput): FoldDeltasResult {
  const clonedBody = deepClone(input.body);
  const clonedParts: Record<string, AlidocsPackagePart> = input.parts
    ? deepClone(input.parts)
    : {};
  const byVersion = new Map<number, RawDeltaEntry>();

  for (const delta of input.inlineDeltas ?? []) {
    if (
      typeof delta?.version === "number" &&
      Number.isFinite(delta.version) &&
      delta.version > input.baseVersion
    ) {
      byVersion.set(delta.version, delta);
    }
  }
  for (const delta of input.remoteDeltas ?? []) {
    if (
      typeof delta?.version === "number" &&
      Number.isFinite(delta.version) &&
      delta.version > input.baseVersion
    ) {
      byVersion.set(delta.version, delta);
    }
  }

  const ordered = [...byVersion.values()].sort((a, b) => a.version - b.version);

  for (const delta of ordered) {
    const envelopes = parseDeltaOperations(delta.operations, delta.version);
    for (const envelope of envelopes) {
      if (envelope?.targetId && envelope.targetId !== input.mainPartId) {
        applyPluginOperation(
          clonedParts,
          envelope.targetId,
          envelope.targetType,
          envelope.value,
        );
        continue;
      }
      if (isBodyDeltaOperationValue(envelope?.value)) {
        applySingleOperation(clonedBody, envelope.value);
      }
    }
  }

  const mainPart = clonedParts[input.mainPartId];
  if (mainPart && isPlainObject(mainPart.data)) {
    mainPart.data.body = clonedBody;
  }

  const revision = ordered.reduce(
    (max, item) => Math.max(max, item.version),
    input.baseVersion,
  );

  return {
    body: clonedBody,
    parts: clonedParts,
    revision,
    appliedDeltaCount: ordered.length,
  };
}
