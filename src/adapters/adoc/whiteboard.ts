import { CliError } from "../../cli/errors.js";
import { isPlainObject } from "../../utils/guards.js";
import type {
  AlidocsPackagePart,
  JsonMlElement,
  PluginPartInit,
  WhiteboardPreviewSummary,
} from "../types.js";
import type { AdocBuildContext } from "./jsonml.js";
import { WHITEBOARD_PLUGIN_TYPE } from "./plugin-parts.js";

/**
 * 内嵌白板（/bb，application/x-alidocs-plugin-draw）声明式规格解析、
 * 确定性自动布局（swimlane / flow）、协议编译、语义回读校验与只读摘要提取模块。
 */

export { WHITEBOARD_PLUGIN_TYPE };

export const WHITEBOARD_FENCE_LANGUAGES = new Set([
  "dingtalk-whiteboard",
  "whiteboard",
]);

export type WhiteboardLayout = "swimlane" | "flow";
export type WhiteboardNodeKind = "action" | "decision" | "start" | "end";

export interface WhiteboardLaneSpec {
  id: string;
  title: string;
  color?: string;
}

export interface WhiteboardStageSpec {
  id: string;
  title: string;
}

export interface WhiteboardGroupSpec {
  id: string;
  title: string;
  startLaneId: string;
  endLaneId: string;
  startStageId: string;
  endStageId: string;
}

export interface WhiteboardNodeSpec {
  id: string;
  label: string;
  laneId?: string;
  stageId?: string;
  kind?: WhiteboardNodeKind;
}

export interface WhiteboardEdgeSpec {
  from: string;
  to: string;
  label?: string;
  style?: "solid" | "dashed";
  color?: string;
}

export interface WhiteboardSpec {
  schemaVersion?: "1.0";
  layout?: WhiteboardLayout;
  title?: string;
  subtitle?: string;
  footer?: string;
  height?: number;
  lanes?: WhiteboardLaneSpec[];
  stages?: WhiteboardStageSpec[];
  groups?: WhiteboardGroupSpec[];
  showGridLines?: boolean;
  nodes: WhiteboardNodeSpec[];
  edges?: WhiteboardEdgeSpec[];
}

export interface NormalizedWhiteboardSpec {
  schemaVersion: "1.0";
  layout: WhiteboardLayout;
  title?: string;
  subtitle?: string;
  footer?: string;
  height: number;
  lanes: WhiteboardLaneSpec[];
  stages: WhiteboardStageSpec[];
  groups?: WhiteboardGroupSpec[];
  showGridLines?: boolean;
  nodes: Array<WhiteboardNodeSpec & { kind: WhiteboardNodeKind }>;
  edges: WhiteboardEdgeSpec[];
}

export type { WhiteboardPreviewSummary };

const DEFAULT_CARD_HEIGHT = 600;
const MIN_CARD_HEIGHT = 300;
const MAX_CARD_HEIGHT = 1200;

const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/;

const TOP_LEVEL_KEYS = new Set([
  "schemaVersion",
  "layout",
  "title",
  "subtitle",
  "footer",
  "height",
  "lanes",
  "stages",
  "groups",
  "showGridLines",
  "nodes",
  "edges",
]);
const LANE_KEYS = new Set(["id", "title", "color"]);
const STAGE_KEYS = new Set(["id", "title"]);
const GROUP_KEYS = new Set(["id", "title", "startLaneId", "endLaneId", "startStageId", "endStageId"]);
const NODE_KEYS = new Set(["id", "label", "laneId", "stageId", "kind"]);
const EDGE_KEYS = new Set(["from", "to", "label", "style", "color"]);

const VALID_LAYOUTS = new Set<WhiteboardLayout>(["swimlane", "flow"]);
const VALID_NODE_KINDS = new Set<WhiteboardNodeKind>([
  "action",
  "decision",
  "start",
  "end",
]);
const VALID_EDGE_STYLES = new Set(["solid", "dashed"]);
const GROUP_FRAME_ID_PREFIX = "group_frame_";
const GROUP_TITLE_ID_PREFIX = "group_title_";
const NODE_ID_PREFIX = "node_";
const EDGE_ID_PREFIX = "edge_";
const GROUP_TITLE_FONT_SIZE = 12;
const GROUP_TITLE_MIN_HEIGHT = 17;
const GROUP_HANDLE_HEIGHT = 18;
const GROUP_TOP_INSET = GROUP_HANDLE_HEIGHT + 6;

function isGroupShapeId(id: unknown): boolean {
  return typeof id === "string" && (id.startsWith(GROUP_FRAME_ID_PREFIX) || id.startsWith(GROUP_TITLE_ID_PREFIX));
}

const LANE_PALETTE: ReadonlyArray<{
  headerFill: string;
  frameFill: string;
  stroke: string;
  headerText: string;
}> = [
  { headerFill: "#DCE7F7", frameFill: "#F8FAFD", stroke: "#CBD5E1", headerText: "#1E293B" },
  { headerFill: "#D5E3F7", frameFill: "#F3F7FC", stroke: "#CBD5E1", headerText: "#1E293B" },
  { headerFill: "#DDECE6", frameFill: "#F4F9F6", stroke: "#CBD5E1", headerText: "#1E293B" },
  { headerFill: "#EDE9FE", frameFill: "#FAF5FF", stroke: "#CBD5E1", headerText: "#1E293B" },
  { headerFill: "#CCFBF1", frameFill: "#F0FDFA", stroke: "#CBD5E1", headerText: "#1E293B" },
  { headerFill: "#FFE4E6", frameFill: "#FFF1F2", stroke: "#CBD5E1", headerText: "#1E293B" },
];

const NODE_STYLE_BY_KIND: Readonly<
  Record<WhiteboardNodeKind, { geom: "roundRect" | "diamond"; fill: string; stroke: string; textColor: string; width: number; height: number }>
> = {
  start: { geom: "roundRect", fill: "#FFFFFF", stroke: "#94A3B8", textColor: "#1E293B", width: 204, height: 46 },
  end: { geom: "roundRect", fill: "#FFFFFF", stroke: "#94A3B8", textColor: "#1E293B", width: 204, height: 46 },
  decision: { geom: "diamond", fill: "#FEF7EC", stroke: "#D97706", textColor: "#1E293B", width: 176, height: 62 },
  action: { geom: "roundRect", fill: "#FFFFFF", stroke: "#94A3B8", textColor: "#1E293B", width: 204, height: 46 },
};

const WHITEBOARD_METADATA_PART_TYPE = "application/x-alidocs-metadata";

const DEFAULT_TEXT_SOLID_COLOR = {
  id: "lFbLZwdH8kID",
  type: "SolidColor",
  content: {
    value: "tx1",
    lumMod: 80,
  },
} as const;

const DEFAULT_WHITEBOARD_THEMES = [
  {
    id: "default",
    colors: {
      lt1: "#FFFFFF",
      dk1: "#000000",
      lt2: "#E7E6E6",
      dk2: "#44546A",
      ac1: "#4472C4",
      ac2: "#5DBEAC",
      ac3: "#0089FF",
      ac4: "#6C3BCF",
      ac5: "#FB8C00",
      ac6: "#E53935",
      hlk: "#0563C1",
      flk: "#954F72",
    },
    fonts: {},
    formats: {
      stage: {},
      scene: {
        colors: {
          tx1: "dk1",
          sk1: "dk1",
          fl1: "lt1",
        },
        background: "transparent",
      },
      shape: {
        stroke: {
          id: "GELvW2hAgY1A",
          type: "SolidColor",
          content: {
            value: "sk1",
            lumMod: 80,
            lumOff: 20,
          },
        },
        fill: {
          id: "hAsJeiF6D0pB",
          type: "SolidColor",
          content: {
            value: "fl1",
            lumMod: 20,
            lumOff: 80,
          },
        },
        text: {
          color: {
            id: "lFbLZwdH8kID",
            type: "SolidColor",
            content: {
              value: "tx1",
              lumMod: 80,
            },
          },
          link: {
            color: {
              id: "Q0jt1H-eWOVU",
              type: "SolidColor",
              content: {
                value: "hlk",
                lumMod: 80,
              },
            },
          },
          placeholder: {
            color: {
              id: "fx51drEZpnX5",
              type: "SolidColor",
              content: {
                value: "lt1",
                lumMod: 50,
              },
            },
          },
        },
      },
      extras: {
        renderer: "default",
        thumb: ["rgba(242, 242, 242, 0.8)", "#222"],
        colorPicker: [
          {
            id: "lt1",
            type: "ColorPickerValue",
            content: [
              { lumMod: 100 },
              { lumMod: 95 },
              { lumMod: 85 },
              { lumMod: 75 },
              { lumMod: 65 },
              { lumMod: 50 },
            ],
          },
          {
            id: "dk1",
            type: "ColorPickerValue",
            content: [
              { lumMod: 100 },
              { lumMod: 50, lumOff: 50 },
              { lumMod: 65, lumOff: 35 },
              { lumMod: 75, lumOff: 25 },
              { lumMod: 85, lumOff: 15 },
              { lumMod: 95, lumOff: 5 },
            ],
          },
          {
            id: "lt2",
            type: "ColorPickerValue",
            content: [
              { lumMod: 100 },
              { lumMod: 90 },
              { lumMod: 75 },
              { lumMod: 60 },
              { lumMod: 40 },
              { lumMod: 25 },
            ],
          },
          {
            id: "dk2",
            type: "ColorPickerValue",
            content: [
              { lumMod: 100 },
              { lumMod: 20, lumOff: 80 },
              { lumMod: 40, lumOff: 60 },
              { lumMod: 50, lumOff: 50 },
              { lumMod: 60, lumOff: 40 },
              { lumMod: 75, lumOff: 25 },
            ],
          },
          {
            id: "ac1",
            type: "ColorPickerValue",
            content: [
              { lumMod: 100 },
              { lumMod: 20, lumOff: 80 },
              { lumMod: 40, lumOff: 60 },
              { lumMod: 60, lumOff: 40 },
              { lumMod: 75 },
              { lumMod: 50 },
            ],
          },
          {
            id: "ac2",
            type: "ColorPickerValue",
            content: [
              { lumMod: 100 },
              { lumMod: 20, lumOff: 80 },
              { lumMod: 40, lumOff: 60 },
              { lumMod: 60, lumOff: 40 },
              { lumMod: 75 },
              { lumMod: 50 },
            ],
          },
          {
            id: "ac3",
            type: "ColorPickerValue",
            content: [
              { lumMod: 100 },
              { lumMod: 20, lumOff: 80 },
              { lumMod: 40, lumOff: 60 },
              { lumMod: 60, lumOff: 40 },
              { lumMod: 75 },
              { lumMod: 50 },
            ],
          },
          {
            id: "ac4",
            type: "ColorPickerValue",
            content: [
              { lumMod: 100 },
              { lumMod: 20, lumOff: 80 },
              { lumMod: 40, lumOff: 60 },
              { lumMod: 60, lumOff: 40 },
              { lumMod: 75 },
              { lumMod: 50 },
            ],
          },
          {
            id: "ac5",
            type: "ColorPickerValue",
            content: [
              { lumMod: 100 },
              { lumMod: 20, lumOff: 80 },
              { lumMod: 40, lumOff: 60 },
              { lumMod: 60, lumOff: 40 },
              { lumMod: 75 },
              { lumMod: 50 },
            ],
          },
          {
            id: "ac6",
            type: "ColorPickerValue",
            content: [
              { lumMod: 100 },
              { lumMod: 20, lumOff: 80 },
              { lumMod: 40, lumOff: 60 },
              { lumMod: 60, lumOff: 40 },
              { lumMod: 75 },
              { lumMod: 50 },
            ],
          },
        ],
      },
    },
  },
];

const WHITEBOARD_METADATA_PART_IDS = [
  "preferences",
  "shape_update_info",
  "shape_lock_info",
  "shape_prompt_info",
  "tags",
  "font_metadata",
] as const;

const PLACEHOLDER_TEXTS = new Set([
  "双击输入文本",
  "双击编辑",
  "请输入文本",
  "输入文本",
  "点击输入文本",
  "double click to edit",
  "type here",
]);

const SWIMLANE_STAGE_CORNER_TEXT = "流程环节";

