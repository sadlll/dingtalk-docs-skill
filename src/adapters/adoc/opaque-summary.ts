import { isPlainObject } from "../../utils/guards.js";
import type { AlidocsPackagePart, JsonMlElement, NormalizedBlock } from "../types.js";
import { getElementAttrs, getElementChildren, isJsonMlElement } from "./jsonml.js";
import { summarizeMindmap } from "./mindmap.js";
import { extractWhiteboardSummaryLabels } from "./whiteboard.js";

interface OpaqueMetadata {
  opaqueSubtype?: string;
  opaqueSummary?: string;
}

const SUMMARY_LIMIT = 100;

function truncateSummary(text: string): string {
  const normalized = text.replace(/\s+/g, " ").trim();
  const characters = Array.from(normalized);
  return characters.length <= SUMMARY_LIMIT
    ? normalized
    : characters.slice(0, SUMMARY_LIMIT - 3).join("").trimEnd() + "...";
}

const HTML_ENTITIES: Readonly<Record<string, string>> = {
  amp: "&",
  apos: "'",
  gt: ">",
  lt: "<",
  nbsp: " ",
  quot: '"',
};

function decodeEntities(value: string): string {
  return value.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (entity, name: string) => {
    if (name.startsWith("#")) {
      const hex = name[1]?.toLowerCase() === "x";
      const point = Number.parseInt(name.slice(hex ? 2 : 1), hex ? 16 : 10);
      return point <= 0x10ffff && !(point >= 0xd800 && point <= 0xdfff)
        ? String.fromCodePoint(point)
        : entity;
    }
    return Object.hasOwn(HTML_ENTITIES, name) ? HTML_ENTITIES[name]! : entity;
  });
}

function plainNodeLabel(value: string): string {
  return decodeEntities(decodeEntities(value).replace(/<\/?[a-z][^<>]*>/gi, " "));
}

