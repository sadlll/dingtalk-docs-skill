import { CliError } from "../../cli/errors.js";
import { isPlainObject } from "../../utils/guards.js";
import type { AlidocsPackagePart, JsonMlElement, PluginPartInit, Roadmap, RoadmapPhase } from "../types.js";
import type { AdocBuildContext } from "./jsonml.js";

export const ROADMAP_PLUGIN_TYPE = "application/x-alidocs-plugin-roadmap";

const HOUR_MS = 3_600_000;
const INITIAL_TIMELINE_SCALE = "month";

// IANA tzdb 的 backward、etcetera 和 factory 保留的无斜线名称。
const IANA_SHORT_ZONE_NAMES = new Set([
  "CET", "CST6CDT", "CUBA", "EET", "EGYPT", "EIRE", "EST", "EST5EDT", "FACTORY",
  "GB", "GB-EIRE", "GMT", "GMT+0", "GMT-0", "GMT0", "GREENWICH", "HONGKONG",
  "HST", "ICELAND", "IRAN", "ISRAEL", "JAMAICA", "JAPAN", "KWAJALEIN", "LIBYA",
  "MET", "MST", "MST7MDT", "NAVAJO", "NZ", "NZ-CHAT", "POLAND", "PORTUGAL", "PRC",
  "PST8PDT", "ROC", "ROK", "SINGAPORE", "TURKEY", "UCT", "UNIVERSAL", "UTC", "W-SU",
  "WET", "ZULU",
]);
const NON_IANA_REGION_NAMES = /^(?:SystemV\/|US\/Pacific-New$|Canada\/East-Saskatchewan$)/i;

function invalidRoadmap(message: string): never {
  throw new CliError("INVALID_ARGUMENT", `内嵌路线图规格无效：${message}`);
}

function createDateFormatter(timeZone: unknown): Intl.DateTimeFormat | undefined {
  // Intl 也接受 PST 一类 ICU 兼容简称，输入规格只接受 IANA 名称。
  if (
    typeof timeZone !== "string" ||
    !/^[A-Za-z][A-Za-z0-9_/+-]*$/.test(timeZone) ||
    (timeZone.includes("/") ? NON_IANA_REGION_NAMES.test(timeZone) : !IANA_SHORT_ZONE_NAMES.has(timeZone.toUpperCase()))
  ) {
    return undefined;
  }
  try {
    return new Intl.DateTimeFormat("en", {
      timeZone,
      calendar: "gregory",
      numberingSystem: "latn",
      era: "short",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    });
  } catch {
    return undefined;
  }
}

function calendarDate(value: unknown, calendar: Intl.DateTimeFormat): string | undefined {
  if (typeof value !== "number" || !Number.isFinite(new Date(value).getTime())) return undefined;
  const parts = calendar.formatToParts(value);
  const part = (type: string) => parts.find((entry) => entry.type === type)?.value ?? "";
  const year = part("year");
  if (part("era") !== "AD" || year.length > 4) return undefined;
  return `${year.padStart(4, "0")}-${part("month")}-${part("day")}`;
}

function encodeDate(
  value: unknown,
  calendar: Intl.DateTimeFormat,
  path: string,
  utcHour: "09" | "12" | "14",
): number {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value) || value.startsWith("0000")) {
    invalidRoadmap(`${path} 必须是有效的 YYYY-MM-DD 日期。`);
  }
  const timestamp = new Date(`${value}T${utcHour}:00:00.000Z`);
  if (!Number.isFinite(timestamp.getTime()) || !timestamp.toISOString().startsWith(value)) {
    invalidRoadmap(`${path} 必须是有效的 YYYY-MM-DD 日期。`);
  }

  // 优先取上海和洛杉矶的共同日期。起止时间留出间隔，避免夏令时回拨缩短原生日期条。
  if (calendarDate(timestamp.getTime(), calendar) === value) return timestamp.getTime();
  // 大偏移或时区变更时，改用输入时区内实际存在的时刻，并拒绝整日跳过的日期。
  for (let hours = 1; hours <= 24; hours++) {
    for (const direction of [-1, 1]) {
      const candidate = timestamp.getTime() + direction * hours * HOUR_MS;
      if (calendarDate(candidate, calendar) === value) return candidate;
    }
  }
  invalidRoadmap(`${path} 在指定时区内不存在。`);
}

function record(value: unknown, path: string): Record<string, unknown> {
  if (!isPlainObject(value)) invalidRoadmap(`${path} 必须是对象。`);
  return value;
}