export function isWhiteboardFenceLanguage(rawSyntax: string): boolean {
  const normalized = rawSyntax.trim().toLowerCase();
  return normalized.length > 0 && WHITEBOARD_FENCE_LANGUAGES.has(normalized);
}

function invalidSpec(message: string, field?: string): never {
  throw new CliError(
    "INVALID_ARGUMENT",
    `白板规格校验失败：${message}`,
    field ? { field } : undefined,
  );
}

function rejectUnknownKeys(
  obj: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  contextPath: string,
): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) {
      invalidSpec(`存在不支持的未知字段 "${contextPath ? `${contextPath}.${key}` : key}"。`, contextPath ? `${contextPath}.${key}` : key);
    }
  }
}

function requireNonEmptyString(value: unknown, fieldPath: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    invalidSpec(`字段 "${fieldPath}" 必须为非空字符串。`, fieldPath);
  }
  return value.trim();
}

function readGroupRangeId(value: unknown, field: string, indexes: ReadonlyMap<string, number>): string {
  const id = requireNonEmptyString(value, field);
  if (!indexes.has(id)) {
    invalidSpec(`"${field}" 引用了不存在的行列 id "${id}"。`, field);
  }
  return id;
}

function parseWhiteboardGroups(
  input: unknown,
  lanes: readonly WhiteboardLaneSpec[],
  stages: readonly WhiteboardStageSpec[],
  nodes: readonly WhiteboardNodeSpec[],
): WhiteboardGroupSpec[] {
  if (!Array.isArray(input)) {
    invalidSpec(`字段 "groups" 必须为数组。`, "groups");
  }
  const laneIndexes = new Map(lanes.map(({ id }, index) => [id, index]));
  const stageIndexes = new Map(stages.map(({ id }, index) => [id, index]));
  const ids = new Set<string>();
  const groupedNodes = new Map<string, string>();

  return input.map((item, index) => {
    const path = `groups[${index}]`;
    if (!isPlainObject(item)) {
      invalidSpec(`"${path}" 必须为对象。`, path);
    }
    rejectUnknownKeys(item, GROUP_KEYS, path);
    const id = requireNonEmptyString(item.id, `${path}.id`);
    if (ids.has(id)) {
      invalidSpec(`分组 id "${id}" 重复。`, `${path}.id`);
    }
    ids.add(id);
    const title = requireNonEmptyString(item.title, `${path}.title`);
    const startLaneId = readGroupRangeId(item.startLaneId, `${path}.startLaneId`, laneIndexes);
    const endLaneId = readGroupRangeId(item.endLaneId, `${path}.endLaneId`, laneIndexes);
    const startStageId = readGroupRangeId(item.startStageId, `${path}.startStageId`, stageIndexes);
    const endStageId = readGroupRangeId(item.endStageId, `${path}.endStageId`, stageIndexes);
    const startLane = laneIndexes.get(startLaneId)!;
    const endLane = laneIndexes.get(endLaneId)!;
    const startStage = stageIndexes.get(startStageId)!;
    const endStage = stageIndexes.get(endStageId)!;
    if (endLane < startLane) {
      invalidSpec(`"${path}.endLaneId" 在起始泳道之前。`, `${path}.endLaneId`);
    }
    if (endStage < startStage) {
      invalidSpec(`"${path}.endStageId" 在起始阶段之前。`, `${path}.endStageId`);
    }
    for (const node of nodes) {
      const lane = laneIndexes.get(node.laneId!)!;
      const stage = stageIndexes.get(node.stageId!)!;
      if (lane < startLane || lane > endLane || stage < startStage || stage > endStage) continue;
      const previousGroup = groupedNodes.get(node.id);
      if (previousGroup !== undefined) {
        invalidSpec(`节点 "${node.id}" 同时属于分组 "${previousGroup}" 和 "${id}"。`, path);
      }
      groupedNodes.set(node.id, id);
    }
    return { id, title, startLaneId, endLaneId, startStageId, endStageId };
  });
}

export function parseAndValidateWhiteboardSpec(rawJson: string): NormalizedWhiteboardSpec {
  const trimmed = rawJson.trim();
  if (trimmed.length === 0) {
    invalidSpec("白板围栏内容不能为空，请提供合法的 JSON 对象。");
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    invalidSpec(`无法解析白板 JSON：${reason}`);
  }

  if (!isPlainObject(parsed)) {
    invalidSpec("白板规格根节点必须为 JSON 对象。");
  }

  rejectUnknownKeys(parsed, TOP_LEVEL_KEYS, "");

  if (parsed.schemaVersion !== undefined && parsed.schemaVersion !== "1.0") {
    invalidSpec(`不支持的 schemaVersion "${String(parsed.schemaVersion)}"，当前仅支持 "1.0"。`, "schemaVersion");
  }

  const rawLayout = parsed.layout ?? "swimlane";
  if (typeof rawLayout !== "string" || !VALID_LAYOUTS.has(rawLayout as WhiteboardLayout)) {
    invalidSpec(`字段 "layout" 必须为 "swimlane" 或 "flow"。`, "layout");
  }
  const layout = rawLayout as WhiteboardLayout;
  if (layout === "flow") {
    for (const field of ["groups", "showGridLines"] as const) {
      if (parsed[field] !== undefined) {
        invalidSpec(`字段 "${field}" 仅支持 swimlane 布局。`, field);
      }
    }
  }
  const showGridLines = parsed.showGridLines;
  if (showGridLines !== undefined && typeof showGridLines !== "boolean") {
    invalidSpec(`字段 "showGridLines" 必须为布尔值。`, "showGridLines");
  }

  let title: string | undefined;
  if (parsed.title !== undefined) {
    title = requireNonEmptyString(parsed.title, "title");
  }

  let subtitle: string | undefined;
  if (parsed.subtitle !== undefined) {
    subtitle = requireNonEmptyString(parsed.subtitle, "subtitle");
  }

  let footer: string | undefined;
  if (parsed.footer !== undefined) {
    footer = requireNonEmptyString(parsed.footer, "footer");
  }

  let height = DEFAULT_CARD_HEIGHT;
  if (parsed.height !== undefined) {
    if (
      typeof parsed.height !== "number" ||
      !Number.isFinite(parsed.height) ||
      !Number.isInteger(parsed.height) ||
      parsed.height < MIN_CARD_HEIGHT ||
      parsed.height > MAX_CARD_HEIGHT
    ) {
      invalidSpec(
        `字段 "height" 必须为 ${MIN_CARD_HEIGHT}..${MAX_CARD_HEIGHT} 之间的整数。`,
        "height",
      );
    }
    height = parsed.height;
  }

  // 校验 lanes
  const lanes: WhiteboardLaneSpec[] = [];
  const laneIds = new Set<string>();
  if (parsed.lanes !== undefined) {
    if (!Array.isArray(parsed.lanes)) {
      invalidSpec(`字段 "lanes" 必须为数组。`, "lanes");
    }
    for (let idx = 0; idx < parsed.lanes.length; idx += 1) {
      const item = parsed.lanes[idx];
      const path = `lanes[${idx}]`;
      if (!isPlainObject(item)) {
        invalidSpec(`"${path}" 必须为对象。`, path);
      }
      rejectUnknownKeys(item, LANE_KEYS, path);
      const id = requireNonEmptyString(item.id, `${path}.id`);
      if (laneIds.has(id)) {
        invalidSpec(`泳道 id "${id}" 重复。`, `${path}.id`);
      }
      laneIds.add(id);
      const laneTitle = requireNonEmptyString(item.title, `${path}.title`);
      let color: string | undefined;
      if (item.color !== undefined) {
        if (typeof item.color !== "string" || !HEX_COLOR_RE.test(item.color.trim())) {
          invalidSpec(`"${path}.color" 必须为合法的 #RRGGBB 十六进制色值。`, `${path}.color`);
        }
        color = item.color.trim();
      }
      lanes.push({ id, title: laneTitle, ...(color ? { color } : {}) });
    }
  }
  if (layout === "swimlane" && lanes.length === 0) {
    invalidSpec(`swimlane 布局必须提供非空的 "lanes" 泳道列列表。`, "lanes");
  }

  // 校验 stages
  const stages: WhiteboardStageSpec[] = [];
  const stageIds = new Set<string>();
  if (parsed.stages !== undefined) {
    if (!Array.isArray(parsed.stages)) {
      invalidSpec(`字段 "stages" 必须为数组。`, "stages");
    }
    for (let idx = 0; idx < parsed.stages.length; idx += 1) {
      const item = parsed.stages[idx];
      const path = `stages[${idx}]`;
      if (!isPlainObject(item)) {
        invalidSpec(`"${path}" 必须为对象。`, path);
      }
      rejectUnknownKeys(item, STAGE_KEYS, path);
      const id = requireNonEmptyString(item.id, `${path}.id`);
      if (stageIds.has(id)) {
        invalidSpec(`流程阶段 id "${id}" 重复。`, `${path}.id`);
      }
      stageIds.add(id);
      const stageTitle = requireNonEmptyString(item.title, `${path}.title`);
      stages.push({ id, title: stageTitle });
    }
  }
  if (layout === "swimlane" && stages.length === 0) {
    invalidSpec(`swimlane 布局必须提供非空的 "stages" 流程阶段列表。`, "stages");
  }

  // 校验 nodes
  if (!Array.isArray(parsed.nodes) || parsed.nodes.length === 0) {
    invalidSpec(`字段 "nodes" 必须为非空数组。`, "nodes");
  }
  const nodes: Array<WhiteboardNodeSpec & { kind: WhiteboardNodeKind }> = [];
  const nodeIds = new Set<string>();
  for (let idx = 0; idx < parsed.nodes.length; idx += 1) {
    const item = parsed.nodes[idx];
    const path = `nodes[${idx}]`;
    if (!isPlainObject(item)) {
      invalidSpec(`"${path}" 必须为对象。`, path);
    }
    rejectUnknownKeys(item, NODE_KEYS, path);
    const id = requireNonEmptyString(item.id, `${path}.id`);
    if (nodeIds.has(id)) {
      invalidSpec(`节点 id "${id}" 重复。`, `${path}.id`);
    }
    nodeIds.add(id);
    const label = requireNonEmptyString(item.label, `${path}.label`);

    const rawKind = item.kind ?? "action";
    if (typeof rawKind !== "string" || !VALID_NODE_KINDS.has(rawKind as WhiteboardNodeKind)) {
      invalidSpec(
        `"${path}.kind" 必须为 "action" | "decision" | "start" | "end"。`,
        `${path}.kind`,
      );
    }
    const kind = rawKind as WhiteboardNodeKind;

    let laneId: string | undefined;
    if (item.laneId !== undefined) {
      laneId = requireNonEmptyString(item.laneId, `${path}.laneId`);
      if (!laneIds.has(laneId)) {
        invalidSpec(`"${path}.laneId" 引用了不存在的泳道 id "${laneId}"。`, `${path}.laneId`);
      }
    } else if (layout === "swimlane") {
      invalidSpec(`swimlane 布局下 "${path}.laneId" 为必填字段。`, `${path}.laneId`);
    }

    let stageId: string | undefined;
    if (item.stageId !== undefined) {
      stageId = requireNonEmptyString(item.stageId, `${path}.stageId`);
      if (!stageIds.has(stageId)) {
        invalidSpec(`"${path}.stageId" 引用了不存在的阶段 id "${stageId}"。`, `${path}.stageId`);
      }
    } else if (layout === "swimlane") {
      invalidSpec(`swimlane 布局下 "${path}.stageId" 为必填字段。`, `${path}.stageId`);
    }

    nodes.push({
      id,
      label,
      kind,
      ...(laneId ? { laneId } : {}),
      ...(stageId ? { stageId } : {}),
    });
  }

  const groups = parsed.groups === undefined
    ? undefined
    : parseWhiteboardGroups(parsed.groups, lanes, stages, nodes);

  // 校验 edges
  const edges: WhiteboardEdgeSpec[] = [];
  if (parsed.edges !== undefined) {
    if (!Array.isArray(parsed.edges)) {
      invalidSpec(`字段 "edges" 必须为数组。`, "edges");
    }
    for (let idx = 0; idx < parsed.edges.length; idx += 1) {
      const item = parsed.edges[idx];
      const path = `edges[${idx}]`;
      if (!isPlainObject(item)) {
        invalidSpec(`"${path}" 必须为对象。`, path);
      }
      rejectUnknownKeys(item, EDGE_KEYS, path);
      const from = requireNonEmptyString(item.from, `${path}.from`);
      const to = requireNonEmptyString(item.to, `${path}.to`);
      if (!nodeIds.has(from)) {
        invalidSpec(`"${path}.from" 引用了不存在的节点 id "${from}"。`, `${path}.from`);
      }
      if (!nodeIds.has(to)) {
        invalidSpec(`"${path}.to" 引用了不存在的节点 id "${to}"。`, `${path}.to`);
      }
      if (from === to) {
        invalidSpec(`"${path}" 不允许自环连线（from 与 to 均为 "${from}"）。`, path);
      }
      let label: string | undefined;
      if (item.label !== undefined) {
        label = requireNonEmptyString(item.label, `${path}.label`);
      }
      let style: "solid" | "dashed" | undefined;
      if (item.style !== undefined) {
        if (typeof item.style !== "string" || !VALID_EDGE_STYLES.has(item.style)) {
          invalidSpec(`"${path}.style" 必须为 "solid" 或 "dashed"。`, `${path}.style`);
        }
        style = item.style as "solid" | "dashed";
      }
      let color: string | undefined;
      if (item.color !== undefined) {
        if (typeof item.color !== "string" || !HEX_COLOR_RE.test(item.color.trim())) {
          invalidSpec(`"${path}.color" 必须为合法的 #RRGGBB 十六进制色值。`, `${path}.color`);
        }
        color = item.color.trim();
      }
      edges.push({
        from,
        to,
        ...(label ? { label } : {}),
        ...(style ? { style } : {}),
        ...(color ? { color } : {}),
      });
    }
  }

  return {
    schemaVersion: "1.0",
    layout,
    ...(title ? { title } : {}),
    ...(subtitle ? { subtitle } : {}),
    ...(footer ? { footer } : {}),
    height,
    lanes,
    stages,
    ...(groups === undefined ? {} : { groups }),
    ...(showGridLines === undefined ? {} : { showGridLines }),
    nodes,
    edges,
  };
}

