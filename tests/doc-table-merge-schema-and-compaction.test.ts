import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { JsonMlElement } from "../src/adapters/types.js";
import { readVisibleTableGrid } from "../src/adapters/adoc/table-grid.js";
import { foldDocumentDeltas, type DeltaOperationValue } from "../src/doc/delta-folder.js";
import { validateAdocBlocksSchema } from "./helpers/adoc-jsonml-validator.js";

const FIXTURE_PATH = path.resolve(
  import.meta.dirname,
  "fixtures/adoc-table-merge-compaction.json",
);

interface TableMergeCompactionFixture {
  protocolSummary: {
    nativeMergeModel: string;
    legacyMergeModel: string;
    coloredSplitFillInheritance: string;
    pureProtocolOmitHiddenRemovesKey: boolean;
    pureProtocolFullSplitRestoresSimpleTable: boolean;
  };
  nativeMergeSequence: {
    topLevelBlockIndex: number;
    initialCompacted: {
      revision: number;
      baseVersion: number;
      appliedDeltaCount: number;
      table: JsonMlElement;
    };
    steps: Array<{
      name: string;
      beforeRevision: number;
      ackVersions: number[];
      operationValues: DeltaOperationValue[];
      otherBlocksMatched: boolean;
    }>;
    finalCompacted: {
      revision: number;
      baseVersion: number;
      appliedDeltaCount: number;
      table: JsonMlElement;
    };
  };
  nativeSplitSequence: {
    topLevelBlockIndex: number;
    beforeTable: JsonMlElement;
    steps: Array<{
      name: string;
      beforeRevision: number;
      ackVersions: number[];
      operationValues: DeltaOperationValue[];
    }>;
    finalCompacted: {
      revision: number;
      baseVersion: number;
      appliedDeltaCount: number;
      table: JsonMlElement;
    };
  };
  nativeColorMergedCellThenSplit: {
    topLevelBlockIndex: number;
    beforeTable: JsonMlElement;
    mergeUncoloredOperationValues: DeltaOperationValue[];
    colorMergedCellOperationValues: DeltaOperationValue[];
    splitColoredMergedCellOperationValues: DeltaOperationValue[];
    finalCompacted: {
      revision: number;
      baseVersion: number;
      appliedDeltaCount: number;
      table: JsonMlElement;
    };
  };
  pureProtocolMergeAndOmitHiddenSplit: {
    topLevelBlockIndex: number;
    initialSimpleTable: JsonMlElement;
    merge: {
      ackVersion: number;
      compactedHttpRead: { revision: number; baseVersion: number; appliedDeltaCount: number };
      opaque: boolean;
      operationValues: DeltaOperationValue[];
      afterTable: JsonMlElement;
    };
    splitOmitHidden: {
      ackVersion: number;
      compactedHttpRead: { revision: number; baseVersion: number; appliedDeltaCount: number };
      opaque: boolean;
      operationValues: DeltaOperationValue[];
      afterTable: JsonMlElement;
    };
  };
}

function loadFixture(): TableMergeCompactionFixture {
  return JSON.parse(
    fs.readFileSync(FIXTURE_PATH, "utf8"),
  ) as TableMergeCompactionFixture;
}

function rebaseOpToBlockZero(op: DeltaOperationValue): DeltaOperationValue {
  const next: DeltaOperationValue = { ...op };
  if (Array.isArray(op.p)) {
    next.p = [0, ...op.p.slice(1)];
  }
  const maybeNp = (op as DeltaOperationValue & { np?: number[] }).np;
  if (Array.isArray(maybeNp)) {
    (next as DeltaOperationValue & { np?: number[] }).np = [0, ...maybeNp.slice(1)];
  }
  return next;
}

function wrapOperations(
  mainPartId: string,
  operationValues: readonly DeltaOperationValue[],
): string {
  return JSON.stringify(
    operationValues.map((value) => ({
      targetId: mainPartId,
      targetType: "application/x-alidocs-word",
      version: 1,
      value: rebaseOpToBlockZero(value),
    })),
  );
}

