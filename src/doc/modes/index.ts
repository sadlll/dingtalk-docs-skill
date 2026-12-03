import { UpdateModeRegistry } from "../update-pipeline.js";
import { appendUpdateModeHandler } from "./append.js";
import { overwriteModeHandler } from "./overwrite.js";
import { replaceUpdateModeHandler } from "./replace.js";

/**
 * 创建默认更新模式注册表，包含全部三种更新模式：append、replace 与 overwrite。
 */
export function createDefaultUpdateModeRegistry(): UpdateModeRegistry {
  return new UpdateModeRegistry([
    appendUpdateModeHandler,
    replaceUpdateModeHandler,
    overwriteModeHandler,
  ]);
}

export { appendUpdateModeHandler } from "./append.js";
export {
  overwriteModeHandler,
  overwriteUpdateModeHandler,
  type AffectedOpaqueBlockSummary,
  type OverwriteRiskSummary,
} from "./overwrite.js";
export { replaceModeHandler, replaceUpdateModeHandler } from "./replace.js";
export { UpdateModeRegistry } from "../update-pipeline.js";
