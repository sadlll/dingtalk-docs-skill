import { isDeepStrictEqual } from "node:util";
import { CliError } from "../../cli/errors.js";
import { isPlainObject } from "../../utils/guards.js";
import type {
  AlidocsPackagePart,
  JsonMlElement,
  MindmapTopic,
  MindmapTree,
  PluginPartInit,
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

function decodeTopic(value: unknown, topicIds: unknown[]): MindmapTopic | undefined {
  if (!isPlainObject(value) || typeof value.subject !== "string") return undefined;
  topicIds.push(value.id);
  const topic: MindmapTopic = { text: value.subject };
  if (value.children === undefined) return topic;
  if (!Array.isArray(value.children)) return undefined;

  const children: MindmapTopic[] = [];
  for (const child of value.children) {
    const decoded = decodeTopic(child, topicIds);
    if (!decoded) return undefined;
    children.push(decoded);
  }
  if (children.length > 0) topic.children = children;
  return topic;
}

function decodeMindmapData(data: unknown): { tree: MindmapTree; topicIds: unknown[] } | undefined {
  if (!isPlainObject(data) || !isPlainObject(data.data)) return undefined;
  const { sheets } = data.data;
  if (!Array.isArray(sheets) || sheets.length !== 1 || !isPlainObject(sheets[0])) {
    return undefined;
  }
  const topicIds: unknown[] = [];
  const root = decodeTopic(sheets[0].root, topicIds);
  return root ? { tree: { schemaVersion: "1.0", root }, topicIds } : undefined;
}

export function verifyMindmapPluginPart(actualPart: AlidocsPackagePart, expected: PluginPartInit): string[] {
  const actual = decodeMindmapData(actualPart.data);
  const intended = decodeMindmapData(expected.data);
  // 有序树与前序 ID 都应一致，以区分文字和子树相同的主题。
  return actual && isDeepStrictEqual(actual, intended)
    ? []
    : [`回读插件 part（id=${expected.partId}）内嵌脑图主题树与预期不匹配`];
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
  return part?.type === MINDMAP_PLUGIN_TYPE ? decodeMindmapData(part.data)?.tree : undefined;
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