describe("DingTalk table-merge JSONML schema & compaction fixture invariants (#57)", () => {
  it("folds recorded native merge deltas (t:9 hidden/span + t:4 move + t:1 empty paragraph) identically to server compaction", () => {
    const fixture = loadFixture();
    const mainPartId = "main";
    const { initialCompacted, steps, finalCompacted } = fixture.nativeMergeSequence;

    expect(finalCompacted.appliedDeltaCount).toBe(0);
    expect(finalCompacted.baseVersion).toBe(finalCompacted.revision);

    const folded = foldDocumentDeltas({
      body: ["root", {}, initialCompacted.table],
      baseVersion: initialCompacted.revision,
      mainPartId,
      inlineDeltas: steps.map((step, index) => ({
        version: initialCompacted.revision + index + 1,
        operations: wrapOperations(mainPartId, step.operationValues),
      })),
    });

    expect(folded.revision).toBe(finalCompacted.revision);
    expect(folded.appliedDeltaCount).toBe(steps.length);
    expect(folded.body[2]).toEqual(finalCompacted.table);
  });

  it("folds recorded native split, colored-merged-cell split, and pure-protocol omit-hidden split deltas identically to server compaction", () => {
    const fixture = loadFixture();
    const mainPartId = "main";

    // 1. Native split sequence (horizontal colored, absorbed 2x2 colored, remaining 2x2 colored -> all 1x1)
    const { beforeTable, steps, finalCompacted } = fixture.nativeSplitSequence;
    expect(finalCompacted.appliedDeltaCount).toBe(0);
    expect(finalCompacted.baseVersion).toBe(finalCompacted.revision);
    const foldedSplits = foldDocumentDeltas({
      body: ["root", {}, beforeTable],
      baseVersion: 235,
      mainPartId,
      inlineDeltas: steps.map((step, index) => ({
        version: 236 + index,
        operations: wrapOperations(mainPartId, step.operationValues),
      })),
    });
    expect(foldedSplits.revision).toBe(finalCompacted.revision);
    expect(foldedSplits.body[2]).toEqual(finalCompacted.table);

    // 2. Native merge uncolored -> color merged cell (writes fill onto all 4 physical tcs) -> split (all 4 inherit fill)
    const colorThenSplit = fixture.nativeColorMergedCellThenSplit;
    expect(colorThenSplit.finalCompacted.appliedDeltaCount).toBe(0);
    expect(colorThenSplit.finalCompacted.baseVersion).toBe(
      colorThenSplit.finalCompacted.revision,
    );
    const foldedColorSplit = foldDocumentDeltas({
      body: ["root", {}, colorThenSplit.beforeTable],
      baseVersion: 238,
      mainPartId,
      inlineDeltas: [
        {
          version: 239,
          operations: wrapOperations(mainPartId, colorThenSplit.mergeUncoloredOperationValues),
        },
        {
          version: 240,
          operations: wrapOperations(mainPartId, colorThenSplit.colorMergedCellOperationValues),
        },
        {
          version: 242,
          operations: wrapOperations(
            mainPartId,
            colorThenSplit.splitColoredMergedCellOperationValues,
          ),
        },
      ],
    });
    expect(foldedColorSplit.body[2]).toEqual(colorThenSplit.finalCompacted.table);

    // 3. Pure-protocol keep-top-left merge + pure-protocol split omitting `hidden` key (restores simple table)
    const pureFlow = fixture.pureProtocolMergeAndOmitHiddenSplit;
    expect(pureFlow.merge.compactedHttpRead.appliedDeltaCount).toBe(0);
    expect(pureFlow.splitOmitHidden.compactedHttpRead.appliedDeltaCount).toBe(0);
    expect(pureFlow.splitOmitHidden.opaque).toBe(false);

    const foldedPureMerge = foldDocumentDeltas({
      body: ["root", {}, pureFlow.initialSimpleTable],
      baseVersion: 242,
      mainPartId,
      inlineDeltas: [
        {
          version: 243,
          operations: wrapOperations(mainPartId, pureFlow.merge.operationValues),
        },
      ],
    });
    expect(foldedPureMerge.body[2]).toEqual(pureFlow.merge.afterTable);

    const foldedPureSplit = foldDocumentDeltas({
      body: ["root", {}, pureFlow.merge.afterTable],
      baseVersion: 243,
      mainPartId,
      inlineDeltas: [
        {
          version: 244,
          operations: wrapOperations(mainPartId, pureFlow.splitOmitHidden.operationValues),
        },
      ],
    });
    expect(foldedPureSplit.body[2]).toEqual(pureFlow.splitOmitHidden.afterTable);

    // Verify `hidden` key is completely removed from every tc after omitting `hidden` in pr.data
    const splitRows = (foldedPureSplit.body[2] as JsonMlElement).slice(2) as JsonMlElement[];
    for (const row of splitRows) {
      for (const cell of row.slice(2) as JsonMlElement[]) {
        expect("hidden" in (cell[1] as Record<string, unknown>)).toBe(false);
      }
    }
  });

  it("safely ignores invalid t:4 move operations (self-descendant or invalid destination) without corrupting body", () => {
    const initialBody: JsonMlElement = [
      "root",
      {},
      [
        "p",
        { uuid: "p-1" },
        ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, "段落一"]],
      ],
      [
        "p",
        { uuid: "p-2" },
        ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, "段落二"]],
      ],
    ];
    const folded = foldDocumentDeltas({
      body: initialBody,
      baseVersion: 1,
      mainPartId: "main",
      inlineDeltas: [
        {
          version: 2,
          operations: JSON.stringify([
            {
              targetId: "main",
              targetType: "application/x-alidocs-word",
              version: 1,
              value: { t: 4, p: [0], np: [0, 0], v: 1, rt: "body" },
            },
            {
              targetId: "main",
              targetType: "application/x-alidocs-word",
              version: 1,
              value: { t: 4, p: [0], np: [99, 0], v: 1, rt: "body" },
            },
          ]),
        },
      ],
    });
    expect(folded.body).toEqual(initialBody);
  });

  it("accepts all sanitized compacted merge/split tables (hidden:true full-matrix and legacy vMerge+trailing-blank-tc)", () => {
    const fixture = loadFixture();
    const legacyStyleFixture = JSON.parse(
      fs.readFileSync(
        path.resolve(import.meta.dirname, "fixtures/adoc-table-style-compaction.json"),
        "utf8",
      ),
    ) as { complexTableAtomicStyling: { before: JsonMlElement; after: JsonMlElement } };

    expect(
      validateAdocBlocksSchema([
        fixture.nativeMergeSequence.initialCompacted.table,
        fixture.nativeMergeSequence.finalCompacted.table,
        fixture.nativeSplitSequence.finalCompacted.table,
        fixture.nativeColorMergedCellThenSplit.finalCompacted.table,
        fixture.pureProtocolMergeAndOmitHiddenSplit.initialSimpleTable,
        fixture.pureProtocolMergeAndOmitHiddenSplit.merge.afterTable,
        fixture.pureProtocolMergeAndOmitHiddenSplit.splitOmitHidden.afterTable,
        legacyStyleFixture.complexTableAtomicStyling.before,
        legacyStyleFixture.complexTableAtomicStyling.after,
      ]),
    ).toEqual([]);
  });

  it("rejects invalid colSpan/rowSpan, orphan/malformed hidden cells, invalid/orphan vMerge, mixed models, and non-blank trailing overflow cells", () => {
    const mkCell = (
      uuid: string,
      text: string,
      extraAttrs: Record<string, unknown> = {},
    ): JsonMlElement => [
      "tc",
      { uuid, ...extraAttrs },
      [
        "p",
        { uuid: `p-${uuid}` },
        ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, text]],
      ],
    ];

    // 1. Non-positive / non-integer spans
    const badSpanTable: JsonMlElement = [
      "table",
      { uuid: "bad-tbl-span", colsWidth: [120, 120] },
      [
        "tr",
        { uuid: "tr-1" },
        mkCell("tc-1", "A", { colSpan: 0, rowSpan: 1 }),
        mkCell("tc-2", "B", { colSpan: 1, rowSpan: 1.5 }),
      ],
    ];
    expect(validateAdocBlocksSchema([badSpanTable])).toEqual([
      expect.stringContaining("invalid colSpan"),
      expect.stringContaining("invalid rowSpan"),
    ]);

    // 2. Orphan hidden:true cell not covered by any merged origin
    const orphanHiddenTable: JsonMlElement = [
      "table",
      { uuid: "bad-tbl-orphan-hidden", colsWidth: [120, 120] },
      [
        "tr",
        { uuid: "tr-1" },
        mkCell("tc-1", "A", { colSpan: 1, rowSpan: 1 }),
        mkCell("tc-2", "", { colSpan: 1, rowSpan: 1, hidden: true }),
      ],
    ];
    expect(validateAdocBlocksSchema([orphanHiddenTable])).toEqual([
      expect.stringContaining("orphan hidden cell"),
    ]);

    // 3. hidden:true with span > 1 or non-boolean hidden
    const badHiddenAttrsTable: JsonMlElement = [
      "table",
      { uuid: "bad-tbl-hidden-attrs", colsWidth: [120, 120] },
      [
        "tr",
        { uuid: "tr-1" },
        mkCell("tc-1", "A", { colSpan: 2, rowSpan: 1 }),
        mkCell("tc-2", "", { colSpan: 2, rowSpan: 1, hidden: true }),
      ],
    ];
    expect(validateAdocBlocksSchema([badHiddenAttrsTable])).toEqual(
      expect.arrayContaining([expect.stringContaining("hidden cell must have colSpan=1 and rowSpan=1")]),
    );

    const nonBooleanHiddenTable: JsonMlElement = [
      "table",
      { uuid: "bad-tbl-hidden-type", colsWidth: [120] },
      ["tr", { uuid: "tr-1" }, mkCell("tc-1", "A", { hidden: "true" })],
    ];
    expect(validateAdocBlocksSchema([nonBooleanHiddenTable])).toEqual([
      expect.stringContaining("invalid hidden attribute"),
    ]);

    // 4. Span out of bounds (rowSpan exceeds remaining rows)
    const outOfBoundsSpanTable: JsonMlElement = [
      "table",
      { uuid: "bad-tbl-oob", colsWidth: [120, 120] },
      [
        "tr",
        { uuid: "tr-1" },
        mkCell("tc-1", "A", { colSpan: 1, rowSpan: 2 }),
        mkCell("tc-2", "B", { colSpan: 1, rowSpan: 1 }),
      ],
    ];
    expect(validateAdocBlocksSchema([outOfBoundsSpanTable])).toEqual([
      expect.stringContaining("exceeds remaining rows"),
    ]);

    // 5. Invalid vMerge value & orphan vMerge:"continue"
    const invalidVMergeTable: JsonMlElement = [
      "table",
      { uuid: "bad-tbl-vmerge-val", colsWidth: [120] },
      ["tr", { uuid: "tr-1" }, mkCell("tc-1", "A", { vMerge: "restart" })],
    ];
    expect(validateAdocBlocksSchema([invalidVMergeTable])).toEqual([
      expect.stringContaining('invalid vMerge attribute (expected "continue")'),
    ]);

    const orphanVMergeTable: JsonMlElement = [
      "table",
      { uuid: "bad-tbl-orphan-vmerge", colsWidth: [120] },
      ["tr", { uuid: "tr-1" }, mkCell("tc-1", "", { colSpan: 1, rowSpan: 1, vMerge: "continue" })],
    ];
    expect(validateAdocBlocksSchema([orphanVMergeTable])).toEqual([
      expect.stringContaining("orphan vMerge"),
    ]);

    // 6. Mixing hidden:true and vMerge:"continue" in the same table
    const mixedModelTable: JsonMlElement = [
      "table",
      { uuid: "bad-tbl-mixed", colsWidth: [120, 120] },
      [
        "tr",
        { uuid: "tr-1" },
        mkCell("tc-1", "A", { colSpan: 2, rowSpan: 2 }),
        mkCell("tc-2", "", { colSpan: 1, rowSpan: 1, hidden: true }),
      ],
      [
        "tr",
        { uuid: "tr-2" },
        mkCell("tc-3", "", { colSpan: 2, rowSpan: 1, vMerge: "continue" }),
      ],
    ];
    expect(validateAdocBlocksSchema([mixedModelTable])).toEqual(
      expect.arrayContaining([
        expect.stringContaining("cannot mix hidden:true and vMerge:\"continue\""),
      ]),
    );

    // 7. Non-blank trailing overflow tc after declared colsWidth
    const nonBlankTrailingTable: JsonMlElement = [
      "table",
      { uuid: "bad-tbl-trailing", colsWidth: [120, 120] },
      [
        "tr",
        { uuid: "tr-1" },
        mkCell("tc-1", "A", { colSpan: 2, rowSpan: 1 }),
        mkCell("tc-extra", "非法尾部内容", { colSpan: 1, rowSpan: 1 }),
      ],
    ];
    expect(validateAdocBlocksSchema([nonBlankTrailingTable])).toEqual([
      expect.stringContaining("non-blank trailing overflow cell"),
    ]);

    // 8. vMerge="continue" with rowSpan > 1 or mismatched colSpan
    const vMergeBadRowSpanTable: JsonMlElement = [
      "table",
      { uuid: "bad-tbl-vmerge-rs", colsWidth: [120] },
      ["tr", { uuid: "tr-1" }, mkCell("tc-1", "A", { colSpan: 1, rowSpan: 2 })],
      ["tr", { uuid: "tr-2" }, mkCell("tc-2", "", { colSpan: 1, rowSpan: 2, vMerge: "continue" })],
    ];
    expect(validateAdocBlocksSchema([vMergeBadRowSpanTable])).toEqual(
      expect.arrayContaining([
        expect.stringContaining('vMerge="continue" cell must have rowSpan=1'),
      ]),
    );

    const vMergeMismatchColSpanTable: JsonMlElement = [
      "table",
      { uuid: "bad-tbl-vmerge-cs", colsWidth: [120, 120] },
      ["tr", { uuid: "tr-1" }, mkCell("tc-1", "A", { colSpan: 2, rowSpan: 2 })],
      [
        "tr",
        { uuid: "tr-2" },
        mkCell("tc-2", "", { colSpan: 1, rowSpan: 1, vMerge: "continue" }),
        mkCell("tc-3", "B", { colSpan: 1, rowSpan: 1 }),
      ],
    ];
    expect(validateAdocBlocksSchema([vMergeMismatchColSpanTable])).toEqual([
      expect.stringContaining('orphan vMerge="continue" cell'),
    ]);

    // 9. Missing hidden:true on covered slot inside a hidden-matrix table
    const missingHiddenInMatrixTable: JsonMlElement = [
      "table",
      { uuid: "bad-tbl-missing-hidden", colsWidth: [120, 120] },
      [
        "tr",
        { uuid: "tr-1" },
        mkCell("tc-1", "A", { colSpan: 2, rowSpan: 2 }),
        mkCell("tc-2", "", { colSpan: 1, rowSpan: 1, hidden: true }),
      ],
      [
        "tr",
        { uuid: "tr-2" },
        mkCell("tc-3", "非法可见格", { colSpan: 1, rowSpan: 1 }),
        mkCell("tc-4", "", { colSpan: 1, rowSpan: 1, hidden: true }),
      ],
    ];
    expect(validateAdocBlocksSchema([missingHiddenInMatrixTable])).toEqual([
      expect.stringContaining("overlapping visible cell"),
    ]);

    // 10. Row-0 colSpan overflow when colsWidth/colWidths is omitted in a hidden-matrix table
    const row0OverflowNoWidthsTable: JsonMlElement = [
      "table",
      { uuid: "bad-tbl-row0-overflow-no-widths" },
      [
        "tr",
        { uuid: "tr-1" },
        mkCell("tc-1", "A", { colSpan: 5, rowSpan: 1 }),
        mkCell("tc-2", "", { colSpan: 1, rowSpan: 1, hidden: true }),
      ],
    ];
    expect(validateAdocBlocksSchema([row0OverflowNoWidthsTable])).toEqual(
      expect.arrayContaining([expect.stringContaining("colSpan=5")]),
    );
    expect(readVisibleTableGrid(row0OverflowNoWidthsTable)).toBeUndefined();

    // 11. Multi-row row-0 colSpan overflow leaving out-of-bounds occupied slots when colsWidth is omitted
    const row0MultiRowOverflowNoWidthsTable: JsonMlElement = [
      "table",
      { uuid: "bad-tbl-row0-multirow-overflow" },
      [
        "tr",
        { uuid: "tr-1" },
        mkCell("tc-1", "A", { colSpan: 3, rowSpan: 2 }),
        mkCell("tc-2", "", { colSpan: 1, rowSpan: 1, hidden: true }),
      ],
      [
        "tr",
        { uuid: "tr-2" },
        mkCell("tc-3", "", { colSpan: 1, rowSpan: 1, hidden: true }),
        mkCell("tc-4", "", { colSpan: 1, rowSpan: 1, hidden: true }),
      ],
    ];
    expect(validateAdocBlocksSchema([row0MultiRowOverflowNoWidthsTable])).toEqual(
      expect.arrayContaining([expect.stringContaining("colSpan=3")]),
    );
    expect(readVisibleTableGrid(row0MultiRowOverflowNoWidthsTable)).toBeUndefined();
  });
});
