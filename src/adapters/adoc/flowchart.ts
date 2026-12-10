import { CliError } from "../../cli/errors.js";
import { isPlainObject } from "../../utils/guards.js";
import type {
  AlidocsPackagePart,
  FlowchartEdge,
  FlowchartGraph,
  FlowchartLane,
  FlowchartNode,
  FlowchartNodeType,
  JsonMlElement,
} from "../types.js";
import type { AdocBuildContext } from "./jsonml.js";
import { decodeHtmlEntities, escapeHtmlText } from "./html-text.js";

export const FLOWCHART_PLUGIN_TYPE = "application/x-alidocs-plugin-flowchart";

const ROOT_ID = "c0";
const LAYER_ID = "c1";
const POOL_ID = "c2";
const GEOMETRY = "-0-mxGeometry";
const HEADER_SIZE = 20;
const LANE_WIDTH = 190;
const NODE_HEIGHT = 64;
const FIRST_ROW_Y = 48;
const ROW_SPACING = 104;
// biome-ignore lint/suspicious/noControlCharactersInRegex: XML 1.0 forbids these code points in attribute values.
const INVALID_XML_TEXT = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\uD800-\uDFFF\uFFFE\uFFFF]/u;

const GRAPH_MODEL = {
  dx: "1379", dy: "1112", grid: "1", gridSize: "10", guides: "1", tooltips: "1",
  connect: "1", arrows: "1", fold: "1", page: "1", pageScale: "1",
  pageWidth: "827", pageHeight: "1169",
};
const POOL_STYLE =
  "swimlane;html=1;childLayout=stackLayout;resizeParent=1;resizeParentMax=0;startSize=20;horizontal=0;horizontalStack=1;";
const LANE_STYLE = "swimlane;html=1;startSize=20;";
const EDGE_STYLE = "edgeStyle=orthogonalEdgeStyle;rounded=0;orthogonalLoop=1;jettySize=auto;html=1;";
const NODE_STYLES: Readonly<Record<FlowchartNodeType, string>> = {
  start: "shape=ellipse;perimeter=ellipsePerimeter;",
  action: "rounded=1;",
  decision: "rhombus;",
  end: "shape=doubleEllipse;perimeter=ellipsePerimeter;",
};

function invalidFlowchart(message: string): never {
  throw new CliError("INVALID_ARGUMENT", `原生画布流程图规格无效：${message}`);
}

function requiredText(value: unknown, path: string): string {
  if (typeof value !== "string" || !value.trim() || INVALID_XML_TEXT.test(value)) {
    invalidFlowchart(`${path} 必须是有效的非空白文本。`);
  }
  return value;
}

function parseFlowchartSpec(json: string): FlowchartGraph {
  let spec: unknown;
  try {
    spec = JSON.parse(json);
  } catch {
    invalidFlowchart("围栏内容必须是合法 JSON。");
  }
  if (!isPlainObject(spec) || spec.schemaVersion !== "1.0") {
    invalidFlowchart('schemaVersion 必须是 "1.0"。');
  }
  if (!Array.isArray(spec.lanes) || spec.lanes.length === 0) {
    invalidFlowchart("lanes 必须是非空数组。");
  }
  if (!Array.isArray(spec.nodes) || spec.nodes.length === 0) {
    invalidFlowchart("nodes 必须是非空数组。");
  }
  if (!Array.isArray(spec.edges)) {
    invalidFlowchart("edges 必须是数组。");
  }

  const ids = new Set<string>();
  function readId(value: unknown, path: string): string {
    const id = requiredText(value, path);
    if (ids.has(id)) invalidFlowchart(`${path} 使用了重复 ID「${id}」。`);
    ids.add(id);
    return id;
  }
  const lanes = spec.lanes.map((lane, index): FlowchartLane => {
    const path = `lanes[${index}]`;
    if (!isPlainObject(lane)) invalidFlowchart(`${path} 必须是泳道对象。`);
    return { id: readId(lane.id, `${path}.id`), text: requiredText(lane.text, `${path}.text`) };
  });
  const laneIds = new Set(lanes.map(({ id }) => id));
  const nodes = spec.nodes.map((node, index): FlowchartNode => {
    const path = `nodes[${index}]`;
    if (!isPlainObject(node)) invalidFlowchart(`${path} 必须是流程节点对象。`);
    const { type, laneId } = node;
    if (type !== "start" && type !== "action" && type !== "decision" && type !== "end") {
      invalidFlowchart(`${path}.type 必须是 start、action、decision 或 end。`);
    }
    if (typeof laneId !== "string" || !laneIds.has(laneId)) {
      invalidFlowchart(`${path}.laneId 必须引用已声明的泳道。`);
    }
    return { id: readId(node.id, `${path}.id`), laneId, type, text: requiredText(node.text, `${path}.text`) };
  });
  const nodeIds = new Set(nodes.map(({ id }) => id));
  const edges = spec.edges.map((edge, index): FlowchartEdge => {
    const path = `edges[${index}]`;
    if (!isPlainObject(edge)) invalidFlowchart(`${path} 必须是连线对象。`);
    const { source, target, label } = edge;
    if (typeof source !== "string" || !nodeIds.has(source)) {
      invalidFlowchart(`${path}.source 必须引用已声明的流程节点。`);
    }
    if (typeof target !== "string" || !nodeIds.has(target)) {
      invalidFlowchart(`${path}.target 必须引用已声明的流程节点。`);
    }
    if (label !== undefined && (typeof label !== "string" || INVALID_XML_TEXT.test(label))) {
      invalidFlowchart(`${path}.label 必须是有效的文本字符串。`);
    }
    return { source, target, ...(label ? { label } : {}) };
  });
  return { schemaVersion: "1.0", lanes, nodes, edges };
}