interface LayoutBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

function createBaseShapeProps(options: {
  strokeWidth: number;
  sticky: number;
  strokeDash?: number[];
}): Record<string, unknown> {
  return {
    angle: 0,
    fillRule: "nonzero",
    strokeWidth: options.strokeWidth,
    strokeDash: options.strokeDash ?? ([] as number[]),
    strokeLinecap: "round",
    strokeLinejoin: "round",
    opacity: 1,
    filter: "",
    extras: {},
    adjustValues: [] as unknown[],
    sticky: options.sticky,
    role: null,
    placeholderId: null,
    ability: null,
    hidden: false,
  };
}

function createShapeRichText(
  text: string,
  options: {
    fontSize: number;
    subtitleFontSize?: number;
    bold?: boolean;
    color?: string;
    padding?: [number, number];
    horizontalAlign?: "left" | "center" | "right";
    verticalAlign?: "top" | "center" | "bottom";
    placeholderText?: string;
  },
): Record<string, unknown> {
  const lines = text.split(/\r?\n/);
  return {
    default: {
      type: "rich-text",
      children: lines.map((line, lineIdx) => {
        const useSubtitleSize =
          options.subtitleFontSize !== undefined && lineIdx > 0;
        const lineFontSize = useSubtitleSize
          ? options.subtitleFontSize!
          : options.fontSize;
        const lineBold = useSubtitleSize ? false : options.bold;
        return {
          type: "paragraph",
          horizontalAlign: options.horizontalAlign ?? "center",
          children: [
            {
              text: line,
              fontSize: lineFontSize,
              ...(lineBold ? { bold: true } : {}),
              color: structuredClone(DEFAULT_TEXT_SOLID_COLOR),
            },
          ],
        };
      }),
      placeholder: {
        text: options.placeholderText ?? "双击输入内容",
      },
      style: {
        padding: options.padding ?? [4, 6],
        verticalAlign: options.verticalAlign ?? "center",
      },
    },
    $schema: "1",
  };
}

function createDmlPresetShape(params: {
  id: string;
  geom: "rect" | "roundRect" | "diamond" | "line";
  box: LayoutBox;
  fill: string;
  stroke: string;
  strokeWidth?: number;
  strokeDash?: number[];
  text?: string;
  fontSize?: number;
  subtitleFontSize?: number;
  bold?: boolean;
  textColor?: string;
  horizontalAlign?: "left" | "center" | "right";
  verticalAlign?: "top" | "center" | "bottom";
  padding?: [number, number];
}): Record<string, unknown> {
  const {
    id,
    geom,
    box,
    fill,
    stroke,
    strokeWidth = 1,
    strokeDash,
    text,
    fontSize = 14,
    subtitleFontSize,
    bold,
    textColor,
    horizontalAlign,
    verticalAlign,
    padding,
  } = params;
  return {
    ...createBaseShapeProps({ strokeWidth, sticky: 0, strokeDash }),
    id,
    type: "DMLPreset",
    geom,
    x: box.x,
    y: box.y,
    width: box.width,
    height: box.height,
    rectData: {
      x: box.x,
      y: box.y,
      width: box.width,
      height: box.height,
      angle: 0,
    },
    fill,
    stroke,
    ...(text !== undefined
      ? {
          text: createShapeRichText(text, {
            fontSize,
            subtitleFontSize,
            bold,
            color: textColor,
            horizontalAlign,
            verticalAlign,
            padding,
          }),
        }
      : {}),
  };
}

function createBoardTitleShape(
  title: string,
  box: LayoutBox,
  subtitle?: string,
): Record<string, unknown> {
  const fullText = subtitle ? `${title}\n${subtitle}` : title;
  return createDmlPresetShape({
    id: "board_title",
    geom: "rect",
    box,
    fill: "transparent",
    stroke: "transparent",
    strokeWidth: 0,
    text: fullText,
    fontSize: 18,
    ...(subtitle ? { subtitleFontSize: 12 } : {}),
    bold: true,
    textColor: "#1E293B",
    horizontalAlign: "left",
    verticalAlign: "center",
    padding: [2, 2],
  });
}

function createBoardFooterShape(
  footer: string,
  box: LayoutBox,
): Record<string, unknown> {
  return createDmlPresetShape({
    id: "board_footer",
    geom: "rect",
    box,
    fill: "transparent",
    stroke: "transparent",
    strokeWidth: 0,
    text: footer,
    fontSize: 11,
    bold: false,
    textColor: "#64748B",
    horizontalAlign: "left",
    verticalAlign: "center",
    padding: [2, 2],
  });
}

function getNodeBoxHeight(node: NormalizedWhiteboardSpec["nodes"][number]): number {
  const base = NODE_STYLE_BY_KIND[node.kind].height;
  if (node.kind !== "decision" && /\r?\n/.test(node.label)) {
    return Math.max(base, 54);
  }
  return base;
}

function createNodeShape(params: {
  node: NormalizedWhiteboardSpec["nodes"][number];
  index: number;
  columnX: number;
  columnWidth: number;
  y: number;
}): { shapeId: string; box: LayoutBox; shape: Record<string, unknown> } {
  const { node, index, columnX, columnWidth, y } = params;
  const style = NODE_STYLE_BY_KIND[node.kind];
  const nodeHeight = getNodeBoxHeight(node);
  const shapeId = `${NODE_ID_PREFIX}${index}`;
  const box: LayoutBox = {
    x: Math.round(columnX + (columnWidth - style.width) / 2),
    y,
    width: style.width,
    height: nodeHeight,
  };
  return {
    shapeId,
    box,
    shape: createDmlPresetShape({
      id: shapeId,
      geom: style.geom,
      box,
      fill: style.fill,
      stroke: style.stroke,
      text: node.label,
      fontSize: 13,
      subtitleFontSize: 11,
      bold: true,
      textColor: style.textColor,
    }),
  };
}

function placeVerticalNodeStack(params: {
  items: ReadonlyArray<{ node: NormalizedWhiteboardSpec["nodes"][number]; index: number }>;
  columnX: number;
  columnWidth: number;
  startY: number;
  gapY: number;
  shapes: Array<Record<string, unknown>>;
  nodePlacement: Map<string, { shapeId: string; box: LayoutBox }>;
}): void {
  const { items, columnX, columnWidth, gapY, shapes, nodePlacement } = params;
  let cursorY = params.startY;
  for (const { node, index } of items) {
    const placed = createNodeShape({ node, index, columnX, columnWidth, y: cursorY });
    nodePlacement.set(node.id, { shapeId: placed.shapeId, box: placed.box });
    shapes.push(placed.shape);
    cursorY += placed.box.height + gapY;
  }
}

type AnchorSideIndex = 0 | 1 | 2 | 3;

function selectAnchorSides(
  fromBox: LayoutBox,
  toBox: LayoutBox,
): { fromIndex: AnchorSideIndex; toIndex: AnchorSideIndex } {
  const srcCx = fromBox.x + fromBox.width / 2;
  const srcCy = fromBox.y + fromBox.height / 2;
  const dstCx = toBox.x + toBox.width / 2;
  const dstCy = toBox.y + toBox.height / 2;
  const dx = dstCx - srcCx;
  const dy = dstCy - srcCy;

  if (Math.abs(dx) >= Math.abs(dy)) {
    return dx >= 0
      ? { fromIndex: 1, toIndex: 3 }
      : { fromIndex: 3, toIndex: 1 };
  }
  return dy >= 0
    ? { fromIndex: 2, toIndex: 0 }
    : { fromIndex: 0, toIndex: 2 };
}

function getAnchorFallback(
  box: LayoutBox,
  index: AnchorSideIndex,
): { x: number; y: number } {
  switch (index) {
    case 0:
      return { x: Math.round(box.x + box.width / 2), y: Math.round(box.y) };
    case 1:
      return { x: Math.round(box.x + box.width), y: Math.round(box.y + box.height / 2) };
    case 2:
      return { x: Math.round(box.x + box.width / 2), y: Math.round(box.y + box.height) };
    case 3:
      return { x: Math.round(box.x), y: Math.round(box.y + box.height / 2) };
  }
}

interface SwimlaneConnectorContext {
  nodeCell: ReadonlyMap<string, { rowIdx: number; colIdx: number }>;
  nodeKind: ReadonlyMap<string, WhiteboardNodeKind>;
  laneXs: readonly number[];
  laneWidth: number;
  rowYs: readonly number[];
  rowHeights: readonly number[];
  stageCount: number;
  allNodeBoxes: ReadonlyArray<{ id: string; box: LayoutBox }>;
}

interface Point2D {
  x: number;
  y: number;
}

function hasVerticalObstacleBetween(
  srcId: string,
  dstId: string,
  srcBox: LayoutBox,
  dstBox: LayoutBox,
  allNodeBoxes: ReadonlyArray<{ id: string; box: LayoutBox }>,
): boolean {
  const minY = Math.min(srcBox.y + srcBox.height, dstBox.y + dstBox.height);
  const maxY = Math.max(srcBox.y, dstBox.y);
  const cx = srcBox.x + srcBox.width / 2;
  return allNodeBoxes.some(({ id, box }) => {
    if (id === srcId || id === dstId) return false;
    const overlapsX = box.x < cx + 10 && box.x + box.width > cx - 10;
    const strictlyBetweenY = box.y >= minY - 2 && box.y + box.height <= maxY + 2;
    return overlapsX && strictlyBetweenY;
  });
}

