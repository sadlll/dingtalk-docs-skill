import type { NormalizedBlock } from "../../adapters/types.js";
import { CliError } from "../../cli/errors.js";

export interface AffectedOpaqueBlockSummary {
  blockId: string;
  type: string;
  index: number;
  reason?: string;
  subtype?: string;
  summary?: string;
}

export function describeAffectedOpaqueBlock(
  block: NormalizedBlock,
): AffectedOpaqueBlockSummary {
  return {
    blockId: block.blockId,
    type: block.type,
    index: block.index,
    ...(block.opaqueReason ? { reason: block.opaqueReason } : {}),
    ...(block.opaqueSubtype ? { subtype: block.opaqueSubtype } : {}),
    ...(block.opaqueSummary ? { summary: block.opaqueSummary } : {}),
  };
}

export function planOpaqueRemoval({ targets, mode, force, nodeId, baseRevision }: {
  targets: readonly NormalizedBlock[];
  mode: "replace" | "delete";
  force: boolean;
  nodeId: string;
  baseRevision: number;
}): {
  level: "low" | "high";
  affectsOpaqueBlocks: boolean;
  affectedOpaqueBlocks: AffectedOpaqueBlockSummary[];
  preWriteError?: CliError;
} {
  const affectedOpaqueBlocks = targets.filter((block) => block.opaque).map(describeAffectedOpaqueBlock);
  const affectsOpaqueBlocks = affectedOpaqueBlocks.length > 0;
  const preWriteError = affectsOpaqueBlocks && !force
    ? new CliError(
        "OPAQUE_BLOCK_PROTECTED",
        `${mode} 模式将移除 ${affectedOpaqueBlocks.length} 个保留块。请先使用 --dry-run 查看保留块摘要，经确认后传入 --force --yes。`,
        { nodeId, mode, baseRevision, affectedOpaqueBlocks },
      )
    : undefined;

  return {
    level: affectsOpaqueBlocks ? "high" : "low",
    affectsOpaqueBlocks,
    affectedOpaqueBlocks,
    preWriteError,
  };
}
