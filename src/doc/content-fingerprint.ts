import { createHash } from "node:crypto";
import type { NormalizedDocument } from "../adapters/types.js";
import { isPlainObject } from "../utils/guards.js";

/** 核对完整正文和所有非主文档部件。属性顺序不影响结果，数组顺序保留。 */
export function fingerprintDocumentContent(
  { body, mainPartId, parts }: Pick<NormalizedDocument, "body" | "mainPartId" | "parts">,
): string {
  const nonMainParts = Object.fromEntries(
    Object.entries(parts ?? {}).filter(([id]) => id !== mainPartId),
  );
  const canonical = JSON.stringify([body, nonMainParts], (_key, value: unknown) =>
    isPlainObject(value)
      ? Object.fromEntries(Object.keys(value).sort().map((key) => [key, value[key]]))
      : value,
  );
  return createHash("sha256").update(canonical).digest("hex");
}
