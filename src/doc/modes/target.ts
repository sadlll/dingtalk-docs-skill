import type { NormalizedBlock } from "../../adapters/types.js";
import { CliError } from "../../cli/errors.js";

type MatchLocator = { kind: "match"; value: string };
type SingleBlockLocator = { kind: "blockId"; value: string } | MatchLocator;

export interface BlockRangeLocator {
  kind: "range";
  startBlockId: string;
  endBlockId: string;
}

interface BlockIdsLocator {
  kind: "blockIds";
  values: string[];
}

type DeleteLocator = BlockRangeLocator | BlockIdsLocator | MatchLocator;

export interface BlockLocatorOptions {
  blockId?: string;
  blockIds?: readonly string[];
  startBlockId?: string;
  endBlockId?: string;
  match?: string;
}

export function parseBlockRangeLocator({
  startBlockId,
  endBlockId,
  blockId,
  match,
}: BlockLocatorOptions): BlockRangeLocator | undefined {
  if (startBlockId === undefined && endBlockId === undefined) {
    return undefined;
  }
  const start = startBlockId?.trim();
  const end = endBlockId?.trim();
  if (!start || !end) {
    throw new CliError("INVALID_ARGUMENT", "参数 --start-block-id 与 --end-block-id 必须成对传入，且均不能为空。");
  }
  if (blockId !== undefined || match !== undefined) {
    throw new CliError("INVALID_ARGUMENT", "区间定位参数不能与 --block-id 或 --match 同时传入。");
  }
  return { kind: "range", startBlockId: start, endBlockId: end };
}