function collectDiagramLabels(data: unknown): string[] {
  const labels = new Set<string>();
  const pending = [data];
  const add = (label: string): void => {
    const text = plainNodeLabel(label).trim();
    if (text && labels.size < 3) {
      labels.add(text);
    }
  };

  while (pending.length > 0 && labels.size < 3) {
    const value = pending.pop();
    if (typeof value === "string" && /<mx(?:GraphModel|Cell)\b/i.test(value)) {
      for (const match of value.matchAll(/<mxCell\b[^<>]*?\bvalue\s*=\s*(["'])(.*?)\1/gis)) {
        add(match[2]!);
        if (labels.size >= 3) break;
      }
    } else if (Array.isArray(value)) {
      for (let index = value.length - 1; index >= 0; index -= 1) {
        pending.push(value[index]);
      }
    } else if (isPlainObject(value)) {
      const fields = Object.entries(value);
      for (const [key, field] of fields) {
        if (/^(text|label|value|topic|title|name)$/i.test(key) && typeof field === "string") {
          add(field);
        }
      }
      for (let index = fields.length - 1; index >= 0; index -= 1) {
        pending.push(fields[index]![1]);
      }
    }
  }

  return [...labels];
}

const CARD_SUBTYPES: Readonly<Record<string, string>> = {
  flowchart: "flowchart",
  drawio: "flowchart",
  mxgraph: "flowchart",
  whiteboard: "whiteboard",
  board: "whiteboard",
  draw: "whiteboard",
  mind: "mindmap",
  mindmap: "mindmap",
  roadmap: "roadmap",
  embeddedsheet: "embedded_sheet",
  spreadsheet: "embedded_sheet",
  sheet: "embedded_sheet",
  axls: "embedded_sheet",
  able: "embedded_sheet",
  multitable: "embedded_sheet",
  embeddeddoc: "embedded_doc",
  doc: "embedded_doc",
  document: "embedded_doc",
  adoc: "embedded_doc",
  textdiagram: "empty_text_diagram",
  image: "image",
  img: "image",
  video: "video",
  onlinevideo: "video",
  link: "link_card",
  linkcard: "link_card",
  url: "link_card",
  attachment: "attachment",
  file: "attachment",
  embed: "attachment",
};

function firstText(...values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === "string" && value.trim()) {
      return value.trim();
    }
  }
  return undefined;
}

function urlLabel(input: string): string | undefined {
  const value = decodeEntities(input).trim();
  if (/^(?:https?:)?\/\//i.test(value)) {
    try {
      const url = new URL(value.startsWith("//") ? `https:${value}` : value);
      const fileName = url.pathname.split("/").filter(Boolean).at(-1);
      return fileName ? `${url.hostname}/${fileName}` : url.hostname;
    } catch {
      return undefined;
    }
  }
  if (/^[a-z][a-z\d+.-]*:/i.test(value)) {
    return undefined;
  }
  return value.split(/[?#]/, 1)[0]?.split("/").filter(Boolean).at(-1);
}

function scrubSummaryUrls(text: string, media: boolean): string {
  return text.replace(/\S+/g, (word) => {
    // Keep entity-encoded quotes and whitespace inside the original URL token.
    const token = decodeEntities(word);
    const absoluteUrl = /(?:https?:)?\/\/[^\s<>"'?#]+(?:[?#][\s\S]*)?/gi;
    const withoutAbsoluteUrls = token.replace(absoluteUrl, (url) => urlLabel(url) ?? "");
    return withoutAbsoluteUrls
      .replace(media ? /\?[\s\S]+/g : /\?[^\s]*=[\s\S]*/g, "")
      .replace(/#[^\s]*=[\s\S]*/g, "");
  });
}

function summarize(subtype?: string, summary?: string): OpaqueMetadata {
  return { opaqueSubtype: subtype, opaqueSummary: summary };
}

function cardSubtype(...identifiers: Array<string | undefined>): string | undefined {
  for (const identifier of identifiers) {
    if (!identifier) continue;
    const key = identifier
      .toLowerCase()
      .replace(/^application\/x-alidocs-(?:plugin-)?/, "")
      .replace(/[-_ ]/g, "");
    if (Object.hasOwn(CARD_SUBTYPES, key)) {
      return CARD_SUBTYPES[key];
    }
  }
  return undefined;
}

const MEDIA_SUBTYPES = new Set(["image", "video", "link_card", "attachment"]);

function mediaSummary(
  attrs: Record<string, unknown>,
  metadata: Record<string, unknown> = {},
  partData: unknown = undefined,
): string | undefined {
  const cardInfo = isPlainObject(attrs.cardInfo) ? attrs.cardInfo : {};
  const data = isPlainObject(partData) ? partData : {};
  const label = firstText(
    attrs.title, attrs.name, attrs.fileName, attrs.alt, cardInfo.title,
    metadata.title, metadata.name, metadata.fileName, metadata.alt,
    data.title, data.name, data.fileName, data.alt,
  );
  if (label) return label;
  const url = firstText(
    attrs.href, attrs.src, attrs.url, cardInfo.href, cardInfo.src, cardInfo.url,
    metadata.href, metadata.src, metadata.url, data.href, data.src, data.url,
  );
  return url ? urlLabel(url) : undefined;
}

function findMediaAttrs(
  raw: JsonMlElement,
  tag: string,
): Record<string, unknown> | undefined {
  const attrs = getElementAttrs(raw);
  const isLinkCard = isPlainObject(attrs.cardInfo) && attrs.cardInfo.displayType === "card";
  if (raw[0] === tag && (tag !== "a" || isLinkCard)) {
    return attrs;
  }
  for (const child of getElementChildren(raw)) {
    if (!isJsonMlElement(child)) continue;
    const mediaAttrs = findMediaAttrs(child, tag);
    if (mediaAttrs) return mediaAttrs;
  }
  return undefined;
}

function taggedChildren(element: JsonMlElement, tag: string): JsonMlElement[] {
  return getElementChildren(element).filter(
    (child): child is JsonMlElement => isJsonMlElement(child) && child[0] === tag,
  );
}

function spanSize(value: unknown): number {
  const size = typeof value === "string" ? Number(value) : value;
  return typeof size === "number" && Number.isSafeInteger(size) && size > 1 ? size : 1;
}

function tableColumnCount(rows: readonly JsonMlElement[][]): number {
  let widest = 0;
  let occupied: { startColumn: number; endColumn: number; endRow: number }[] = [];
  for (const [rowIndex, row] of rows.entries()) {
    occupied = occupied
      .filter(({ endRow }) => endRow > rowIndex)
      .sort((left, right) => left.startColumn - right.startColumn);

    let column = 0;
    let spanIndex = 0;
    const spansFromEarlierRows = occupied.length;
    for (const cell of row) {
      const { colSpan, rowSpan, vMerge } = getElementAttrs(cell);
      const span = spanIndex < spansFromEarlierRows ? occupied[spanIndex] : undefined;
      // An explicit continuation represents the occupied columns of the earlier cell.
      if (vMerge === "continue" && span?.startColumn === column) {
        column = span.endColumn;
        spanIndex += 1;
        continue;
      }
      const width = spanSize(colSpan);
      const height = spanSize(rowSpan);

      // A cell needs a continuous run of columns free of earlier row spans.
      while (
        spanIndex < spansFromEarlierRows &&
        occupied[spanIndex]!.startColumn < column + width
      ) {
        column = Math.max(column, occupied[spanIndex]!.endColumn);
        spanIndex += 1;
      }
      const endColumn = column + width;
      if (height > 1) {
        occupied.push({ startColumn: column, endColumn, endRow: rowIndex + height });
      }
      column = endColumn;
    }
    widest = Math.max(widest, column);
  }
  return widest;
}

function summarizeOpaqueTable(
  raw: JsonMlElement,
  columns: boolean,
  extractText: (children: unknown[]) => string,
): OpaqueMetadata {
  const rows = taggedChildren(raw, "tr").map((row) => taggedChildren(row, "tc"));
  const cells = rows.flat();
  const colCount = tableColumnCount(rows);

  const reasons: string[] = [];
  const cellAttrs = cells.map(getElementAttrs);
  if (columns) reasons.push("分栏布局");
  if (cellAttrs.some((attrs) => spanSize(attrs.colSpan) > 1 || spanSize(attrs.rowSpan) > 1)) {
    reasons.push("含合并单元格");
  }
  if (cellAttrs.some((attrs) => Object.keys(attrs).some(
    (key) => /^(?:bgcolor|background(?:color)?|shading|fill)$/i.test(key),
  ))) {
    reasons.push("自定义着色");
  }
  if (cells.some((cell) => getElementChildren(cell).filter(isJsonMlElement).length > 1)) {
    reasons.push("单元格多块");
  }
  if (reasons.length === 0) reasons.push("含复杂样式、结构或内容");

  const dimensions = rows.length && colCount ? `${rows.length}行×${colCount}列，` : "";
  const firstRow = rows[0]
    ?.slice(0, 3)
    .map((cell) => getElementChildren(cell).map((child) => extractText([child])).join(" ").trim())
    .filter(Boolean)
    .join(" | ");
  const preview = firstRow ? ` · 首行：${firstRow}` : "";
  return summarize(columns ? "columns" : "complex_table", dimensions + reasons.join("、") + preview);
}

type OpaqueBlockContent = Pick<NormalizedBlock, "raw" | "type" | "text" | "opaqueReason" | "mindmap">;

export function describeOpaqueBlock(
  block: OpaqueBlockContent,
  parts: Record<string, AlidocsPackagePart> | undefined,
  extractText: (children: unknown[]) => string,
  redactText?: (text: string) => string,
): OpaqueMetadata {
  const { opaqueSubtype, opaqueSummary } = extractOpaqueMetadata(block, parts, extractText);
  const media = opaqueSubtype !== undefined && MEDIA_SUBTYPES.has(opaqueSubtype);
  const sanitize = (value: string | undefined): string => {
    if (!value) return "";
    const scrubbed = scrubSummaryUrls(value, media);
    return truncateSummary(redactText?.(scrubbed) ?? scrubbed);
  };
  const safeSubtype = sanitize(opaqueSubtype);
  const safeSummary = sanitize(opaqueSummary);
  return {
    ...(safeSubtype ? { opaqueSubtype: safeSubtype } : {}),
    ...(safeSummary ? { opaqueSummary: safeSummary } : {}),
  };
}

function extractOpaqueMetadata(
  block: OpaqueBlockContent,
  parts: Record<string, AlidocsPackagePart> | undefined,
  extractText: (children: unknown[]) => string,
): OpaqueMetadata {
  const { raw, text, type, opaqueReason, mindmap } = block;
  if (opaqueReason === "comment_anchor") {
    return summarize("comment_anchored", text.trim() ? `含评论锚点 · ${text}` : "含评论锚点");
  }
  if (opaqueReason === "footnote_ref") {
    return summarize("footnote_anchored", text.trim() ? `含脚注引用 · ${text}` : "含脚注引用");
  }
  if (mindmap) return summarize("mindmap", summarizeMindmap(mindmap.root));
  if (raw[0] === "table") {
    return summarizeOpaqueTable(raw, type === "columns", extractText);
  }
  if (opaqueReason === "inline_link_card") {
    return summarize("link_card", mediaSummary(findMediaAttrs(raw, "a") ?? {}) ?? text);
  }
  if (type === "img" || type === "image") {
    return summarize("image", mediaSummary(findMediaAttrs(raw, type) ?? {}));
  }
  if (type === "onlineVideo" || type === "video") {
    return summarize("video", mediaSummary(findMediaAttrs(raw, type) ?? {}));
  }
  if (type === "embed" || type === "attachment" || type === "file") {
    return summarize("attachment", mediaSummary(findMediaAttrs(raw, type) ?? {}));
  }
  if (raw[0] !== "card") return {};
  return describeOpaqueCard(getElementAttrs(raw), text, opaqueReason, parts);
}

function describeOpaqueCard(
  attrs: Record<string, unknown>,
  text: string,
  opaqueReason: string | undefined,
  parts: Record<string, AlidocsPackagePart> | undefined,
): OpaqueMetadata {
  const metadata = isPlainObject(attrs.metadata) ? attrs.metadata : {};
  const part = typeof metadata.id === "string" ? parts?.[metadata.id.trim()] : undefined;
  const cardType = firstText(attrs.cardType);
  const metadataType = firstText(metadata.type);
  const partType = firstText(part?.type);
  const cardInfo = isPlainObject(attrs.cardInfo) ? attrs.cardInfo : {};
  const data = part?.data;
  const hasCanvasData = typeof data === "string"
    ? /<mx(?:GraphModel|Cell)\b/i.test(data)
    : isPlainObject(data) && (Object.hasOwn(data, "mxGraphModel") || Object.hasOwn(data, "mxCellMap"));
  const subtype = cardSubtype(metadataType, partType, cardType)
    ?? (hasCanvasData ? "flowchart" : undefined)
    ?? (cardInfo.displayType === "card" ? "link_card" : undefined);
  const title = firstText(
    attrs.title, attrs.name, attrs.fileName,
    metadata.title, metadata.name, metadata.fileName,
  );
  if (subtype === "empty_text_diagram") {
    const status = opaqueReason === "invalid_text_diagram_part"
      ? "文本绘图插件载荷异常"
      : "文本绘图内容为空或缺失";
    return summarize(subtype, [status, title].filter(Boolean).join(" · "));
  }

  if (subtype && MEDIA_SUBTYPES.has(subtype)) {
    return summarize(subtype, mediaSummary(attrs, metadata, data) ?? text);
  }
  if (subtype) {
    const whiteboardLabels =
      subtype === "whiteboard" ? extractWhiteboardSummaryLabels(data) : undefined;
    const extracted =
      whiteboardLabels !== undefined ? whiteboardLabels : collectDiagramLabels(data);
    const labels = new Set([title, ...extracted].filter(Boolean));
    return summarize(subtype, [...labels].join(" · ") || text);
  }

  const rawType = metadataType ?? partType ?? cardType;
  const identifiers = [
    cardType && `cardType:${cardType}`,
    metadataType && `metadata.type:${metadataType}`,
    !metadataType && partType && `part.type:${partType}`,
  ];
  return summarize(rawType, [...identifiers, title || text].filter(Boolean).join(" · "));
}