function list(value: unknown, path: string): unknown[] {
  if (!Array.isArray(value)) invalidRoadmap(`${path} 必须是数组。`);
  return value;
}

function title(value: unknown, path: string): string {
  if (typeof value !== "string" || !value.trim()) invalidRoadmap(`${path}.title 必须是非空白字符串。`);
  return value;
}

interface RowLinks {
  prevId: string | null;
  nextId: string | null;
}

function linkRows<T extends { id: string }>(rows: T[]): Array<T & RowLinks> {
  return rows.map((row, index) => ({
    ...row,
    prevId: rows[index - 1]?.id ?? null,
    nextId: rows[index + 1]?.id ?? null,
  }));
}

export function createRoadmapCardNode(
  json: string,
  { generateUuid, pluginParts }: AdocBuildContext,
): JsonMlElement {
  let value: unknown;
  try {
    value = JSON.parse(json);
  } catch {
    invalidRoadmap("围栏内容必须是合法 JSON。");
  }
  const spec = record(value, "路线图");
  const timeZone = spec.timeZone;
  const calendar = createDateFormatter(timeZone);
  if (!calendar) invalidRoadmap("timeZone 必须是有效的 IANA 时区名。");

  const lanes: Array<{ id: string; laneGroupId: string } & RowLinks> = [];
  const items: Array<Record<string, unknown>> = [];
  const laneGroups = list(spec.phases, "phases").map((entry, phaseIndex) => {
    const path = `phases[${phaseIndex}]`;
    const phase = record(entry, path);
    const id = generateUuid();
    const phaseTitle = title(phase.title, path);
    const phaseItems = list(phase.items, `${path}.items`);
    const phaseLanes = Array.from({ length: Math.max(3, phaseItems.length + 1) }, () => ({
      id: generateUuid(),
      laneGroupId: id,
    }));
    lanes.push(...linkRows(phaseLanes));
    for (const [itemIndex, entry] of phaseItems.entries()) {
      const itemPath = `${path}.items[${itemIndex}]`;
      const item = record(entry, itemPath);
      const startTime = encodeDate(item.startDate, calendar, `${itemPath}.startDate`, "09");
      const endTime = encodeDate(item.endDate, calendar, `${itemPath}.endDate`, "14");
      if (startTime > endTime) invalidRoadmap(`${itemPath}.endDate 不能早于 startDate。`);
      items.push({
        id: generateUuid(),
        laneId: phaseLanes[itemIndex]!.id,
        theme: "blue",
        title: title(item.title, itemPath),
        description: "",
        startTime,
        endTime,
      });
    }
    return { id, title: phaseTitle, isCollapsed: false };
  });
  const markers = list(spec.milestones, "milestones").map((entry, index) => {
    const path = `milestones[${index}]`;
    const milestone = record(entry, path);
    return {
      id: generateUuid(),
      title: title(milestone.title, path),
      timestamp: encodeDate(milestone.date, calendar, `${path}.date`, "12"),
    };
  });

  const partId = generateUuid();
  pluginParts.push({
    partId,
    partType: ROADMAP_PLUGIN_TYPE,
    data: {
      isWideScreen: false,
      dtdocTimeZone: timeZone,
      diagramData: { timelineScale: INITIAL_TIMELINE_SCALE, laneGroups: linkRows(laneGroups), lanes, items, markers },
    },
  });
  return [
    "card",
    { cardType: "hetu", height: 420, metadata: { id: partId, type: ROADMAP_PLUGIN_TYPE }, uuid: generateUuid() },
    ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, ""]],
  ];
}

type NativeRow = Record<string, unknown>;

function nativeRows(value: unknown): NativeRow[] | undefined {
  return Array.isArray(value) && value.every(isPlainObject) ? value : undefined;
}

function groupRows(rows: NativeRow[], field: string): Map<unknown, NativeRow[]> {
  const groups = new Map<unknown, NativeRow[]>();
  for (const row of rows) {
    const group = groups.get(row[field]);
    if (group) group.push(row);
    else groups.set(row[field], [row]);
  }
  return groups;
}

function orderLinkedRows(rows: NativeRow[]): NativeRow[] | undefined {
  if (rows.length === 0) return [];
  const byId = new Map(rows.map((row) => [row.id, row]));
  const head = rows.find((row) => row.prevId === null);
  if (!head || byId.size !== rows.length || rows.some((row) => typeof row.id !== "string" || !row.id)) {
    return undefined;
  }

  const ordered = [head];
  let current = head;
  while (current.nextId !== null) {
    if (ordered.length >= rows.length) return undefined;
    const next = byId.get(current.nextId);
    if (!next || next.prevId !== current.id) return undefined;
    ordered.push(next);
    current = next;
  }
  return ordered.length === rows.length ? ordered : undefined;
}

