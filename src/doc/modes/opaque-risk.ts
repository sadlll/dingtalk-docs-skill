import type { NormalizedBlock } from "../../adapters/types.js";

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