function flowchartRows({ nodes, edges }: FlowchartGraph): Map<string, number> {
  const outgoing = new Map(nodes.map(({ id }) => [id, [] as string[]]));
  const indegree = new Map(nodes.map(({ id }) => [id, 0]));
  for (const { source, target } of edges) {
    outgoing.get(source)!.push(target);
    indegree.set(target, indegree.get(target)! + 1);
  }

  const order = nodes.filter(({ id }) => indegree.get(id) === 0);
  const byId = new Map(nodes.map((node) => [node.id, node]));
  for (const { id } of order) {
    for (const target of outgoing.get(id)!) {
      const remaining = indegree.get(target)! - 1;
      indegree.set(target, remaining);
      if (remaining === 0) order.push(byId.get(target)!);
    }
  }
  // 环中的节点按声明顺序安置，回边仍由原生编辑器路由。
  for (const node of nodes) {
    if (indegree.get(node.id)! > 0) order.push(node);
  }

  const rows = new Map<string, number>();
  const nextLaneRow = new Map<string, number>();
  const earliestRow = new Map<string, number>();
  for (const { id, laneId } of order) {
    const row = Math.max(nextLaneRow.get(laneId) ?? 0, earliestRow.get(id) ?? 0);
    rows.set(id, row);
    nextLaneRow.set(laneId, row + 1);
    for (const target of outgoing.get(id)!) {
      earliestRow.set(target, Math.max(earliestRow.get(target) ?? 0, row + 1));
    }
  }
  return rows;
}

function nativeId(kind: "lane" | "node", id: string): string {
  return `dtdoc-${kind}-${encodeURIComponent(id)}`;
}

function sourceId(kind: "lane" | "node", id: string): string {
  const prefix = `dtdoc-${kind}-`;
  if (!id.startsWith(prefix)) return id;
  try {
    return decodeURIComponent(id.slice(prefix.length)) || id;
  } catch {
    return id;
  }
}

function vertex(
  id: string, parent: string, text: string, style: string,
  x: number, y: number, width: number, height: number,
): Record<string, unknown> {
  return {
    id, parent, value: escapeHtmlText(text), style, vertex: "1",
    [GEOMETRY]: { x: String(x), y: String(y), width: String(width), height: String(height), as: "geometry" },
  };
}

