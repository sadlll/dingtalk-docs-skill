import { UpdateModeRegistry } from "../update-pipeline.js";
import { appendUpdateModeHandler } from "./append.js";
import { insertUpdateModeHandler } from "./insert.js";
import { overwriteUpdateModeHandler } from "./overwrite.js";
import { replaceUpdateModeHandler } from "./replace.js";

/**
 * 创建默认更新模式注册表。
 */
export function createDefaultUpdateModeRegistry(): UpdateModeRegistry {
  return new UpdateModeRegistry([
    appendUpdateModeHandler,
    insertUpdateModeHandler,
    replaceUpdateModeHandler,
    overwriteUpdateModeHandler,
  ]);
}

export { appendUpdateModeHandler } from "./append.js";
export { insertUpdateModeHandler } from "./insert.js";
export {
  overwriteUpdateModeHandler,
  type AffectedOpaqueBlockSummary,
  type OverwriteRiskSummary,
} from "./overwrite.js";
export { replaceUpdateModeHandler } from "./replace.js";
export { UpdateModeRegistry } from "../update-pipeline.js";
