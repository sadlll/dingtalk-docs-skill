import type { DeltaOperationValue } from "../../doc/delta-folder.js";
import { isPlainObject } from "../../utils/guards.js";
import type { JsonMlElement } from "../types.js";
import { isJsonMlElement } from "./jsonml.js";

/**
 * 表格本地 OT 增量执行器（支持 t=9/t=4/t=6/t=1）：
 * 在内存 workingTable 上以与 src/doc/delta-folder.ts 一致的语义执行单条表格增量并记录操作，
 * 保证批内多规则顺序编排时 operations 折叠结果与 expectedTable 逐字段严格相等。
 */

function getChildrenStart(element: JsonMlElement): number {
  return isPlainObject(element[1]) ? 2 : 1;
}

export function resolveElementInTable(
  table: JsonMlElement,
  pathAfterBlock: readonly number[],
): JsonMlElement | undefined {
  let current: unknown = table;
  for (const childIdx of pathAfterBlock) {
    if (!isJsonMlElement(current)) return undefined;
    const rawIdx = getChildrenStart(current) + childIdx;
    if (rawIdx < getChildrenStart(current) || rawIdx >= current.length) {
      return undefined;
    }
    current = current[rawIdx];
  }
  return isJsonMlElement(current) ? current : undefined;
}

function resolveParentInTable(
  table: JsonMlElement,
  pathAfterBlock: readonly number[],
): { parent: JsonMlElement; rawIndex: number; childrenStart: number } | undefined {
  if (pathAfterBlock.length === 0) return undefined;
  const parent = resolveElementInTable(table, pathAfterBlock.slice(0, -1));
  if (!parent) return undefined;
  const childIdx = pathAfterBlock[pathAfterBlock.length - 1]!;
  const childrenStart = getChildrenStart(parent);
  return {
    parent,
    rawIndex: childrenStart + childIdx,
    childrenStart,
  };
}

export function applyAndRecordTableOp(
  table: JsonMlElement,
  blockIndex: number,
  operations: DeltaOperationValue[],
  op: DeltaOperationValue,
): void {
  operations.push(op);

  const p = Array.isArray(op.p) ? op.p : [];
  if (p.length < 2 || p[0] !== blockIndex) {
    return;
  }
  const relPath = p.slice(1);

  switch (op.t) {
    case 9: {
      const target = resolveElementInTable(table, relPath);
      if (!target) return;
      if (!isPlainObject(target[1])) {
        target.splice(1, 0, {});
      }
      const attrs = target[1] as Record<string, unknown>;
      const nextProps = isPlainObject(op.pr) ? op.pr : {};
      const prevProps = isPlainObject(op.ppr) ? op.ppr : {};
      const nextData = isPlainObject(nextProps.data) ? nextProps.data : {};
      const prevData = isPlainObject(prevProps.data) ? prevProps.data : {};
      for (const prevKey of Object.keys(prevData)) {
        if (!(prevKey in nextData)) {
          delete attrs[prevKey];
        }
      }
      for (const [key, value] of Object.entries(nextData)) {
        if (value === undefined) {
          delete attrs[key];
        } else {
          attrs[key] = structuredClone(value);
        }
      }
      return;
    }

    case 4: {
      const np = Array.isArray(op.np) ? op.np : [];
      if (np.length < 2 || np[0] !== blockIndex) return;
      const source = resolveParentInTable(table, relPath);
      if (
        !source ||
        source.rawIndex < source.childrenStart ||
        source.rawIndex >= source.parent.length
      ) {
        return;
      }
      const [moved] = source.parent.splice(source.rawIndex, 1);
      const destination = resolveParentInTable(table, np.slice(1));
      if (!destination) {
        source.parent.splice(source.rawIndex, 0, moved);
        return;
      }
      const insertAt = Math.max(
        destination.childrenStart,
        Math.min(destination.rawIndex, destination.parent.length),
      );
      destination.parent.splice(insertAt, 0, moved);
      return;
    }

    case 6: {
      const located = resolveParentInTable(table, relPath);
      if (
        !located ||
        located.rawIndex < located.childrenStart ||
        located.rawIndex >= located.parent.length
      ) {
        return;
      }
      located.parent.splice(located.rawIndex, 1);
      return;
    }

    case 1: {
      if (op.n === undefined) return;
      const located = resolveParentInTable(table, relPath);
      if (!located) return;
      const insertAt = Math.max(
        located.childrenStart,
        Math.min(located.rawIndex, located.parent.length),
      );
      located.parent.splice(insertAt, 0, structuredClone(op.n));
      return;
    }

    default:
      return;
  }
}
