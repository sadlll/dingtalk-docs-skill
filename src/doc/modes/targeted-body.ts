import { isDeepStrictEqual } from "node:util";
import { getElementAttrs, getElementChildren, isJsonMlElement } from "../../adapters/adoc/jsonml.js";
import type { JsonMlElement, NormalizedBlock, NormalizedDocument } from "../../adapters/types.js";
import type { CollabOperationEnvelope } from "../../transport/ws-client.js";
import { isPlainObject } from "../../utils/guards.js";
import type { ExtraReadBackCheckResult } from "./shared.js";

type PartPreservation = "outsideTargets" | "all";

export function buildBlockRemovalOperations(
  document: NormalizedDocument,
  targets: readonly NormalizedBlock[],
): CollabOperationEnvelope[] {
  // 从后向前删除，避免前序操作改变后续块的索引。
  return targets.toSorted((left, right) => right.index - left.index).map((block) => ({
    targetId: document.mainPartId,
    targetType: document.rawContentType,
    value: { t: 6, p: [block.index], n: structuredClone(block.raw), v: 1, rt: "body" },
    version: 1,
  }));
}

function blockUuid(node: JsonMlElement): string | undefined {
  const { uuid } = getElementAttrs(node);
  return typeof uuid === "string" ? uuid.trim() || undefined : undefined;
}

function collectReferencedPartIds(node: JsonMlElement, ids: Set<string>): void {
  const { metadata } = getElementAttrs(node);
  if (isPlainObject(metadata) && typeof metadata.id === "string") {
    ids.add(metadata.id.trim());
  }
  for (const child of getElementChildren(node)) {
    if (isJsonMlElement(child)) {
      collectReferencedPartIds(child, ids);
    }
  }
}

function verifyPreservedPluginParts(
  preservedBlocks: readonly NormalizedBlock[],
  before: NormalizedDocument,
  after: NormalizedDocument,
  targets: readonly NormalizedBlock[],
  preserveParts: PartPreservation | undefined,
): string[] {
  const partIds = new Set<string>();
  for (const block of preservedBlocks) {
    collectReferencedPartIds(block.raw, partIds);
  }
  if (preserveParts === "all") {
    for (const id of [...Object.keys(before.parts ?? {}), ...Object.keys(after.parts ?? {})]) {
      partIds.add(id);
    }
  } else if (preserveParts === "outsideTargets") {
    const targetPartIds = new Set<string>();
    for (const target of targets) {
      collectReferencedPartIds(target.raw, targetPartIds);
    }
    for (const id of Object.keys(before.parts ?? {})) {
      if (!targetPartIds.has(id)) partIds.add(id);
    }
  }
  return [...partIds].filter((id) =>
    id !== before.mainPartId && !isDeepStrictEqual(before.parts?.[id], after.parts?.[id]),
  ).map((id) => preserveParts
    ? `既有插件 part（id=${id}）发生变更`
    : `非目标文档块引用的插件 part（id=${id}）发生变更`);
}

export function verifyTargetedBodyReadBack({
  before, after, targets, insertion, preserveParts,
}: {
  before: NormalizedDocument;
  after: NormalizedDocument;
  targets: readonly NormalizedBlock[];
  insertion?: { startIndex: number; nodes: readonly JsonMlElement[] };
  preserveParts?: PartPreservation;
}): ExtraReadBackCheckResult {
  const targetIndices = new Set(targets.map((block) => block.index));
  const preservedBlocks = before.blocks.filter((block) => !targetIndices.has(block.index));
  const preservedByIndex = new Map(preservedBlocks.map((block) => [block.index, block]));
  const remainingChildren = getElementChildren(before.body)
    .map((raw, index) => ({ raw, index }))
    .filter(({ index }) => !targetIndices.has(index));
  const readBackChildren = getElementChildren(after.body);
  const remainingReadBack = readBackChildren.slice();
  const reasons: string[] = [];

  if (insertion) {
    const { startIndex, nodes } = insertion;
    const inserted = remainingReadBack.splice(startIndex, nodes.length);
    if (!isDeepStrictEqual(inserted, nodes)) {
      reasons.push(`回读索引 ${startIndex} 处的原始 JSONML 或顺序不匹配`);
    }
  }
  if (remainingReadBack.length !== remainingChildren.length) {
    const expectedCount = remainingChildren.length + (insertion?.nodes.length ?? 0);
    reasons.push(`回读文档顶层节点数量不匹配：预期 ${expectedCount} 个，实际 ${readBackChildren.length} 个`);
  }

  // 无原始 UUID 的保留节点可能因位置变化而获得不同的回退标识。
  let preservedMatchedCount = 0;
  for (const [position, { raw, index }] of remainingChildren.entries()) {
    const block = preservedByIndex.get(index);
    if (!isDeepStrictEqual(remainingReadBack[position], raw)) {
      const label = block ? `非目标文档块 uuid=${block.blockId}` : `非目标节点 index=${index}`;
      reasons.push(`${label} 的原始 JSONML 或位置发生变更`);
    } else if (block) {
      preservedMatchedCount += 1;
    }
  }

  const addedUuids = new Set(insertion?.nodes.map(blockUuid));
  const readBackUuids = new Set(after.blocks.map((block) => blockUuid(block.raw)));
  for (const block of targets) {
    const uuid = blockUuid(block.raw);
    if (uuid && !addedUuids.has(uuid) && readBackUuids.has(uuid)) {
      reasons.push(`旧目标块 uuid=${uuid} 仍存在于回读文档中`);
    }
  }
  reasons.push(...verifyPreservedPluginParts(preservedBlocks, before, after, targets, preserveParts));

  return {
    reasons,
    extraCheckedBlockIds: preservedBlocks.map((block) => block.blockId),
    extraMatchedBlockCount: preservedMatchedCount,
  };
}