function routeSwimlaneEdge(
  edge: WhiteboardEdgeSpec,
  edges: readonly WhiteboardEdgeSpec[],
  source: { shapeId: string; box: LayoutBox },
  target: { shapeId: string; box: LayoutBox },
  ctx: SwimlaneConnectorContext,
): { fromIndex: AnchorSideIndex; toIndex: AnchorSideIndex; absWaypoints: Point2D[] } {
  const srcCell = ctx.nodeCell.get(edge.from);
  const dstCell = ctx.nodeCell.get(edge.to);
  if (!srcCell || !dstCell) {
    const { fromIndex, toIndex } = selectAnchorSides(source.box, target.box);
    return { fromIndex, toIndex, absWaypoints: [] };
  }

  const { rowIdx: sr, colIdx: sc } = srcCell;
  const { rowIdx: dr, colIdx: dc } = dstCell;
  const srcCx = Math.round(source.box.x + source.box.width / 2);
  const srcCy = Math.round(source.box.y + source.box.height / 2);
  const dstCx = Math.round(target.box.x + target.box.width / 2);
  const dstCy = Math.round(target.box.y + target.box.height / 2);
  const srcKind = ctx.nodeKind.get(edge.from) ?? "action";
  const dstKind = ctx.nodeKind.get(edge.to) ?? "action";

  // 1. 同行相邻泳道
  if (sr === dr && Math.abs(sc - dc) === 1) {
    if (Math.abs(srcCy - dstCy) <= 4) {
      const hasOpposite = edges.some(
        (other) => other.from === edge.to && other.to === edge.from,
      );
      if (hasOpposite && dc < sc) {
        const loopY = Math.round(
          Math.max(
            source.box.y + source.box.height,
            target.box.y + target.box.height,
          ) + 14,
        );
        return {
          fromIndex: 2,
          toIndex: 2,
          absWaypoints: [
            { x: srcCx, y: loopY },
            { x: dstCx, y: loopY },
          ],
        };
      }
      return dc > sc
        ? { fromIndex: 1, toIndex: 3, absWaypoints: [] }
        : { fromIndex: 3, toIndex: 1, absWaypoints: [] };
    }
    if (dstCy < srcCy && srcKind === "decision" && dc < sc) {
      return { fromIndex: 0, toIndex: 1, absWaypoints: [{ x: srcCx, y: dstCy }] };
    }
    if (dstCy > srcCy && srcKind === "decision") {
      return dc > sc
        ? { fromIndex: 2, toIndex: 3, absWaypoints: [{ x: srcCx, y: dstCy }] }
        : { fromIndex: 2, toIndex: 1, absWaypoints: [{ x: srcCx, y: dstCy }] };
    }
    const fromIndex: AnchorSideIndex = dc > sc ? 1 : 3;
    const toIndex: AnchorSideIndex = dc > sc ? 3 : 1;
    const fromPt = getAnchorFallback(source.box, fromIndex);
    const toPt = getAnchorFallback(target.box, toIndex);
    const midX = Math.round((fromPt.x + toPt.x) / 2);
    return {
      fromIndex,
      toIndex,
      absWaypoints: [
        { x: midX, y: srcCy },
        { x: midX, y: dstCy },
      ],
    };
  }

  // 2. 同列泳道
  if (sc === dc) {
    const blocked = hasVerticalObstacleBetween(
      edge.from,
      edge.to,
      source.box,
      target.box,
      ctx.allNodeBoxes,
    );
    if (!blocked) {
      return dstCy >= srcCy
        ? { fromIndex: 2, toIndex: 0, absWaypoints: [] }
        : { fromIndex: 0, toIndex: 2, absWaypoints: [] };
    }
    const channelX = Math.round((ctx.laneXs[sc] ?? source.box.x) + ctx.laneWidth - 10);
    const gutterY = Math.round((ctx.rowYs[dr] ?? target.box.y) + 13);
    return {
      fromIndex: 1,
      toIndex: 0,
      absWaypoints: [
        { x: channelX, y: srcCy },
        { x: channelX, y: gutterY },
        { x: dstCx, y: gutterY },
      ],
    };
  }

  // 3. 跨行跨列
  if (dr < sr) {
    // 向上回退流转（如复验退回修复）
    const toIndex: AnchorSideIndex = dc < sc ? 1 : 3;
    return {
      fromIndex: 0,
      toIndex,
      absWaypoints: [{ x: srcCx, y: dstCy }],
    };
  }

  // 向下流转（dr > sr）
  const gutterY = Math.round((ctx.rowYs[dr] ?? target.box.y) + 13);
  if (srcKind === "decision") {
    if (dc > sc) {
      return {
        fromIndex: 1,
        toIndex: 0,
        absWaypoints: [{ x: dstCx, y: srcCy }],
      };
    }
    const channelX = Math.round((ctx.laneXs[sc] ?? source.box.x) + ctx.laneWidth - 10);
    return {
      fromIndex: 1,
      toIndex: 0,
      absWaypoints: [
        { x: channelX, y: srcCy },
        { x: channelX, y: gutterY },
        { x: dstCx, y: gutterY },
      ],
    };
  }

  // 末行汇总 L 型折线（如测试复验 -> 开发登记归并）
  const hasSameRowIncomingFromRight = edges.some((other) => {
    if (other.to !== edge.to || other.from === edge.from) return false;
    const otherCell = ctx.nodeCell.get(other.from);
    return otherCell !== undefined && otherCell.rowIdx === dr && otherCell.colIdx > dc;
  });
  if (
    dr === ctx.stageCount - 1 &&
    Math.abs(sc - dc) === 1 &&
    dstKind !== "decision" &&
    !hasSameRowIncomingFromRight
  ) {
    return {
      fromIndex: 2,
      toIndex: dc < sc ? 1 : 3,
      absWaypoints: [{ x: srcCx, y: dstCy }],
    };
  }

  // 非末行跨列下行（经目标行上方走廊 Z 型正交入顶）
  return {
    fromIndex: 2,
    toIndex: 0,
    absWaypoints: [
      { x: srcCx, y: gutterY },
      { x: dstCx, y: gutterY },
    ],
  };
}

function buildConnectorShapes(
  edges: readonly WhiteboardEdgeSpec[],
  nodePlacement: ReadonlyMap<string, { shapeId: string; box: LayoutBox }>,
  markerPrefix: string,
  swimlaneCtx?: SwimlaneConnectorContext,
): Array<Record<string, unknown>> {
  return edges.map((edge, idx) => {
    const source = nodePlacement.get(edge.from)!;
    const target = nodePlacement.get(edge.to)!;

    let fromIndex: AnchorSideIndex;
    let toIndex: AnchorSideIndex;
    let absWaypoints: Point2D[] = [];

    if (swimlaneCtx) {
      const routed = routeSwimlaneEdge(edge, edges, source, target, swimlaneCtx);
      fromIndex = routed.fromIndex;
      toIndex = routed.toIndex;
      absWaypoints = routed.absWaypoints;
    } else {
      const selected = selectAnchorSides(source.box, target.box);
      fromIndex = selected.fromIndex;
      toIndex = selected.toIndex;
      const fp = getAnchorFallback(source.box, fromIndex);
      const tp = getAnchorFallback(target.box, toIndex);
      if (fp.x !== tp.x && fp.y !== tp.y) {
        if (fromIndex === 1 || fromIndex === 3) {
          const midX = Math.round((fp.x + tp.x) / 2);
          absWaypoints = [
            { x: midX, y: fp.y },
            { x: midX, y: tp.y },
          ];
        } else {
          const midY = Math.round((fp.y + tp.y) / 2);
          absWaypoints = [
            { x: fp.x, y: midY },
            { x: tp.x, y: midY },
          ];
        }
      }
    }

    const fromPt = getAnchorFallback(source.box, fromIndex);
    const toPt = getAnchorFallback(target.box, toIndex);
    const allPts = [fromPt, ...absWaypoints, toPt];
    const x = Math.min(...allPts.map((p) => p.x));
    const y = Math.min(...allPts.map((p) => p.y));
    const width = Math.max(...allPts.map((p) => p.x)) - x;
    const height = Math.max(...allPts.map((p) => p.y)) - y;
    const strokeDash = edge.style === "dashed" ? [6, 4] : [];

    return {
      ...createBaseShapeProps({ strokeWidth: 1.6, sticky: 0, strokeDash }),
      id: `${EDGE_ID_PREFIX}${idx}`,
      type: "polyLine",
      x,
      y,
      width,
      height,
      fill: "",
      stroke: edge.color ?? "#334155",
      from: {
        id: source.shapeId,
        index: fromIndex,
        edgeRatio: 0.5,
        fallback: { x: fromPt.x - x, y: fromPt.y - y },
      },
      to: {
        id: target.shapeId,
        index: toIndex,
        edgeRatio: 0.5,
        fallback: { x: toPt.x - x, y: toPt.y - y },
      },
      throughPoints: absWaypoints.map((p) => ({ x: p.x - x, y: p.y - y })),
      fromMarker: null,
      toMarker: {
        type: "ArrowMarker",
        id: `${markerPrefix}_arrow_${idx}`,
        content: { size: 6 },
      },
      textOffset: { x: 0, y: 0 },
      ...(edge.label
        ? {
            text: createShapeRichText(edge.label, {
              fontSize: 10,
              color: edge.color ?? "#4E5969",
              padding: [1, 3],
            }),
          }
        : {}),
    };
  });
}

function layoutGroupTitle(title: string, maxWidth: number) {
  const maxLineLength = Math.floor((maxWidth - 4) / GROUP_TITLE_FONT_SIZE);
  const segmenter = new Intl.Segmenter();
  const lines: string[] = [];
  let longestLine = 0;
  for (const paragraph of title.split(/\r?\n/)) {
    const characters = Array.from(segmenter.segment(paragraph), ({ segment }) => segment);
    for (let start = 0; start < characters.length; start += maxLineLength) {
      const line = characters.slice(start, start + maxLineLength);
      longestLine = Math.max(longestLine, line.length);
      lines.push(line.join(""));
    }
  }
  return {
    text: lines.join("\n"),
    width: longestLine * GROUP_TITLE_FONT_SIZE + 4,
    height: lines.length * (GROUP_TITLE_FONT_SIZE + 4) + 1,
  };
}

function createGroupShapes(
  index: number,
  playOrder: number,
  title: ReturnType<typeof layoutGroupTitle>,
  box: LayoutBox,
  memberIds: readonly string[],
): Array<Record<string, unknown>> {
  const titleId = `${GROUP_TITLE_ID_PREFIX}${index}`;
  return [
    {
      ...createBaseShapeProps({ strokeWidth: 1.5, sticky: -1 }),
      id: `${GROUP_FRAME_ID_PREFIX}${index}`,
      type: "frame",
      playOrder,
      titleHeight: GROUP_HANDLE_HEIGHT,
      titleWidth: title.width,
      shapes: [titleId, ...memberIds],
      ...box,
      fill: "#F8FAFD",
      stroke: "#334155",
      text: createShapeRichText(title.text, {
        fontSize: GROUP_TITLE_FONT_SIZE,
        horizontalAlign: "left",
        verticalAlign: "top",
        placeholderText: "",
      }),
    },
    // 原生框架标题在阅读态隐藏，框内的可见标题图元会随框一起移动。
    createDmlPresetShape({
      id: titleId,
      geom: "rect",
      box: { x: box.x + 8, y: box.y + 2, width: title.width, height: title.height },
      fill: "transparent",
      stroke: "transparent",
      strokeWidth: 0,
      text: title.text,
      fontSize: GROUP_TITLE_FONT_SIZE,
      bold: true,
      horizontalAlign: "left",
      padding: [0, 0],
    }),
  ];
}

