import { UpdateModeRegistry } from "../update-pipeline.js";
import { appendUpdateModeHandler } from "./append.js";
import { replaceUpdateModeHandler } from "./replace.js";

/**
 * 创建默认更新模式注册表。
 * 下游票据 #5（replace）与 #6（overwrite）只需新增模式处理器并在此注册。
 */
export function createDefaultUpdateModeRegistry(): UpdateModeRegistry {
  return new UpdateModeRegistry([
    appendUpdateModeHandler,
    replaceUpdateModeHandler,
  ]);
}

export { appendUpdateModeHandler } from "./append.js";
export { replaceModeHandler, replaceUpdateModeHandler } from "./replace.js";
export { UpdateModeRegistry } from "../update-pipeline.js";
