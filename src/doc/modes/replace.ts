import { normalizeAdocBody } from "../../adapters/adoc/index.js";
import { markdownToAdocBlocks } from "../../adapters/adoc/markdown-to-jsonml.js";
import type { NormalizedBlock } from "../../adapters/types.js";
import { CliError } from "../../cli/errors.js";
import type { CollabOperationEnvelope } from "../../transport/ws-client.js";
import type {
  UpdateModeHandler,
  UpdatePlan,
  UpdatePlanContext,
} from "../update-pipeline.js";
import { toBlockPreview } from "../update-pipeline.js";

/**
 * 局部精准替换更新模式（--mode replace）：
 * 通过 --block-id 或 --match 精准定位单个目标文档块，
 * 生成最小精确 OT 增量序列：t=6（删除目标索引处的旧块）+ t=1（在原索引起依次插入 1..N 个替换块），
 * 严格保护所有非目标普通块与保留块（Opaque Block）100% 原样无损。
 */

type ReplaceLocator =
  | { kind: "blockId"; value: string }
  | { kind: "match"; value: string };

function parseReplaceLocator(
  blockId: string | undefined,
  match: string | undefined,
): ReplaceLocator {
  const hasBlockId = blockId !== undefined;
  const hasMatch = match !== undefined;

  if (!hasBlockId && !hasMatch) {
    throw new CliError(
      "INVALID_ARGUMENT",
      "replace 模式必须指定单个目标块定位方式：请传入 --block-id <id> 或 --match <text>（二选一）。",
    );
  }
  if (hasBlockId && hasMatch) {
    throw new CliError(
      "INVALID_ARGUMENT",
      "参数 --block-id 与 --match 不能同时传入，请仅指定其中一种目标块定位方式。",
    );
  }
  if (hasBlockId) {
    const trimmed = blockId.trim();
    if (trimmed.length === 0) {
      throw new CliError(
        "INVALID_ARGUMENT",
        "参数 --block-id 不能为空，请提供有效的块标识（uuid）。",
      );
    }
    return { kind: "blockId", value: trimmed };
  }

  const trimmedMatch = (match ?? "").trim();
  if (trimmedMatch.length === 0) {
    throw new CliError(
      "INVALID_ARGUMENT",
      "参数 --match 不能为空，请提供非空的纯文本匹配内容。",
    );
  }
  return { kind: "match", value: trimmedMatch };
}

function resolveTargetByBlockId(
  blocks: readonly NormalizedBlock[],
  blockId: string,
  nodeId: string,
): NormalizedBlock {
  const found = blocks.find((blk) => blk.blockId === blockId);
  if (!found) {
    throw new CliError(
      "TARGET_NOT_FOUND",
      `未找到指定的目标文档块（blockId=${blockId}）。请先执行 dtdoc doc read --with-ids 确认最新块标识。`,
      {
        locator: "blockId",
        blockId,
        nodeId,
      },
    );
  }
  return found;
}

const TEXT_PREVIEW_MAX_LEN = 80;

function buildTextPreview(text: string): string {
  const normalized = text.replace(/\r?\n+/g, " ").trim();
  if (normalized.length <= TEXT_PREVIEW_MAX_LEN) {
    return normalized;
  }
  return `${normalized.slice(0, TEXT_PREVIEW_MAX_LEN)}...`;
}

function resolveTargetByMatch(
  blocks: readonly NormalizedBlock[],
  needle: string,
  nodeId: string,
): NormalizedBlock {
  // --match 仅检索非保留块（可编辑块），避免意外命中并覆盖保留块（表格/图片/白板/评论挂载块等）
  const editableMatches = blocks.filter(
    (blk) => !blk.opaque && blk.text.includes(needle),
  );

  if (editableMatches.length === 0) {
    const opaqueHits = blocks.filter(
      (blk) => blk.opaque && blk.text.includes(needle),
    );
    const hint =
      opaqueHits.length > 0
        ? `（检测到 ${opaqueHits.length} 个保留块包含该文本，--match 默认跳过保留块以避免误覆盖；若确认需要替换请使用 --block-id 指定块标识：${opaqueHits.map((b) => b.blockId).join(", ")}）`
        : "请先执行 dtdoc doc read --with-ids 确认最新文档内容。";

    throw new CliError(
      "TARGET_NOT_FOUND",
      `未在可编辑文档块中找到匹配文本 "${needle}" 的目标块。${hint}`,
      {
        locator: "match",
        match: needle,
        nodeId,
        ...(opaqueHits.length > 0
          ? {
              skippedOpaqueCandidates: opaqueHits.map((blk) => ({
                index: blk.index,
                blockId: blk.blockId,
                type: blk.type,
              })),
            }
          : {}),
      },
    );
  }

  if (editableMatches.length > 1) {
    const candidates = editableMatches.map((blk) => ({
      index: blk.index,
      blockId: blk.blockId,
      type: blk.type,
      textPreview: buildTextPreview(blk.text),
    }));
    throw new CliError(
      "AMBIGUOUS_MATCH",
      `文本 "${needle}" 命中了 ${editableMatches.length} 个文档块，禁止猜测替换。请改用更精确的 --match 文本，或使用 --block-id 指定候选块之一：${candidates.map((c) => c.blockId).join(", ")}`,
      {
        locator: "match",
        match: needle,
        nodeId,
        matchCount: editableMatches.length,
        candidates,
      },
    );
  }

  return editableMatches[0]!;
}