function layoutSwimlaneShapes(
  spec: NormalizedWhiteboardSpec,
  markerPrefix: string,
): Array<Record<string, unknown>> {
  const ORIGIN_X = 12;
  const ORIGIN_Y = 8;
  const TITLE_HEIGHT = spec.subtitle ? 44 : 30;
  const TITLE_GAP = 12;
  const STAGE_COL_WIDTH = 120;
  const COL_GAP = 0;
  const LANE_COL_WIDTH = 304;
  const LANE_GAP = 0;
  const LANE_HEADER_HEIGHT = 36;
  const HEADER_BODY_GAP = 0;
  const ROW_GAP = 0;
  const ROW_PADDING_Y = 22;
  const NODE_GAP_Y = 14;
  const MIN_ROW_HEIGHT = 104;
  const FRAME_BOTTOM_PADDING = 0;
  const showGridLines = spec.showGridLines !== false;
  const gridStrokeWidth = showGridLines ? 1 : 0;

  const tableTopY = spec.title ? ORIGIN_Y + TITLE_HEIGHT + TITLE_GAP : ORIGIN_Y;
  const stageColX = ORIGIN_X;
  const laneXs = spec.lanes.map(
    (_, colIdx) =>
      ORIGIN_X + STAGE_COL_WIDTH + COL_GAP + colIdx * (LANE_COL_WIDTH + LANE_GAP),
  );
  const totalWidth =
    STAGE_COL_WIDTH +
    COL_GAP +
    spec.lanes.length * LANE_COL_WIDTH +
    Math.max(0, spec.lanes.length - 1) * LANE_GAP;

  const laneIdxById = new Map<string, number>(
    spec.lanes.map((lane, idx) => [lane.id, idx]),
  );
  const stageIdxById = new Map<string, number>(
    spec.stages.map((stage, idx) => [stage.id, idx]),
  );
  const titlePaddingByRow = new Array<number>(spec.stages.length).fill(0);
  const groupLayouts = (spec.groups ?? []).map((group) => {
    const firstColumn = laneIdxById.get(group.startLaneId)!;
    const lastColumn = laneIdxById.get(group.endLaneId)!;
    const firstColumnX = laneXs[firstColumn]!;
    const lastColumnX = laneXs[lastColumn]!;
    const firstRow = stageIdxById.get(group.startStageId)!;
    const lastRow = stageIdxById.get(group.endStageId)!;
    const width = lastColumnX + LANE_COL_WIDTH - firstColumnX - 8;
    const title = layoutGroupTitle(group.title, width - 16);
    const titlePadding = GROUP_TOP_INSET - 2 + title.height - GROUP_TITLE_MIN_HEIGHT;
    titlePaddingByRow[firstRow] = Math.max(titlePaddingByRow[firstRow]!, titlePadding);
    return { x: firstColumnX + 4, width, firstColumn, lastColumn, firstRow, lastRow, title };
  });
  const nodeCell = new Map<string, { rowIdx: number; colIdx: number }>();
  const nodeKind = new Map<string, WhiteboardNodeKind>();

  // 按 (stageId, laneId) 分组节点并保持原始顺序
  const cellNodes = new Map<string, Array<{ node: NormalizedWhiteboardSpec["nodes"][number]; index: number }>>();
  spec.nodes.forEach((node, index) => {
    nodeCell.set(node.id, {
      rowIdx: stageIdxById.get(node.stageId!)!,
      colIdx: laneIdxById.get(node.laneId!)!,
    });
    nodeKind.set(node.id, node.kind);
    const key = `${node.stageId!}::${node.laneId!}`;
    const bucket = cellNodes.get(key);
    if (bucket) {
      bucket.push({ node, index });
    } else {
      cellNodes.set(key, [{ node, index }]);
    }
  });

  // 预判各行是否需要额外预留底部回环或顶部进线通道，避免与横向虚线分隔线重叠
  const hasBottomLoop = new Array<boolean>(spec.stages.length).fill(false);
  const hasTopGutter = new Array<boolean>(spec.stages.length).fill(false);
  for (const edge of spec.edges) {
    const srcCell = nodeCell.get(edge.from);
    const dstCell = nodeCell.get(edge.to);
    if (!srcCell || !dstCell) continue;
    const { rowIdx: sr, colIdx: sc } = srcCell;
    const { rowIdx: dr, colIdx: dc } = dstCell;
    const srcKind = nodeKind.get(edge.from) ?? "action";
    const dstKind = nodeKind.get(edge.to) ?? "action";

    if (sr === dr && Math.abs(sc - dc) === 1 && dc < sc) {
      const hasOpposite = spec.edges.some(
        (other) => other.from === edge.to && other.to === edge.from,
      );
      if (hasOpposite) {
        hasBottomLoop[sr] = true;
      }
    }

    if (sc === dc && dr > sr + 1) {
      const hasMiddleNode = spec.nodes.some((n) => {
        const c = nodeCell.get(n.id);
        return c !== undefined && c.colIdx === sc && c.rowIdx > sr && c.rowIdx < dr;
      });
      if (hasMiddleNode) {
        hasTopGutter[dr] = true;
      }
    } else if (sc !== dc && dr > sr) {
      if (srcKind === "decision") {
        if (dc < sc) {
          hasTopGutter[dr] = true;
        }
      } else {
        const hasSameRowIncomingFromRight = spec.edges.some((other) => {
          if (other.to !== edge.to || other.from === edge.from) return false;
          const otherCell = nodeCell.get(other.from);
          return otherCell !== undefined && otherCell.rowIdx === dr && otherCell.colIdx > dc;
        });
        const isLastRowLShape =
          dr === spec.stages.length - 1 &&
          Math.abs(sc - dc) === 1 &&
          dstKind !== "decision" &&
          !hasSameRowIncomingFromRight;
        if (!isLastRowLShape) {
          hasTopGutter[dr] = true;
        }
      }
    }
  }

  // 按每行内各格最大堆叠高度 + 上下通道预留计算行高
  const rowBaseHeights: number[] = [];
  const rowExtraTops: number[] = [];
  const rowHeights = spec.stages.map((stage, rowIdx) => {
    let maxStackHeight = 0;
    for (const lane of spec.lanes) {
      const items = cellNodes.get(`${stage.id}::${lane.id}`) ?? [];
      if (items.length === 0) continue;
      const stackHeight =
        items.reduce((sum, item) => sum + getNodeBoxHeight(item.node), 0) +
        (items.length - 1) * NODE_GAP_Y;
      if (stackHeight > maxStackHeight) {
        maxStackHeight = stackHeight;
      }
    }
    const baseHeight = Math.max(MIN_ROW_HEIGHT, maxStackHeight + ROW_PADDING_Y * 2);
    const routingTop =
      hasTopGutter[rowIdx] && (baseHeight - maxStackHeight) / 2 < 26 ? 10 : 0;
    const extraTop = routingTop + titlePaddingByRow[rowIdx]!;
    const extraBottom = hasBottomLoop[rowIdx] ? 26 : 0;
    rowBaseHeights.push(baseHeight);
    rowExtraTops.push(extraTop);
    return baseHeight + extraTop + extraBottom;
  });

  const bodyTopY = tableTopY + LANE_HEADER_HEIGHT + HEADER_BODY_GAP;
  const rowYs: number[] = [];
  let cursorRowY = bodyTopY;
  for (let r = 0; r < rowHeights.length; r += 1) {
    rowYs.push(cursorRowY);
    cursorRowY += rowHeights[r]! + ROW_GAP;
  }

  const totalBodyHeight =
    rowHeights.reduce((sum, h) => sum + h, 0) +
    Math.max(0, rowHeights.length - 1) * ROW_GAP;
  const totalTableHeight =
    LANE_HEADER_HEIGHT + HEADER_BODY_GAP + totalBodyHeight + FRAME_BOTTOM_PADDING;

  const shapes: Array<Record<string, unknown>> = [];

  // 1. 分组布局用独立的线段绘制列边界，给原生框架的标题手柄留出操作空间。
  const hasGroups = groupLayouts.length > 0;
  spec.lanes.forEach((lane, colIdx) => {
    if (hasGroups) return;
    const palette = LANE_PALETTE[colIdx % LANE_PALETTE.length]!;
    const frameFill = lane.color ? "#FAFBFC" : palette.frameFill;
    const box = { x: laneXs[colIdx]!, y: tableTopY, width: LANE_COL_WIDTH, height: totalTableHeight };
    if (!showGridLines) {
      // 钉钉会为原生 frame 补绘默认描边，改用无描边矩形保留列底色。
      shapes.push(createDmlPresetShape({
        id: `lane_background_${colIdx}`,
        geom: "rect",
        box,
        fill: frameFill,
        stroke: "transparent",
        strokeWidth: 0,
      }));
      return;
    }
    shapes.push({
      ...createBaseShapeProps({ strokeWidth: 1, sticky: -1 }),
      id: `lane_frame_${colIdx}`,
      type: "frame",
      playOrder: colIdx + 1,
      titleHeight: 0,
      titleWidth: 0,
      ...box,
      fill: frameFill,
      stroke: lane.color ?? palette.stroke,
      text: createShapeRichText("", {
        fontSize: 12,
        horizontalAlign: "left",
        verticalAlign: "top",
        placeholderText: "",
      }),
    });
  });

  // 2. 可选顶置标题条（无边框，支持可选副标题）
  if (spec.title) {
    shapes.push(
      createBoardTitleShape(
        spec.title,
        {
          x: ORIGIN_X,
          y: ORIGIN_Y,
          width: totalWidth,
          height: TITLE_HEIGHT,
        },
        spec.subtitle,
      ),
    );
  }

  // 3. 左上角流程环节列头
  shapes.push(
    createDmlPresetShape({
      id: "stage_header",
      geom: "rect",
      box: { x: stageColX, y: tableTopY, width: STAGE_COL_WIDTH, height: LANE_HEADER_HEIGHT },
      fill: "#E4ECF5",
      stroke: showGridLines ? "#CBD5E1" : "transparent",
      strokeWidth: gridStrokeWidth,
      text: SWIMLANE_STAGE_CORNER_TEXT,
      fontSize: 14,
      bold: true,
      textColor: "#1E293B",
    }),
  );

  // 4. 顶部常驻可见的 DMLPreset(rect) 泳道列头标题条（规避非选中预览态 frame 标题隐藏陷阱）
  spec.lanes.forEach((lane, colIdx) => {
    const palette = LANE_PALETTE[colIdx % LANE_PALETTE.length]!;
    const stroke = showGridLines ? (lane.color ?? palette.stroke) : "transparent";
    const headerFill = lane.color ? "#F2F6FF" : palette.headerFill;
    const headerText = lane.color ?? palette.headerText;
    shapes.push(
      createDmlPresetShape({
        id: `lane_header_${colIdx}`,
        geom: "rect",
        box: {
          x: laneXs[colIdx]!,
          y: tableTopY,
          width: LANE_COL_WIDTH,
          height: LANE_HEADER_HEIGHT,
        },
        fill: headerFill,
        stroke,
        strokeWidth: gridStrokeWidth,
        text: lane.title,
        fontSize: 15,
        bold: true,
        textColor: headerText,
      }),
    );
  });

  // 5. 左侧流程环节单元格（内部无横向实线框，由后续虚线分隔线贯穿全表）
  spec.stages.forEach((stage, rowIdx) => {
    shapes.push(
      createDmlPresetShape({
        id: `stage_cell_${rowIdx}`,
        geom: "rect",
        box: {
          x: stageColX,
          y: rowYs[rowIdx]!,
          width: STAGE_COL_WIDTH,
          height: rowHeights[rowIdx]!,
        },
        fill: "#F3F6FA",
        stroke: "transparent",
        strokeWidth: 0,
        text: stage.title,
        fontSize: 14,
        bold: true,
        textColor: "#1E293B",
      }),
    );
  });

  groupLayouts.forEach(({ x, width, firstColumn, lastColumn, firstRow, lastRow, title }, index) => {
    const firstRowY = rowYs[firstRow]!;
    const lastRowBottom = rowYs[lastRow]! + rowHeights[lastRow]!;
    const playOrder = index + 1;
    const memberIds: string[] = [];
    const memberNodeIds = new Set<string>();
    spec.nodes.forEach((node, nodeIndex) => {
      const { rowIdx, colIdx } = nodeCell.get(node.id)!;
      if (rowIdx >= firstRow && rowIdx <= lastRow && colIdx >= firstColumn && colIdx <= lastColumn) {
        memberNodeIds.add(node.id);
        memberIds.push(`${NODE_ID_PREFIX}${nodeIndex}`);
      }
    });
    // 原生框架只带动框内连线。跨框连线留在页面上，通过磁吸锚点跟随端点。
    spec.edges.forEach(({ from, to }, edgeIndex) => {
      if (memberNodeIds.has(from) && memberNodeIds.has(to)) {
        memberIds.push(`${EDGE_ID_PREFIX}${edgeIndex}`);
      }
    });
    shapes.push(...createGroupShapes(index, playOrder, title, {
      x,
      y: firstRowY + GROUP_TOP_INSET,
      width,
      height: lastRowBottom - firstRowY - GROUP_TOP_INSET - 2,
    }, memberIds));
  });

  // 5b. 网格线叠在框架底色之上，框架与节点位置不随网格线开关改变。
  if (showGridLines) {
    const bodyBottomY = bodyTopY + totalBodyHeight;
    if (hasGroups) {
      spec.lanes.forEach((lane, colIdx) => {
        const x = laneXs[colIdx]!;
        const palette = LANE_PALETTE[colIdx % LANE_PALETTE.length]!;
        const stroke = lane.color ?? palette.stroke;
        const borders = [
          { id: `lane_border_left_${colIdx}`, box: { x, y: bodyTopY, width: 0, height: totalBodyHeight } },
          { id: `lane_border_bottom_${colIdx}`, box: { x, y: bodyBottomY, width: LANE_COL_WIDTH, height: 0 } },
        ];
        if (colIdx === spec.lanes.length - 1) {
          borders.push({
            id: "lane_border_right",
            box: { x: x + LANE_COL_WIDTH, y: bodyTopY, width: 0, height: totalBodyHeight },
          });
        }
        for (const { id, box } of borders) {
          shapes.push(createDmlPresetShape({ id, geom: "line", box, fill: "transparent", stroke }));
        }
      });
    }
    shapes.push(
      createDmlPresetShape({
        id: "stage_border_left",
        geom: "line",
        box: { x: stageColX, y: bodyTopY, width: 0, height: totalBodyHeight },
        fill: "transparent",
        stroke: "#CBD5E1",
      }),
      createDmlPresetShape({
        id: "stage_border_bottom",
        geom: "line",
        box: { x: stageColX, y: bodyBottomY, width: STAGE_COL_WIDTH, height: 0 },
        fill: "transparent",
        stroke: "#CBD5E1",
      }),
    );
    for (let rowIdx = 1; rowIdx < spec.stages.length; rowIdx += 1) {
      shapes.push(
        createDmlPresetShape({
          id: `row_divider_${rowIdx}`,
          geom: "line",
          box: { x: stageColX, y: rowYs[rowIdx]!, width: totalWidth, height: 0 },
          fill: "transparent",
          stroke: "#CBD5E1",
          strokeDash: [5, 4],
        }),
      );
    }
  }

  // 6. 动作与判断节点（同格多节点纵向等距无重叠排布）
  const nodePlacement = new Map<string, { shapeId: string; box: LayoutBox }>();
  const allNodeBoxes: Array<{ id: string; box: LayoutBox }> = [];

  spec.stages.forEach((stage, rowIdx) => {
    const baseHeight = rowBaseHeights[rowIdx]!;
    const extraTop = rowExtraTops[rowIdx]!;
    spec.lanes.forEach((lane, colIdx) => {
      const items = cellNodes.get(`${stage.id}::${lane.id}`) ?? [];
      if (items.length === 0) return;

      const totalStackHeight =
        items.reduce((sum, item) => sum + getNodeBoxHeight(item.node), 0) +
        (items.length - 1) * NODE_GAP_Y;
      const startY = Math.round(
        rowYs[rowIdx]! + extraTop + (baseHeight - totalStackHeight) / 2,
      );
      placeVerticalNodeStack({
        items,
        columnX: laneXs[colIdx]!,
        columnWidth: LANE_COL_WIDTH,
        startY,
        gapY: NODE_GAP_Y,
        shapes,
        nodePlacement,
      });
      for (const item of items) {
        const placed = nodePlacement.get(item.node.id);
        if (placed) {
          allNodeBoxes.push({ id: item.node.id, box: placed.box });
        }
      }
    });
  });

  // 7. 可选底部说明脚注
  if (spec.footer) {
    shapes.push(
      createBoardFooterShape(spec.footer, {
        x: ORIGIN_X,
        y: tableTopY + totalTableHeight + 8,
        width: totalWidth,
        height: 24,
      }),
    );
  }

  // 8. 跨泳道正交避障磁吸箭头连线
  shapes.push(
    ...buildConnectorShapes(spec.edges, nodePlacement, markerPrefix, {
      nodeCell,
      nodeKind,
      laneXs,
      laneWidth: LANE_COL_WIDTH,
      rowYs,
      rowHeights,
      stageCount: spec.stages.length,
      allNodeBoxes,
    }),
  );
  return shapes;
}

