import { UpdateModeRegistry } from "../update-pipeline.js";
import { appendUpdateModeHandler } from "./append.js";
import { deleteUpdateModeHandler } from "./delete.js";
import { inlineUpdateModeHandler } from "./inline.js";
import { insertUpdateModeHandler } from "./insert.js";
import { overwriteUpdateModeHandler } from "./overwrite.js";
import { replaceUpdateModeHandler } from "./replace.js";
import { tableMergeUpdateModeHandler } from "./table-merge.js";
import { tableStyleUpdateModeHandler } from "./table-style.js";

/**
 * 创建默认更新模式注册表。
 */
export function createDefaultUpdateModeRegistry(): UpdateModeRegistry {
  return new UpdateModeRegistry([
    appendUpdateModeHandler,
    insertUpdateModeHandler,
    replaceUpdateModeHandler,
    deleteUpdateModeHandler,
    overwriteUpdateModeHandler,
    inlineUpdateModeHandler,
    tableStyleUpdateModeHandler,
    tableMergeUpdateModeHandler,
  ]);
}

export { appendUpdateModeHandler } from "./append.js";
export { deleteUpdateModeHandler } from "./delete.js";
export { inlineUpdateModeHandler } from "./inline.js";
export { insertUpdateModeHandler } from "./insert.js";
export {
  overwriteUpdateModeHandler,
  type AffectedOpaqueBlockSummary,
  type OverwriteRiskSummary,
} from "./overwrite.js";
export { replaceUpdateModeHandler } from "./replace.js";
export { tableMergeUpdateModeHandler } from "./table-merge.js";
export { tableStyleUpdateModeHandler } from "./table-style.js";
export { UpdateModeRegistry } from "../update-pipeline.js";