export function parseSingleBlockLocator(
  mode: "insert" | "replace",
  { blockId, match }: BlockLocatorOptions,
): SingleBlockLocator {
  const hasBlockId = blockId !== undefined;
  const hasMatch = match !== undefined;

  if (!hasBlockId && !hasMatch) {
    throw new CliError(
      "INVALID_ARGUMENT",
      `${mode} 模式必须指定单个目标块定位方式：请传入 --block-id <id> 或 --match <text>（二选一）。`,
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
    if (trimmed.includes(",")) {
      throw new CliError("INVALID_ARGUMENT", `${mode} 模式仅允许指定一个块标识。`);
    }
    return { kind: "blockId", value: trimmed };
  }

  return parseMatchLocator(match ?? "");
}

function parseMatchLocator(match: string): MatchLocator {
  const trimmedMatch = match.trim();
  if (trimmedMatch.length === 0) {
    throw new CliError(
      "INVALID_ARGUMENT",
      "参数 --match 不能为空，请提供非空的纯文本匹配内容。",
    );
  }
  return { kind: "match", value: trimmedMatch };
}

export function parseDeleteLocator(options: BlockLocatorOptions): DeleteLocator {
  const { blockId, blockIds = [], startBlockId, endBlockId, match } = options;
  const rawIds = blockId === undefined ? blockIds : [blockId, ...blockIds];
  const range = parseBlockRangeLocator({ startBlockId, endBlockId, blockId: rawIds[0], match });
  if (range) {
    return range;
  }
  if (rawIds.length === 0) {
    if (match === undefined) {
      throw new CliError(
        "INVALID_ARGUMENT",
        "delete 模式必须指定目标块：请使用 --block-id、--start-block-id 与 --end-block-id，或 --match。",
      );
    }
    return parseMatchLocator(match);
  }
  if (match !== undefined) {
    throw new CliError(
      "INVALID_ARGUMENT",
      "参数 --block-id 与 --match 不能同时传入，请仅指定其中一种目标块定位方式。",
    );
  }

  const ids = new Set<string>();
  for (const rawId of rawIds) {
    for (const fragment of rawId.split(",")) {
      const id = fragment.trim();
      if (!id) {
        throw new CliError("INVALID_ARGUMENT", "参数 --block-id 包含空白块标识。");
      }
      if (ids.has(id)) {
        throw new CliError("INVALID_ARGUMENT", `参数 --block-id 包含重复块标识：${id}。`);
      }
      ids.add(id);
    }
  }
  return { kind: "blockIds", values: [...ids] };
}

function findBlocksByIds(blocks: readonly NormalizedBlock[], blockIds: readonly string[]) {
  const targetIds = new Set(blockIds);
  const targets = blocks.filter((block) => targetIds.has(block.blockId));
  const foundIds = new Set<string>();
  const ambiguousIds = new Set<string>();
  for (const block of targets) {
    if (foundIds.has(block.blockId)) {
      ambiguousIds.add(block.blockId);
    }
    foundIds.add(block.blockId);
  }
  return {
    targets,
    missingBlockIds: blockIds.filter((id) => !foundIds.has(id)),
    ambiguousBlockIds: [...ambiguousIds],
  };
}

function assertUniqueBlockIds(
  ambiguousBlockIds: string[],
  locator: "blockId" | "blockIds",
  nodeId: string,
): void {
  if (ambiguousBlockIds.length > 0) {
    throw new CliError(
      "INVALID_ARGUMENT",
      `目标块标识在文档中出现多次，无法唯一定位：${ambiguousBlockIds.join(", ")}。`,
      { locator, ambiguousBlockIds, nodeId },
    );
  }
}

function resolveTargetByBlockId(
  blocks: readonly NormalizedBlock[],
  blockId: string,
  nodeId: string,
): NormalizedBlock {
  const { targets: [target], ambiguousBlockIds } = findBlocksByIds(blocks, [blockId]);
  if (!target) {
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
  assertUniqueBlockIds(ambiguousBlockIds, "blockId", nodeId);
  return target;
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
  // --match 只检索可编辑文档块。
  const editableMatches = blocks.filter(
    (blk) => !blk.opaque && blk.text.includes(needle),
  );

  if (editableMatches.length === 0) {
    const opaqueHits = blocks.filter(
      (blk) => blk.opaque && blk.text.includes(needle),
    );
    const hint =
      opaqueHits.length > 0
        ? `（检测到 ${opaqueHits.length} 个保留块包含该文本，--match 默认跳过保留块，请使用 --block-id 指定块标识：${opaqueHits.map((b) => b.blockId).join(", ")}）`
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
      `文本 "${needle}" 命中了 ${editableMatches.length} 个文档块，无法唯一定位。请改用更精确的 --match 文本，或使用 --block-id 指定候选块之一：${candidates.map((c) => c.blockId).join(", ")}`,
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

export function resolveSingleBlockTarget(
  blocks: readonly NormalizedBlock[],
  locator: SingleBlockLocator,
  nodeId: string,
): NormalizedBlock {
  return locator.kind === "blockId"
    ? resolveTargetByBlockId(blocks, locator.value, nodeId)
    : resolveTargetByMatch(blocks, locator.value, nodeId);
}

export function resolveBlockRange(
  blocks: readonly NormalizedBlock[],
  locator: BlockRangeLocator,
  nodeId: string,
): NormalizedBlock[] {
  const { startBlockId, endBlockId } = locator;
  const start = resolveTargetByBlockId(blocks, startBlockId, nodeId);
  const end = resolveTargetByBlockId(blocks, endBlockId, nodeId);
  if (start.index > end.index) {
    throw new CliError(
      "INVALID_ARGUMENT",
      "目标区间的起点块位于终点块之后，请按文档顺序指定起止块。",
      { locator: "range", startBlockId, endBlockId, startIndex: start.index, endIndex: end.index },
    );
  }
  return blocks.filter((block) => block.index >= start.index && block.index <= end.index);
}

export function resolveDeleteTargets(
  blocks: readonly NormalizedBlock[],
  locator: DeleteLocator,
  nodeId: string,
): NormalizedBlock[] {
  if (locator.kind === "range") {
    return resolveBlockRange(blocks, locator, nodeId);
  }
  if (locator.kind === "match") {
    return [resolveTargetByMatch(blocks, locator.value, nodeId)];
  }

  const { values: blockIds } = locator;
  const { targets, missingBlockIds, ambiguousBlockIds } = findBlocksByIds(blocks, blockIds);
  if (missingBlockIds.length > 0) {
    throw new CliError(
      "TARGET_NOT_FOUND",
      `未找到指定的目标文档块：${missingBlockIds.join(", ")}。请先执行 dtdoc doc read --with-ids 确认最新块标识。`,
      { locator: locator.kind, blockIds, missingBlockIds, nodeId },
    );
  }
  assertUniqueBlockIds(ambiguousBlockIds, locator.kind, nodeId);
  return targets;
}