function assignFlowLayers(
  nodes: readonly NormalizedWhiteboardSpec["nodes"][number][],
  edges: readonly WhiteboardEdgeSpec[],
): Map<string, number> {
  const orderIndex = new Map<string, number>();
  const adjacency = new Map<string, string[]>();
  const predecessors = new Map<string, string[]>();
  const inDegree = new Map<string, number>();

  for (let i = 0; i < nodes.length; i += 1) {
    const id = nodes[i]!.id;
    orderIndex.set(id, i);
    adjacency.set(id, []);
    predecessors.set(id, []);
    inDegree.set(id, 0);
  }

  const seenEdge = new Set<string>();
  for (const edge of edges) {
    const edgeKey = `${edge.from}->${edge.to}`;
    if (seenEdge.has(edgeKey)) continue;
    seenEdge.add(edgeKey);
    adjacency.get(edge.from)!.push(edge.to);
    predecessors.get(edge.to)!.push(edge.from);
    inDegree.set(edge.to, (inDegree.get(edge.to) ?? 0) + 1);
  }

  const layerByNode = new Map<string, number>();
  const visited = new Set<string>();

  const drainReadyQueue = (queue: string[]): void => {
    while (queue.length > 0) {
      queue.sort((a, b) => (orderIndex.get(a) ?? 0) - (orderIndex.get(b) ?? 0));
      const curr = queue.shift()!;
      if (visited.has(curr)) continue;
      visited.add(curr);

      let layer = 0;
      for (const pred of predecessors.get(curr) ?? []) {
        const predLayer = layerByNode.get(pred);
        if (predLayer !== undefined) {
          layer = Math.max(layer, predLayer + 1);
        }
      }
      layerByNode.set(curr, layer);

      for (const next of adjacency.get(curr) ?? []) {
        if (visited.has(next)) continue;
        const remaining = (inDegree.get(next) ?? 0) - 1;
        inDegree.set(next, remaining);
        if (remaining <= 0) {
          queue.push(next);
        }
      }
    }
  };

  // 先处理全部入度为 0 的节点
  const initialReady = nodes
    .filter((n) => (inDegree.get(n.id) ?? 0) === 0)
    .map((n) => n.id);
  drainReadyQueue(initialReady);

  // 环路安全兜底：仍有未访问节点时，按最小剩余入度 + 输入顺序破环推进
  while (visited.size < nodes.length) {
    let pick: string | undefined;
    let bestInDeg = Number.POSITIVE_INFINITY;
    for (const node of nodes) {
      if (visited.has(node.id)) continue;
      const deg = inDegree.get(node.id) ?? 0;
      if (deg < bestInDeg) {
        bestInDeg = deg;
        pick = node.id;
      }
    }
    if (!pick) break;
    drainReadyQueue([pick]);
  }

  return layerByNode;
}

function layoutFlowShapes(
  spec: NormalizedWhiteboardSpec,
  markerPrefix: string,
): Array<Record<string, unknown>> {
  const ORIGIN_X = 40;
  const ORIGIN_Y = 40;
  const TITLE_HEIGHT = 48;
  const TITLE_GAP = 20;
  const COL_WIDTH = 180;
  const COL_GAP = 80;
  const ROW_GAP = 32;

  const layerByNode = assignFlowLayers(spec.nodes, spec.edges);
  const columns = new Map<number, Array<{ node: NormalizedWhiteboardSpec["nodes"][number]; index: number }>>();
  let maxLayer = 0;

  spec.nodes.forEach((node, index) => {
    const layer = layerByNode.get(node.id) ?? 0;
    if (layer > maxLayer) maxLayer = layer;
    const col = columns.get(layer);
    if (col) {
      col.push({ node, index });
    } else {
      columns.set(layer, [{ node, index }]);
    }
  });

  const colCount = maxLayer + 1;
  const totalWidth = Math.max(
    COL_WIDTH,
    colCount * COL_WIDTH + Math.max(0, colCount - 1) * COL_GAP,
  );
  const bodyTopY = spec.title ? ORIGIN_Y + TITLE_HEIGHT + TITLE_GAP : ORIGIN_Y;

  const colHeights: number[] = [];
  for (let colIdx = 0; colIdx < colCount; colIdx += 1) {
    const items = columns.get(colIdx) ?? [];
    const h =
      items.length === 0
        ? 0
        : items.reduce((sum, item) => sum + getNodeBoxHeight(item.node), 0) +
          (items.length - 1) * ROW_GAP;
    colHeights.push(h);
  }
  const maxColHeight = Math.max(0, ...colHeights);

  const shapes: Array<Record<string, unknown>> = [];
  if (spec.title) {
    shapes.push(
      createBoardTitleShape(spec.title, {
        x: ORIGIN_X,
        y: ORIGIN_Y,
        width: totalWidth,
        height: TITLE_HEIGHT,
      }),
    );
  }

  const nodePlacement = new Map<string, { shapeId: string; box: LayoutBox }>();
  for (let colIdx = 0; colIdx < colCount; colIdx += 1) {
    const items = columns.get(colIdx) ?? [];
    if (items.length === 0) continue;

    const colX = ORIGIN_X + colIdx * (COL_WIDTH + COL_GAP);
    const startY = Math.round(bodyTopY + (maxColHeight - colHeights[colIdx]!) / 2);
    placeVerticalNodeStack({
      items,
      columnX: colX,
      columnWidth: COL_WIDTH,
      startY,
      gapY: ROW_GAP,
      shapes,
      nodePlacement,
    });
  }

  shapes.push(...buildConnectorShapes(spec.edges, nodePlacement, markerPrefix));
  return shapes;
}

const RECOMMENDED_CARD_BASE_WIDTH = 762;

function computeRecommendedCardHeight(
  stageWidth: number,
  stageHeight: number,
): number {
  const scaled = Math.round((RECOMMENDED_CARD_BASE_WIDTH * stageHeight) / stageWidth);
  return Math.max(MIN_CARD_HEIGHT, Math.min(MAX_CARD_HEIGHT, scaled));
}

export function extractWhiteboardSpecSource(rawInput: string): string {
  const trimmed = rawInput.trim();
  const fenceMatch =
    /^```(?:dingtalk-whiteboard|whiteboard)[ \t]*\r?\n([\s\S]*?)\r?\n```$/m.exec(
      trimmed,
    );
  if (fenceMatch && typeof fenceMatch[1] === "string") {
    return fenceMatch[1];
  }
  return rawInput;
}