export const replaceUpdateModeHandler: UpdateModeHandler = {
  mode: "replace",

  plan(context: UpdatePlanContext): UpdatePlan {
    const { nodeId, current, markdownContent, blockId, match, generateUuid } =
      context;

    const locator = parseReplaceLocator(blockId, match);

    if (markdownContent.trim().length === 0) {
      throw new CliError(
        "INVALID_ARGUMENT",
        "replace 模式的替换内容不能为空，请提供非空的 Markdown 内容。",
      );
    }

    const targetBlock =
      locator.kind === "blockId"
        ? resolveTargetByBlockId(current.document.blocks, locator.value, nodeId)
        : resolveTargetByMatch(current.document.blocks, locator.value, nodeId);

    const newNodes = markdownToAdocBlocks(markdownContent, { generateUuid });
    if (newNodes.length === 0) {
      throw new CliError(
        "INVALID_ARGUMENT",
        "未能从输入内容解析出任何可替换的文字文档块，请检查 Markdown 内容。",
      );
    }
    const normalizedNew = normalizeAdocBody(["root", { sectPr: {} }, ...newNodes], {
      mainPartId: current.document.mainPartId,
      rawContentType: current.document.rawContentType,
    });

    const targetIndex = targetBlock.index;

    const deleteOp: CollabOperationEnvelope = {
      targetId: current.document.mainPartId,
      targetType: current.document.rawContentType,
      value: {
        t: 6,
        p: [targetIndex],
        n: structuredClone(targetBlock.raw),
        v: 1,
        rt: "body",
      },
      version: 1,
    };

    const insertOps: CollabOperationEnvelope[] = newNodes.map((node, i) => ({
      targetId: current.document.mainPartId,
      targetType: current.document.rawContentType,
      value: {
        t: 1,
        p: [targetIndex + i],
        n: node,
        v: 1,
        rt: "body",
      },
      version: 1,
    }));

    const operations: CollabOperationEnvelope[] = [deleteOp, ...insertOps];
    const targetPreview = toBlockPreview(targetBlock);
    const addedBlocks = normalizedNew.blocks.map((blk, i) =>
      toBlockPreview(blk, targetIndex + i),
    );
    const nonTargetBlocks = current.document.blocks.filter(
      (blk) => blk.index !== targetIndex,
    );
    const preservedOpaqueBlocks = nonTargetBlocks.filter((blk) => blk.opaque);

    const riskSummary = targetBlock.opaque
      ? {
          level: "high" as const,
          affectsOpaqueBlocks: true,
          affectedOpaqueBlocks: [
            { blockId: targetBlock.blockId, type: targetBlock.type },
          ],
          summary: `目标块索引 ${targetIndex}（blockId=${targetBlock.blockId}，type=${targetBlock.type}）属于保留块（Opaque Block），替换将移除该保留块并插入 ${addedBlocks.length} 个新块；其余 ${nonTargetBlocks.length} 个非目标块（含 ${preservedOpaqueBlocks.length} 个保留块）保持 100% 原样无损。`,
        }
      : {
          level: "low" as const,
          affectsOpaqueBlocks: false,
          affectedOpaqueBlocks: [],
          summary: `仅精准替换索引 ${targetIndex}（blockId=${targetBlock.blockId}）的单个文档块为 ${addedBlocks.length} 个新块，文档内其余 ${nonTargetBlocks.length} 个非目标块（含 ${preservedOpaqueBlocks.length} 个保留块）保持 100% 原样无损。`,
        };

    return {
      mode: "replace",
      operations,
      targetBlocks: [targetPreview],
      removedBlocks: [targetPreview],
      addedBlocks,
      riskSummary,
      verifyReadBack(readBack) {
        const readBackById = new Map(
          readBack.document.blocks.map((blk) => [blk.blockId, blk]),
        );
        const reasons: string[] = [];
        const addedIdSet = new Set(addedBlocks.map((b) => b.blockId));

        // 1. 确认旧目标块已被替换移除
        if (!addedIdSet.has(targetBlock.blockId) && readBackById.has(targetBlock.blockId)) {
          reasons.push(`旧目标块 uuid=${targetBlock.blockId} 仍存在于回读文档中`);
        }

        // 2. 校验每个新替换块的 uuid、类型、文本与顺序
        let matchedBlockCount = 0;
        let prevNewIndex = -1;
        let firstNewIndex: number | undefined;
        let lastNewIndex: number | undefined;

        for (const expected of addedBlocks) {
          const found = readBackById.get(expected.blockId);
          if (!found) {
            reasons.push(`未在回读文档中找到替换后的新块 uuid=${expected.blockId}`);
            continue;
          }
          if (found.text !== expected.text) {
            reasons.push(
              `替换新块 uuid=${expected.blockId} 文本内容不匹配（预期 "${expected.text}"，实际 "${found.text}"）`,
            );
            continue;
          }
          if (found.type !== expected.type) {
            reasons.push(
              `替换新块 uuid=${expected.blockId} 类型不匹配（预期 ${expected.type}，实际 ${found.type}）`,
            );
            continue;
          }
          if (found.index <= prevNewIndex) {
            reasons.push(`替换新块 uuid=${expected.blockId} 顺序与预期不一致`);
            continue;
          }
          prevNewIndex = found.index;
          if (firstNewIndex === undefined) {
            firstNewIndex = found.index;
          }
          lastNewIndex = found.index;
          matchedBlockCount += 1;
        }

        // 3. 校验所有非目标块（尤其是前后所有保留块）的 blockId、原始 JSONML 与相对顺序 100% 无损
        let prevNonTargetIndex = -1;
        for (const preserved of nonTargetBlocks) {
          const found = readBackById.get(preserved.blockId);
          if (!found) {
            reasons.push(
              `非目标${preserved.opaque ? "保留块" : "文档块"} uuid=${preserved.blockId}（type=${preserved.type}）在回读文档中丢失`,
            );
            continue;
          }
          if (JSON.stringify(found.raw) !== JSON.stringify(preserved.raw)) {
            reasons.push(
              `非目标${preserved.opaque ? "保留块" : "文档块"} uuid=${preserved.blockId}（type=${preserved.type}）原始 JSONML 发生意外变更`,
            );
            continue;
          }
          if (found.index <= prevNonTargetIndex) {
            reasons.push(
              `非目标${preserved.opaque ? "保留块" : "文档块"} uuid=${preserved.blockId} 相对顺序发生偏移`,
            );
            continue;
          }
          if (
            preserved.index < targetIndex &&
            firstNewIndex !== undefined &&
            found.index >= firstNewIndex
          ) {
            reasons.push(
              `目标块之前的非目标块 uuid=${preserved.blockId} 位置越界至替换区域之后`,
            );
            continue;
          }
          if (
            preserved.index > targetIndex &&
            lastNewIndex !== undefined &&
            found.index <= lastNewIndex
          ) {
            reasons.push(
              `目标块之后的非目标块 uuid=${preserved.blockId} 位置越界至替换区域之前`,
            );
            continue;
          }
          prevNonTargetIndex = found.index;
          matchedBlockCount += 1;
        }

        const checkedBlockIds = [
          ...addedBlocks.map((b) => b.blockId),
          ...nonTargetBlocks.map((b) => b.blockId),
        ];

        return {
          ok: reasons.length === 0 && matchedBlockCount === checkedBlockIds.length,
          checkedBlockIds,
          matchedBlockCount,
          reasons,
        };
      },
      extraData: {
        locator: locator.kind,
        targetIndex,
        preservedBlockCount: nonTargetBlocks.length,
        preservedOpaqueBlockCount: preservedOpaqueBlocks.length,
      },
    };
  },
};

export const replaceModeHandler: UpdateModeHandler = replaceUpdateModeHandler;