export function createFlowchartCardNode(json: string, { generateUuid, pluginParts }: AdocBuildContext): JsonMlElement {
  const spec = parseFlowchartSpec(json);
  const rows = flowchartRows(spec);
  let lastRow = 0;
  for (const row of rows.values()) lastRow = Math.max(lastRow, row);
  const height = FIRST_ROW_Y + lastRow * ROW_SPACING + NODE_HEIGHT + 28;
  const laneByNode = new Map(spec.nodes.map(({ id, laneId }) => [id, laneId]));
  const cells = [
    { id: ROOT_ID },
    { id: LAYER_ID, parent: ROOT_ID },
    vertex(POOL_ID, LAYER_ID, "", POOL_STYLE, 20, 20, HEADER_SIZE + LANE_WIDTH * spec.lanes.length, height),
    ...spec.lanes.map(({ id, text }, index) =>
      vertex(nativeId("lane", id), POOL_ID, text, LANE_STYLE, HEADER_SIZE + index * LANE_WIDTH, 0, LANE_WIDTH, height),
    ),
    ...spec.nodes.map(({ id, laneId, type, text }) => {
      const width = type === "decision" ? 122 : 142;
      return vertex(nativeId("node", id), nativeId("lane", laneId), text, `${NODE_STYLES[type]}whiteSpace=wrap;html=1;`,
        (LANE_WIDTH - width) / 2, FIRST_ROW_Y + rows.get(id)! * ROW_SPACING, width, NODE_HEIGHT);
    }),
    ...spec.edges.map(({ source, target, label }, index) => {
      const laneId = laneByNode.get(source)!;
      return {
        id: `edge-${index}`,
        parent: laneId === laneByNode.get(target) ? nativeId("lane", laneId) : POOL_ID,
        source: nativeId("node", source), target: nativeId("node", target),
        style: EDGE_STYLE, edge: "1", ...(label ? { value: escapeHtmlText(label) } : {}),
        [GEOMETRY]: { relative: "1", as: "geometry" },
      };
    }),
  ];
  const partId = generateUuid();
  pluginParts.push({
    partId,
    partType: FLOWCHART_PLUGIN_TYPE,
    data: {
      jsonData: {
        mxGraphModel: GRAPH_MODEL,
        mxCellList: cells.map(({ id }) => id),
        mxCellMap: Object.fromEntries(cells.map((cell) => [cell.id, cell])),
      },
    },
  });
  return [
    "card",
    { cardType: "hetu", height: 402, metadata: { id: partId, type: FLOWCHART_PLUGIN_TYPE }, uuid: generateUuid() },
    ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, ""]],
  ];
}

type NativeCell = Record<string, unknown> & { id: string };
const hasStyle = (cell: NativeCell, value: string): boolean =>
  typeof cell.style === "string" && cell.style.split(";").includes(value);
const isLane = (cell: NativeCell): boolean => cell.vertex === "1" && hasStyle(cell, "swimlane");

function orderedCells(data: unknown): NativeCell[] | undefined {
  if (!isPlainObject(data) || !isPlainObject(data.jsonData)) return undefined;
  const { mxCellList, mxCellMap } = data.jsonData;
  if (!Array.isArray(mxCellList) || !isPlainObject(mxCellMap) || new Set(mxCellList).size !== mxCellList.length) {
    return undefined;
  }
  const cells: NativeCell[] = [];
  for (const id of mxCellList) {
    if (typeof id !== "string" || !Object.hasOwn(mxCellMap, id)) return undefined;
    const cell = mxCellMap[id];
    if (!isPlainObject(cell) || cell.id !== id) return undefined;
    cells.push({ ...cell, id });
  }
  return cells;
}

function cellText(cell: NativeCell): string {
  if (typeof cell.value !== "string") return "";
  if (!hasStyle(cell, "html=1")) return cell.value;
  // 网页编辑器可能为单行标签附加 <br>。
  const markup = cell.value.replace(/<br\s*\/?\s*>$/gi, "");
  return decodeHtmlEntities(markup.replace(/<br\s*\/?\s*>|<\/div>/gi, "\n").replace(/<\/?[\w-]+[^<>]*>/g, ""));
}

function lanePosition(cell: NativeCell, axis: "x" | "y"): number | undefined {
  const geometry = cell[GEOMETRY];
  if (geometry === undefined) return 0;
  if (!isPlainObject(geometry)) return undefined;
  const raw = geometry[axis];
  // 原生编辑器可以省略值为零的坐标。
  if (raw === undefined) return 0;
  if (typeof raw !== "number" && (typeof raw !== "string" || raw.trim() === "")) return undefined;
  const coordinate = Number(raw);
  return Number.isFinite(coordinate) ? coordinate : undefined;
}