function buildWhiteboardStageData(
  spec: NormalizedWhiteboardSpec,
  markerPrefix: string,
): {
  shapes: Array<Record<string, unknown>>;
  stageWidth: number;
  stageHeight: number;
  stage: Record<string, unknown>;
  summary: WhiteboardPreviewSummary;
} {
  const shapes =
    spec.layout === "swimlane"
      ? layoutSwimlaneShapes(spec, markerPrefix)
      : layoutFlowShapes(spec, markerPrefix);
  const stageWidth = Math.max(
    400,
    ...shapes.map(
      (s) =>
        (typeof s.x === "number" ? s.x : 0) +
        (typeof s.width === "number" ? s.width : 0) +
        12,
    ),
  );
  const stageHeight = Math.max(
    240,
    ...shapes.map(
      (s) =>
        (typeof s.y === "number" ? s.y : 0) +
        (typeof s.height === "number" ? s.height : 0) +
        10,
    ),
  );

  const stage: Record<string, unknown> = {
    id: "stage",
    version: "2.0.0",
    title: spec.title ?? "",
    description: "",
    background: null,
    dpi: 96,
    width: stageWidth,
    height: stageHeight,
    themes: structuredClone(DEFAULT_WHITEBOARD_THEMES),
    masters: [],
    pages: [
      {
        id: "page",
        type: "page",
        masterId: "",
        description: "",
        background: null,
        themeId: "default",
        colors: null,
        transition: {},
        animations: [],
        skip: false,
        shapes,
        role: null,
        extras: {},
      },
    ],
    extras: {},
  };

  const summary: WhiteboardPreviewSummary = {
    layout: spec.layout,
    ...(spec.title ? { title: spec.title } : {}),
    height: spec.height,
    stageWidth,
    stageHeight,
    recommendedHeight: computeRecommendedCardHeight(stageWidth, stageHeight),
    laneCount: spec.lanes.length,
    stageCount: spec.stages.length,
    nodeCount: spec.nodes.length,
    edgeCount: spec.edges.length,
    ...(spec.lanes.length > 0 ? { lanes: spec.lanes.map((l) => l.title) } : {}),
    ...(spec.stages.length > 0 ? { stages: spec.stages.map((s) => s.title) } : {}),
  };

  return { shapes, stageWidth, stageHeight, stage, summary };
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function extractRichTextLines(
  richText: unknown,
): Array<{ text: string; fontSize: number; bold: boolean; horizontalAlign: string }> {
  if (!isPlainObject(richText)) {
    return [];
  }
  const root = isPlainObject(richText.default) ? richText.default : richText;
  const paragraphs = Array.isArray(root.children) ? root.children : [];
  const result: Array<{
    text: string;
    fontSize: number;
    bold: boolean;
    horizontalAlign: string;
  }> = [];
  for (const paragraph of paragraphs) {
    if (!isPlainObject(paragraph)) continue;
    const spans = Array.isArray(paragraph.children) ? paragraph.children : [];
    const text = spans
      .map((span) => (isPlainObject(span) && typeof span.text === "string" ? span.text : ""))
      .join("");
    if (text.trim().length === 0) continue;
    const firstSpan = isPlainObject(spans[0]) ? spans[0] : undefined;
    result.push({
      text,
      fontSize:
        typeof firstSpan?.fontSize === "number" ? firstSpan.fontSize : 12,
      bold: Boolean(firstSpan?.bold),
      horizontalAlign:
        typeof paragraph.horizontalAlign === "string"
          ? paragraph.horizontalAlign
          : "center",
    });
  }
  return result;
}

function renderSvgRichText(
  lines: ReadonlyArray<{
    text: string;
    fontSize: number;
    bold: boolean;
    horizontalAlign: string;
  }>,
  box: LayoutBox,
  textColor: string,
): string {
  if (lines.length === 0) {
    return "";
  }
  const lineSpacing = 4;
  const totalTextHeight =
    lines.reduce((sum, l) => sum + l.fontSize, 0) +
    Math.max(0, lines.length - 1) * lineSpacing;
  let cursorY = box.y + (box.height - totalTextHeight) / 2;
  const out: string[] = [];
  for (const line of lines) {
    const baselineY = cursorY + line.fontSize * 0.82;
    const isLeft = line.horizontalAlign === "left";
    const textX = isLeft ? box.x + 4 : box.x + box.width / 2;
    const anchor = isLeft ? "start" : "middle";
    const weight = line.bold ? ' font-weight="600"' : "";
    out.push(
      `<text x="${textX.toFixed(1)}" y="${baselineY.toFixed(1)}" font-family="-apple-system, BlinkMacSystemFont, PingFang SC, sans-serif" font-size="${line.fontSize}"${weight} fill="${escapeXml(textColor)}" text-anchor="${anchor}">${escapeXml(line.text)}</text>`,
    );
    cursorY += line.fontSize + lineSpacing;
  }
  return out.join("\n  ");
}

function findLongestPolylineMidpoint(pts: ReadonlyArray<Point2D>): Point2D {
  if (pts.length === 0) return { x: 0, y: 0 };
  if (pts.length === 1) return pts[0]!;
  let bestMid: Point2D = {
    x: (pts[0]!.x + pts[1]!.x) / 2,
    y: (pts[0]!.y + pts[1]!.y) / 2,
  };
  let bestLen = -1;
  for (let i = 0; i < pts.length - 1; i += 1) {
    const a = pts[i]!;
    const b = pts[i + 1]!;
    const len = Math.hypot(b.x - a.x, b.y - a.y);
    if (len > bestLen) {
      bestLen = len;
      bestMid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
    }
  }
  return bestMid;
}

export function renderWhiteboardPreviewSvg(
  spec: NormalizedWhiteboardSpec,
  markerPrefix = "preview",
): {
  svg: string;
  summary: WhiteboardPreviewSummary;
  stage: Record<string, unknown>;
} {
  const { shapes, stageWidth, stageHeight, stage, summary } =
    buildWhiteboardStageData(spec, markerPrefix);

  const defs: string[] = [];
  const elements: string[] = [
    `<rect x="0" y="0" width="${stageWidth}" height="${stageHeight}" fill="#FFFFFF"/>`,
  ];

  let lineCounter = 0;
  for (const shape of shapes) {
    const type = typeof shape.type === "string" ? shape.type : "";
    const id = typeof shape.id === "string" ? shape.id : "";
    const x = typeof shape.x === "number" ? shape.x : 0;
    const y = typeof shape.y === "number" ? shape.y : 0;
    const width = typeof shape.width === "number" ? shape.width : 0;
    const height = typeof shape.height === "number" ? shape.height : 0;
    const fillRaw = typeof shape.fill === "string" ? shape.fill : "transparent";
    const strokeRaw = typeof shape.stroke === "string" ? shape.stroke : "transparent";
    const fill = fillRaw === "" || fillRaw === "transparent" ? "none" : fillRaw;
    const stroke = strokeRaw === "" || strokeRaw === "transparent" ? "none" : strokeRaw;
    const strokeWidth = typeof shape.strokeWidth === "number" ? shape.strokeWidth : 1;
    const strokeDash = Array.isArray(shape.strokeDash)
      ? shape.strokeDash.filter((n): n is number => typeof n === "number")
      : [];
    const dashAttr =
      strokeDash.length > 0 ? ` stroke-dasharray="${strokeDash.join(",")}"` : "";

    if (type === "frame") {
      elements.push(
        `<rect id="${escapeXml(id)}" x="${x}" y="${y}" width="${width}" height="${height}" fill="${escapeXml(fill)}" stroke="${escapeXml(stroke)}" stroke-width="${strokeWidth}"/>`,
      );
      continue;
    }

    if (type === "DMLPreset") {
      const geom = typeof shape.geom === "string" ? shape.geom : "rect";
      if (geom === "line") {
        elements.push(
          `<line id="${escapeXml(id)}" x1="${x}" y1="${y}" x2="${x + width}" y2="${y + height}" stroke="${escapeXml(stroke)}" stroke-width="${strokeWidth}"${dashAttr}/>`,
        );
      } else if (geom === "diamond") {
        const cx = x + width / 2;
        const cy = y + height / 2;
        const pts = `${cx},${y} ${x + width},${cy} ${cx},${y + height} ${x},${cy}`;
        elements.push(
          `<polygon id="${escapeXml(id)}" points="${pts}" fill="${escapeXml(fill)}" stroke="${escapeXml(stroke)}" stroke-width="${strokeWidth}"/>`,
        );
      } else {
        const rxAttr = geom === "roundRect" ? ' rx="8" ry="8"' : "";
        elements.push(
          `<rect id="${escapeXml(id)}" x="${x}" y="${y}" width="${width}" height="${height}"${rxAttr} fill="${escapeXml(fill)}" stroke="${escapeXml(stroke)}" stroke-width="${strokeWidth}"/>`,
        );
      }

      const lines = extractRichTextLines(shape.text);
      const textColor = id === "board_footer" ? "#64748B" : "#1E293B";
      const textMarkup = renderSvgRichText(lines, { x, y, width, height }, textColor);
      if (textMarkup) {
        elements.push(textMarkup);
      }
      continue;
    }

    if (type === "polyLine") {
      const markerId = `${markerPrefix}_svg_arrow_${lineCounter}`;
      lineCounter += 1;
      const lineStroke = stroke === "none" ? "#334155" : stroke;
      defs.push(
        `<marker id="${escapeXml(markerId)}" markerWidth="8" markerHeight="8" refX="7" refY="4" orient="auto" markerUnits="strokeWidth"><path d="M 0 1 L 7 4 L 0 7 z" fill="${escapeXml(lineStroke)}"/></marker>`,
      );

      const fromObj = isPlainObject(shape.from) && isPlainObject(shape.from.fallback)
        ? shape.from.fallback
        : { x: 0, y: 0 };
      const toObj = isPlainObject(shape.to) && isPlainObject(shape.to.fallback)
        ? shape.to.fallback
        : { x: width, y: height };
      const through = Array.isArray(shape.throughPoints) ? shape.throughPoints : [];
      const absPts: Point2D[] = [
        {
          x: x + (typeof fromObj.x === "number" ? fromObj.x : 0),
          y: y + (typeof fromObj.y === "number" ? fromObj.y : 0),
        },
        ...through
          .filter((p): p is Record<string, unknown> => isPlainObject(p))
          .map((p) => ({
            x: x + (typeof p.x === "number" ? p.x : 0),
            y: y + (typeof p.y === "number" ? p.y : 0),
          })),
        {
          x: x + (typeof toObj.x === "number" ? toObj.x : 0),
          y: y + (typeof toObj.y === "number" ? toObj.y : 0),
        },
      ];
      const ptsAttr = absPts.map((p) => `${p.x},${p.y}`).join(" ");
      elements.push(
        `<polyline id="${escapeXml(id)}" points="${ptsAttr}" fill="none" stroke="${escapeXml(lineStroke)}" stroke-width="${strokeWidth}"${dashAttr} marker-end="url(#${escapeXml(markerId)})"/>`,
      );

      const labelLines = extractRichTextLines(shape.text);
      if (labelLines.length > 0) {
        const labelText = labelLines.map((l) => l.text).join(" ");
        const mid = findLongestPolylineMidpoint(absPts);
        elements.push(
          `<text x="${mid.x.toFixed(1)}" y="${(mid.y + 3.5).toFixed(1)}" font-family="-apple-system, BlinkMacSystemFont, PingFang SC, sans-serif" font-size="${labelLines[0]!.fontSize}" fill="${escapeXml(lineStroke)}" stroke="#FFFFFF" stroke-width="3" paint-order="stroke" text-anchor="middle">${escapeXml(labelText)}</text>`,
        );
      }
    }
  }

  const svg = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${stageWidth}" height="${stageHeight}" viewBox="0 0 ${stageWidth} ${stageHeight}">`,
    ...(defs.length > 0 ? [`  <defs>`, ...defs.map((d) => `    ${d}`), `  </defs>`] : []),
    ...elements.map((el) => `  ${el}`),
    `</svg>`,
  ].join("\n");

  return { svg, summary, stage };
}

export function createWhiteboardCardNode(
  spec: NormalizedWhiteboardSpec,
  buildContext: AdocBuildContext,
): JsonMlElement {
  const blockUuid = buildContext.generateUuid();
  const partUuid = buildContext.generateUuid();
  const markerPrefix = partUuid.slice(0, 8);
  const { stage, summary: previewSummary } = buildWhiteboardStageData(
    spec,
    markerPrefix,
  );

  const innerParts: Record<string, Record<string, unknown>> = {
    stage: {
      id: "stage",
      type: "application/x-alidocs-draw",
      version: 1,
      refs: {},
      data: stage,
    },
  };
  for (const metaPartId of WHITEBOARD_METADATA_PART_IDS) {
    innerParts[metaPartId] = {
      id: metaPartId,
      type: WHITEBOARD_METADATA_PART_TYPE,
      version: 1,
      data: {},
    };
  }

  buildContext.pluginParts.push({
    partId: partUuid,
    partType: WHITEBOARD_PLUGIN_TYPE,
    data: {
      data: {
        version: 1,
        type: "application/x-alidocs-package",
        main: "stage",
        parts: innerParts,
      },
    },
    preview: {
      whiteboard: previewSummary,
    },
  });

  return [
    "card",
    {
      cardType: "hetu",
      height: spec.height,
      metadata: {
        id: partUuid,
        type: WHITEBOARD_PLUGIN_TYPE,
      },
      uuid: blockUuid,
    },
    ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, ""]],
  ];
}

function extractRichTextPlain(richText: unknown): string {
  if (!isPlainObject(richText)) {
    return "";
  }
  const root = isPlainObject(richText.default) ? richText.default : richText;
  const paragraphs = Array.isArray(root.children) ? root.children : [];
  const parts: string[] = [];
  for (const paragraph of paragraphs) {
    if (!isPlainObject(paragraph)) continue;
    const spans = Array.isArray(paragraph.children) ? paragraph.children : [];
    const line = spans
      .map((span) => (isPlainObject(span) && typeof span.text === "string" ? span.text : ""))
      .join("")
      .trim();
    if (line.length > 0) {
      parts.push(line);
    }
  }
  return parts.join(" ").replace(/\s+/g, " ").trim();
}

