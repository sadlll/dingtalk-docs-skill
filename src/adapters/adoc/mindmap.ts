import { CliError } from "../../cli/errors.js";
import { isPlainObject } from "../../utils/guards.js";
import type {
  AlidocsPackagePart,
  JsonMlElement,
  MindmapTopic,
  MindmapTree,
} from "../types.js";
import type { AdocBuildContext } from "./jsonml.js";

export const MINDMAP_PLUGIN_TYPE = "application/x-alidocs-plugin-mind";

function invalidMindmap(message: string): never {
  throw new CliError("INVALID_ARGUMENT", `内嵌脑图规格无效：${message}`);
}

function parseTopic(value: unknown, path: string): MindmapTopic {
  if (!isPlainObject(value)) {
    invalidMindmap(`${path} 必须是主题对象。`);
  }
  if (typeof value.text !== "string" || !value.text.trim()) {
    invalidMindmap(`${path}.text 必须是非空白字符串。`);
  }
  if (value.children === undefined) return { text: value.text };
  if (!Array.isArray(value.children)) {
    invalidMindmap(`${path}.children 必须是数组。`);
  }
  return {
    text: value.text,
    children: value.children.map((child, index) => parseTopic(child, `${path}.children[${index}]`)),
  };
}

function encodeTopic(topic: MindmapTopic, generateUuid: () => string): Record<string, unknown> {
  return {
    id: generateUuid(),
    subject: topic.text,
    state: 1,
    seal: false,
    encrypted: false,
    children: (topic.children ?? []).map((child) => encodeTopic(child, generateUuid)),
  };
}

export function createMindmapCardNode(
  json: string,
  { generateUuid, pluginParts }: AdocBuildContext,
): JsonMlElement {
  let spec: unknown;
  try {
    spec = JSON.parse(json);
  } catch {
    invalidMindmap("围栏内容必须是合法 JSON。");
  }
  if (!isPlainObject(spec) || spec.schemaVersion !== "1.0") {
    invalidMindmap('schemaVersion 必须是 "1.0"。');
  }
  const root = parseTopic(spec.root, "root");
  const blockId = generateUuid();
  const partId = generateUuid();
  pluginParts.push({
    partId,
    partType: MINDMAP_PLUGIN_TYPE,
    data: {
      data: {
        id: generateUuid(),
        sheets: [{ id: "sheet1", title: "", root: encodeTopic(root, generateUuid) }],
        syncTitle: false,
      },
      height: 400,
    },
  });
  return [
    "card",
    { cardType: "hetu", height: 402, metadata: { id: partId, type: MINDMAP_PLUGIN_TYPE }, uuid: blockId },
    ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, ""]],
  ];
}

function decodeTopic(value: unknown): MindmapTopic | undefined {
  if (!isPlainObject(value) || typeof value.subject !== "string") return undefined;
  const topic: MindmapTopic = { text: value.subject };
  if (value.children === undefined) return topic;
  if (!Array.isArray(value.children)) return undefined;

  const children: MindmapTopic[] = [];
  for (const child of value.children) {
    const decoded = decodeTopic(child);
    if (!decoded) return undefined;
    children.push(decoded);
  }
  if (children.length > 0) topic.children = children;
  return topic;
}

export function decodeMindmapData(data: unknown): MindmapTree | undefined {
  if (!isPlainObject(data) || !isPlainObject(data.data)) return undefined;
  const { sheets } = data.data;
  if (!Array.isArray(sheets) || sheets.length !== 1 || !isPlainObject(sheets[0])) {
    return undefined;
  }
  const root = decodeTopic(sheets[0].root);
  return root ? { schemaVersion: "1.0", root } : undefined;
}

export function readMindmapCard(
  attrs: Record<string, unknown>,
  parts: Record<string, AlidocsPackagePart> | undefined,
): MindmapTree | undefined {
  const { metadata } = attrs;
  if (
    attrs.cardType !== "hetu" || !isPlainObject(metadata) ||
    metadata.type !== MINDMAP_PLUGIN_TYPE || typeof metadata.id !== "string"
  ) {
    return undefined;
  }
  const part = parts?.[metadata.id.trim()];
  return part?.type === MINDMAP_PLUGIN_TYPE ? decodeMindmapData(part.data) : undefined;
}

export function summarizeMindmap(root: MindmapTopic): string {
  const labels: string[] = [];
  const pending = [root];
  while (pending.length > 0) {
    const topic = pending.pop()!;
    if (topic.text.trim()) labels.push(topic.text);
    for (const child of topic.children?.toReversed() ?? []) pending.push(child);
  }
  return labels.join(" · ");
}
