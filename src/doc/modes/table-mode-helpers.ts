import { getElementAttrs, getElementChildren } from "../../adapters/adoc/jsonml.js";
import type {
  JsonMlElement,
  NormalizedBlock,
  NormalizedDocument,
} from "../../adapters/types.js";
import { CliError } from "../../cli/errors.js";
import { fingerprintDocumentContent } from "../content-fingerprint.js";

/**
 * 面向既有表格的定向更新模式（--mode table-style / --mode table-merge）共享前置校验与预期指纹工具。
 */

export function assertTargetedTableModeLocator(params: {
  blockId?: string;
  match?: string;
  modeLabel: string;
}): string {
  const { blockId, match, modeLabel } = params;
  if (match !== undefined) {
    throw new CliError(
      "INVALID_ARGUMENT",
      `${modeLabel}不支持模糊匹配 --match，请使用 --block-id 精确指定目标表格块。`,
      { field: "match" },
    );
  }
  if (!blockId) {
    throw new CliError("INVALID_ARGUMENT", `${modeLabel}需要一个非空 --block-id。`, {
      field: "blockId",
    });
  }
  return blockId;
}

export function findUniqueBlockById(
  document: NormalizedDocument,
  blockId: string,
): NormalizedBlock {
  const [block, duplicate] = document.blocks.filter(({ raw }) => {
    const { uuid } = getElementAttrs(raw);
    return typeof uuid === "string" && uuid.trim() === blockId;
  });

  if (!block) {
    throw new CliError("TARGET_NOT_FOUND", `未找到文档块 ${blockId}。`, { blockId });
  }
  if (duplicate) {
    throw new CliError("AMBIGUOUS_MATCH", `文档块 ID ${blockId} 命中多个目标。`, {
      blockId,
    });
  }
  return block;
}

export function computeExpectedTableFingerprint(
  document: NormalizedDocument,
  blockIndex: number,
  expectedTable: JsonMlElement,
): string {
  const expectedBody = document.body.slice() as JsonMlElement;
  const firstChildIndex = expectedBody.length - getElementChildren(expectedBody).length;
  expectedBody[firstChildIndex + blockIndex] = expectedTable;
  return fingerprintDocumentContent({
    ...document,
    body: expectedBody,
  });
}