function extractStageShapesFromPartData(partData: unknown): Array<Record<string, unknown>> | undefined {
  if (!isPlainObject(partData)) {
    return undefined;
  }
  const innerPkg = isPlainObject(partData.data) ? partData.data : partData;
  let pages: unknown;
  if (isPlainObject(innerPkg.parts) && isPlainObject(innerPkg.parts.stage)) {
    const stagePart = innerPkg.parts.stage;
    if (isPlainObject(stagePart.data)) {
      pages = stagePart.data.pages;
    }
  } else if (Array.isArray(innerPkg.pages)) {
    pages = innerPkg.pages;
  }

  if (!Array.isArray(pages)) {
    return undefined;
  }

  const allShapes: Array<Record<string, unknown>> = [];
  for (const page of pages) {
    if (!isPlainObject(page) || !Array.isArray(page.shapes)) continue;
    for (const shape of page.shapes) {
      if (isPlainObject(shape)) {
        allShapes.push(shape);
      }
    }
  }
  return allShapes;
}

export function extractWhiteboardSummaryLabels(partData: unknown): string[] | undefined {
  const shapes = extractStageShapesFromPartData(partData);
  if (shapes === undefined) {
    return undefined;
  }
  if (shapes.length === 0) {
    return [];
  }

  const ordered: Array<{ text: string; isCornerHeader: boolean; priority: number }> = [];
  for (const shape of shapes) {
    const type = typeof shape.type === "string" ? shape.type : "";
    if (type !== "DMLPreset" && type !== "frame" && type !== "text") {
      continue;
    }
    const text = extractRichTextPlain(shape.text);
    if (!text) continue;
    if (PLACEHOLDER_TEXTS.has(text.toLowerCase()) || PLACEHOLDER_TEXTS.has(text)) {
      continue;
    }
    const shapeId = typeof shape.id === "string" ? shape.id : "";
    const isCornerHeader = shapeId === "stage_header" && text === SWIMLANE_STAGE_CORNER_TEXT;
    const priority =
      shapeId === "board_title"
        ? 0
        : shapeId === "board_footer"
          ? 3
          : type === "DMLPreset"
            ? 1
            : 2;
    ordered.push({ text, isCornerHeader, priority });
  }

  ordered.sort((a, b) => a.priority - b.priority);
  const nonCorner = ordered.filter((item) => !item.isCornerHeader);
  const effective = nonCorner.length > 0 ? nonCorner : ordered;

  const deduped = new Set<string>();
  for (const item of effective) {
    deduped.add(item.text);
  }
  return [...deduped];
}

function hasSameShapeBounds(expected: Record<string, unknown>, actual: Record<string, unknown>): boolean {
  return ["x", "y", "width", "height"].every((key) => expected[key] === actual[key]);
}

function hasSameFrameMembers(expected: unknown, actual: unknown): boolean {
  if (!Array.isArray(expected) || !Array.isArray(actual) || expected.length !== actual.length) {
    return false;
  }
  const actualMembers = new Set(actual);
  return expected.every((id) => actualMembers.has(id));
}

function hasSameConnectorAnchor(expected: unknown, actual: unknown): boolean {
  return isPlainObject(expected) && isPlainObject(actual) &&
    expected.id === actual.id && expected.index === actual.index && expected.edgeRatio === actual.edgeRatio &&
    isPlainObject(expected.fallback) && isPlainObject(actual.fallback) &&
    expected.fallback.x === actual.fallback.x && expected.fallback.y === actual.fallback.y;
}

export function verifyWhiteboardPluginPart(
  actualPart: AlidocsPackagePart,
  expected: PluginPartInit,
): string[] {
  const reasons: string[] = [];
  if (actualPart.type !== WHITEBOARD_PLUGIN_TYPE) {
    return [
      `回读白板插件 part（id=${expected.partId}）类型不匹配（预期 ${WHITEBOARD_PLUGIN_TYPE}，实际 ${String(actualPart.type ?? "")}）`,
    ];
  }
  const expectedShapes = extractStageShapesFromPartData(expected.data) ?? [];
  const actualData = actualPart.data;

  if (!isPlainObject(actualData)) {
    return [`回读白板插件 part（id=${expected.partId}）缺少 data 字段`];
  }

  const innerPkg = isPlainObject(actualData.data) ? actualData.data : undefined;
  if (
    !innerPkg ||
    innerPkg.type !== "application/x-alidocs-package" ||
    !isPlainObject(innerPkg.parts) ||
    !isPlainObject(innerPkg.parts.stage)
  ) {
    return [`回读白板插件 part（id=${expected.partId}）缺少合法的 stage 子包结构`];
  }

  const stagePart = innerPkg.parts.stage;
  if (stagePart.type && stagePart.type !== "application/x-alidocs-draw") {
    return [
      `回读白板插件 part（id=${expected.partId}）stage 类型不匹配（预期 application/x-alidocs-draw，实际 ${String(stagePart.type)}）`,
    ];
  }
  if (stagePart.version !== 1) {
    reasons.push(
      `回读白板插件 part（id=${expected.partId}）stage.version 必须为整数 1（实际 ${String(stagePart.version ?? "")}）`,
    );
  }
  const stageData = isPlainObject(stagePart.data) ? stagePart.data : undefined;
  if (!stageData || stageData.version !== "2.0.0") {
    reasons.push(
      `回读白板插件 part（id=${expected.partId}）stage.data.version 必须为 "2.0.0"（实际 ${String(stageData?.version ?? "")}）`,
    );
  }
  if (!Array.isArray(stageData?.themes) || stageData.themes.length === 0) {
    reasons.push(
      `回读白板插件 part（id=${expected.partId}）stage.data.themes 必须为非空数组`,
    );
  }
  const stagePages = Array.isArray(stageData?.pages) ? stageData.pages : [];
  const firstPage = isPlainObject(stagePages[0]) ? stagePages[0] : undefined;
  if (
    !firstPage ||
    typeof firstPage.themeId !== "string" ||
    firstPage.themeId.trim().length === 0
  ) {
    reasons.push(
      `回读白板插件 part（id=${expected.partId}）pages[0] 缺少合法的 themeId`,
    );
  }
  for (const metaPartId of WHITEBOARD_METADATA_PART_IDS) {
    const metaPart = isPlainObject(innerPkg.parts[metaPartId])
      ? innerPkg.parts[metaPartId]
      : undefined;
    if (
      !metaPart ||
      metaPart.type !== WHITEBOARD_METADATA_PART_TYPE ||
      metaPart.version !== 1
    ) {
      reasons.push(
        `回读白板插件 part（id=${expected.partId}）元数据子包 "${metaPartId}" 缺少 type=${WHITEBOARD_METADATA_PART_TYPE} 或 version=1`,
      );
    }
  }

  const actualShapes = extractStageShapesFromPartData(actualData);
  if (!actualShapes) {
    return [`回读白板插件 part（id=${expected.partId}）缺少 pages[].shapes 结构`];
  }

  // 1. 核验预期 DMLPreset 节点文本（多重集计数，防止丢失或被篡改）
  const expectedPresetCounts = new Map<string, number>();
  const actualPresetCounts = new Map<string, number>();
  for (const shape of expectedShapes) {
    if (shape.type === "DMLPreset") {
      const text = extractRichTextPlain(shape.text);
      if (text) {
        expectedPresetCounts.set(text, (expectedPresetCounts.get(text) ?? 0) + 1);
      }
    }
  }
  const actualShapesById = new Map<string, Record<string, unknown>>();
  for (const shape of actualShapes) {
    if (typeof shape.id === "string" && shape.id.length > 0) {
      actualShapesById.set(shape.id, shape);
    }
    if (shape.type === "DMLPreset") {
      const text = extractRichTextPlain(shape.text);
      if (text) {
        actualPresetCounts.set(text, (actualPresetCounts.get(text) ?? 0) + 1);
      }
    }
  }
  for (const [text, expectedCount] of expectedPresetCounts.entries()) {
    const actualCount = actualPresetCounts.get(text) ?? 0;
    if (actualCount < expectedCount) {
      reasons.push(
        `回读白板插件 part（id=${expected.partId}）缺少预期图形文本 "${text}"（预期至少 ${expectedCount} 处，实际 ${actualCount} 处）`,
      );
    }
  }

  // 2. 核验泳道 frame 数量
  const expectedFrames = expectedShapes.filter((s) => s.type === "frame").length;
  const actualFrames = actualShapes.filter((s) => s.type === "frame").length;
  if (actualFrames < expectedFrames) {
    reasons.push(
      `回读白板插件 part（id=${expected.partId}）泳道 frame 数量不足（预期至少 ${expectedFrames}，实际 ${actualFrames}）`,
    );
  }

  // 框架必须保留页面坐标、标题和原生成员引用，拖动时才会带动成员。
  const hasGroups = expectedShapes.some((shape) => isGroupShapeId(shape.id));
  if (hasGroups) {
    for (const shape of expectedShapes) {
      const id = shape.id;
      if (typeof id !== "string" || !(isGroupShapeId(id) || id.startsWith(NODE_ID_PREFIX))) continue;
      const actual = actualShapesById.get(id);
      if (
        !actual || actual.type !== shape.type || !hasSameShapeBounds(shape, actual) ||
        extractRichTextPlain(actual.text) !== extractRichTextPlain(shape.text)
      ) {
        reasons.push(`回读白板插件 part（id=${expected.partId}）图元 "${id}" 缺失或范围、文本不匹配`);
      }
      if (shape.type === "frame" && actual && !hasSameFrameMembers(shape.shapes, actual.shapes)) {
        reasons.push(`回读白板插件 part（id=${expected.partId}）框架 "${id}" 的成员不匹配`);
      }
    }
  }

  // 3. 核验全部预期连线的 from.id / to.id 绑定、ArrowMarker 对象格式及可选边标签
  const expectedLines = expectedShapes.filter((s) => s.type === "polyLine");
  const actualLines = actualShapes.filter((s) => s.type === "polyLine");
  const usedLineIndices = new Set<number>();

  for (const expectedLine of expectedLines) {
    const expFrom = isPlainObject(expectedLine.from) ? expectedLine.from.id : undefined;
    const expTo = isPlainObject(expectedLine.to) ? expectedLine.to.id : undefined;
    const expLabel = extractRichTextPlain(expectedLine.text);

    const matchedIdx = actualLines.findIndex((line, idx) => {
      if (usedLineIndices.has(idx)) {
        return false;
      }
      const actFrom = isPlainObject(line.from) ? line.from.id : undefined;
      const actTo = isPlainObject(line.to) ? line.to.id : undefined;
      if (actFrom !== expFrom || actTo !== expTo) {
        return false;
      }
      if (expLabel && extractRichTextPlain(line.text) !== expLabel) {
        return false;
      }
      return !hasGroups || (
        hasSameShapeBounds(expectedLine, line) &&
        hasSameConnectorAnchor(expectedLine.from, line.from) &&
        hasSameConnectorAnchor(expectedLine.to, line.to)
      );
    });

    if (matchedIdx < 0) {
      reasons.push(
        `回读白板插件 part（id=${expected.partId}）缺少预期连线 ${String(expFrom)} -> ${String(expTo)}${expLabel ? `（${expLabel}）` : ""}`,
      );
      continue;
    }

    usedLineIndices.add(matchedIdx);
    const matchedLine = actualLines[matchedIdx]!;

    if (
      typeof expFrom !== "string" ||
      !actualShapesById.has(expFrom) ||
      typeof expTo !== "string" ||
      !actualShapesById.has(expTo)
    ) {
      reasons.push(
        `回读白板插件 part（id=${expected.partId}）连线端点 ${String(expFrom)} -> ${String(expTo)} 未绑定到实际图形节点`,
      );
    }

    if (
      !isPlainObject(matchedLine.toMarker) ||
      matchedLine.toMarker.type !== "ArrowMarker"
    ) {
      reasons.push(
        `回读白板插件 part（id=${expected.partId}）连线 ${String(expFrom)} -> ${String(expTo)} 缺少合法的 ArrowMarker 箭头对象`,
      );
    }
  }

  return reasons;
}
