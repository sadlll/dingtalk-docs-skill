/**
 * Markdown 块级边界与围栏代码块扫描共享辅助：
 * 由 markdown-to-jsonml 主解析器与 local-image 写前预检共同复用，
 * 确保围栏代码块、数学公式块与块边界判定严格一致，避免规则漂移。
 */

export const HEADING_RE = /^(#{1,6})\s+(.*)$/;
export const FENCE_OPEN_RE = /^(`{3,}|~{3,})([^\n]*)$/;
export const HR_RE = /^\s*(?:(?:\*\s*){3,}|(?:-\s*){3,}|(?:_\s*){3,})$/;
export const BLOCKQUOTE_RE = /^[ \t]*>[ \t]?(.*)$/;
export const ALERT_HEADER_RE = /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\](?:\s+(.*))?$/i;
export const TASK_LIST_RE = /^([ \t]*)[-*+]\s+\[([ xX])\]\s+(.*)$/;
export const BULLET_LIST_RE = /^([ \t]*)[-*+]\s+(.*)$/;
export const ORDERED_LIST_RE = /^([ \t]*)(\d+)\.\s+(.*)$/;

export interface ConsumedFencedCodeBlock {
  rawSyntax: string;
  codeLines: string[];
  nextIndex: number;
}

export function isBlockBoundaryLine(line: string, inCallout = false): boolean {
  const trimmed = line.trim();
  if (trimmed.length === 0) {
    return true;
  }
  return (
    HEADING_RE.test(trimmed) ||
    FENCE_OPEN_RE.test(trimmed) ||
    (!inCallout && HR_RE.test(line)) ||
    BLOCKQUOTE_RE.test(line) ||
    TASK_LIST_RE.test(line) ||
    BULLET_LIST_RE.test(line) ||
    ORDERED_LIST_RE.test(line)
  );
}

export function tryConsumeFencedCodeBlock(
  lines: readonly string[],
  startIndex: number,
): ConsumedFencedCodeBlock | undefined {
  const trimmed = (lines[startIndex] ?? "").trim();
  const fenceOpen = FENCE_OPEN_RE.exec(trimmed);
  if (!fenceOpen?.[1]) {
    return undefined;
  }

  const fenceMarker = fenceOpen[1];
  const fenceChar = fenceMarker[0]!;
  const fenceLen = fenceMarker.length;
  const rawSyntax = (fenceOpen[2] ?? "").trim().split(/\s+/)[0] || "";
  const codeLines: string[] = [];
  const closeRe = new RegExp(`^${fenceChar}{${fenceLen},}\\s*$`);

  let i = startIndex + 1;
  while (i < lines.length) {
    const candidate = lines[i] ?? "";
    if (closeRe.test(candidate.trim())) {
      i += 1;
      break;
    }
    codeLines.push(candidate);
    i += 1;
  }

  return { rawSyntax, codeLines, nextIndex: i };
}