function cellNodeType(cell: NativeCell, incoming: Set<unknown>, outgoing: Set<unknown>): FlowchartNodeType {
  if (hasStyle(cell, "rhombus") || hasStyle(cell, "shape=rhombus")) return "decision";
  if (hasStyle(cell, "shape=doubleEllipse")) return "end";
  if (hasStyle(cell, "shape=ellipse") && hasStyle(cell, "perimeter=ellipsePerimeter")) return "start";
  if (hasStyle(cell, "ellipse") || hasStyle(cell, "shape=ellipse")) {
    return incoming.has(cell.id) && !outgoing.has(cell.id) ? "end" : "start";
  }
  return "action";
}

function decodeFlowchart(data: unknown): FlowchartGraph | undefined {
  const cells = orderedCells(data);
  if (!cells) return undefined;
  const layers = new Set(cells.filter(({ parent, vertex, edge }) =>
    parent === ROOT_ID && vertex !== "1" && edge !== "1",
  ).map(({ id }) => id));
  const pools = cells.filter((cell) => isLane(cell) && typeof cell.parent === "string" && layers.has(cell.parent));
  if (pools.length !== 1) return undefined;
  const pool = pools[0]!;
  const axis = hasStyle(pool, "horizontalStack=0") ? "y" : "x";
  const positionedLanes: { cell: NativeCell; position: number }[] = [];
  for (const cell of cells) {
    if (cell.parent !== pool.id || !isLane(cell)) continue;
    const position = lanePosition(cell, axis);
    if (position === undefined) return undefined;
    positionedLanes.push({ cell, position });
  }
  const childLanes = positionedLanes.sort((left, right) => left.position - right.position).map(({ cell }) => cell);
  if (childLanes.length === 0) return undefined;
  const laneIds = new Map(childLanes.map(({ id }) => [id, sourceId("lane", id)]));
  const lanes = childLanes.map((lane) => ({ id: laneIds.get(lane.id)!, text: cellText(lane) }));

  const edgeCells = cells.filter(({ edge, parent }) =>
    edge === "1" && (parent === pool.id || (typeof parent === "string" && laneIds.has(parent))));
  const incoming = new Set(edgeCells.map(({ target }) => target));
  const outgoing = new Set(edgeCells.map(({ source }) => source));
  const nodesByNativeId = new Map<string, FlowchartNode>();
  for (const cell of cells) {
    const laneId = typeof cell.parent === "string" ? laneIds.get(cell.parent) : undefined;
    if (cell.vertex !== "1" || laneId === undefined) continue;
    nodesByNativeId.set(cell.id, {
      id: sourceId("node", cell.id), laneId, type: cellNodeType(cell, incoming, outgoing), text: cellText(cell),
    });
  }
  const nodes = [...nodesByNativeId.values()];
  if (nodes.length === 0 || new Set([...lanes, ...nodes].map(({ id }) => id)).size !== lanes.length + nodes.length) {
    return undefined;
  }

  const edgeLabels = new Map<string, string>();
  for (const cell of cells) {
    if (typeof cell.parent !== "string" || !hasStyle(cell, "edgeLabel")) continue;
    const label = cellText(cell);
    if (label && !edgeLabels.has(cell.parent)) edgeLabels.set(cell.parent, label);
  }
  const edges: FlowchartEdge[] = [];
  for (const edge of edgeCells) {
    const source = typeof edge.source === "string" ? nodesByNativeId.get(edge.source) : undefined;
    const target = typeof edge.target === "string" ? nodesByNativeId.get(edge.target) : undefined;
    if (!source || !target) return undefined;
    const label = cellText(edge) || edgeLabels.get(edge.id);
    edges.push({ source: source.id, target: target.id, ...(label ? { label } : {}) });
  }
  return { schemaVersion: "1.0", lanes, nodes, edges };
}

export function readFlowchartCard(
  attrs: Record<string, unknown>,
  parts: Record<string, AlidocsPackagePart> | undefined,
): FlowchartGraph | undefined {
  const { metadata } = attrs;
  if (attrs.cardType !== "hetu" || !isPlainObject(metadata) ||
    metadata.type !== FLOWCHART_PLUGIN_TYPE || typeof metadata.id !== "string") {
    return undefined;
  }
  const part = parts?.[metadata.id.trim()];
  return part?.type === FLOWCHART_PLUGIN_TYPE ? decodeFlowchart(part.data) : undefined;
}