export function readRoadmapCard(
  attrs: Record<string, unknown>,
  parts: Record<string, AlidocsPackagePart> | undefined,
): Roadmap | undefined {
  const { metadata } = attrs;
  if (attrs.cardType !== "hetu" || !isPlainObject(metadata) ||
      metadata.type !== ROADMAP_PLUGIN_TYPE || typeof metadata.id !== "string") {
    return undefined;
  }
  const part = parts?.[metadata.id];
  if (part?.type !== ROADMAP_PLUGIN_TYPE || !isPlainObject(part.data)) return undefined;
  const { dtdocTimeZone, diagramData } = part.data;
  if (typeof dtdocTimeZone !== "string" || !isPlainObject(diagramData)) return undefined;
  const calendar = createDateFormatter(dtdocTimeZone);
  const groups = nativeRows(diagramData.laneGroups);
  const lanes = nativeRows(diagramData.lanes);
  const items = nativeRows(diagramData.items);
  const markers = nativeRows(diagramData.markers);
  const orderedGroups = groups && orderLinkedRows(groups);
  if (!calendar || !orderedGroups || !lanes || !items || !markers) return undefined;

  const lanesByGroup = groupRows(lanes, "laneGroupId");
  const itemsByLane = groupRows(items, "laneId");
  const laneIds = new Set(lanes.map((lane) => lane.id));
  const groupIds = new Set(orderedGroups.map((group) => group.id));
  if (laneIds.size !== lanes.length ||
      [...lanesByGroup.keys()].some((id) => !groupIds.has(id)) ||
      [...itemsByLane.keys()].some((id) => !laneIds.has(id))) return undefined;

  const phases: RoadmapPhase[] = [];
  for (const group of orderedGroups) {
    const orderedLanes = orderLinkedRows(lanesByGroup.get(group.id) ?? []);
    if (!orderedLanes || typeof group.title !== "string") return undefined;
    const phase: RoadmapPhase = { title: group.title, items: [] };
    for (const lane of orderedLanes) {
      for (const item of itemsByLane.get(lane.id) ?? []) {
        const startDate = calendarDate(item.startTime, calendar);
        const endDate = calendarDate(item.endTime, calendar);
        if (!startDate || !endDate || startDate > endDate || typeof item.title !== "string") return undefined;
        phase.items.push({ title: item.title, startDate, endDate });
      }
    }
    phases.push(phase);
  }
  const milestones: Roadmap["milestones"] = [];
  for (const marker of markers) {
    const date = calendarDate(marker.timestamp, calendar);
    if (!date || typeof marker.title !== "string") return undefined;
    milestones.push({ title: marker.title, date });
  }
  return { timeZone: dtdocTimeZone, phases, milestones };
}

function matchesNativeRows(actual: unknown, expected: unknown): boolean {
  const actualRows = nativeRows(actual);
  const expectedRows = nativeRows(expected);
  if (!actualRows || !expectedRows || actualRows.length !== expectedRows.length) return false;
  const actualById = new Map(actualRows.map((row) => [row.id, row]));
  return expectedRows.every((row) => {
    const stored = actualById.get(row.id);
    return stored && Object.entries(row).every(([key, value]) => stored[key] === value);
  });
}

export function verifyRoadmapPluginPart(part: AlidocsPackagePart, expected: PluginPartInit): string[] {
  const diagram = part.data?.diagramData;
  const intended = expected.data.diagramData;
  const message = `回读插件 part（id=${expected.partId}）内嵌路线图`;
  if (!isPlainObject(diagram) || !isPlainObject(intended)) return [`${message}缺少 diagramData`];

  const reasons: string[] = [];
  if (diagram.timelineScale !== intended.timelineScale || part.data?.isWideScreen !== expected.data.isWideScreen) {
    reasons.push(`${message}的时间轴刻度或显示设置与预期不匹配`);
  }
  // 校验原生时间戳和所有已写入的行字段，允许服务端补充属性或调整存储顺序。
  for (const field of ["laneGroups", "lanes", "items", "markers"]) {
    if (!matchesNativeRows(diagram[field], intended[field])) {
      reasons.push(`${message}的 ${field} 与预期不匹配`);
    }
  }
  return reasons;
}
