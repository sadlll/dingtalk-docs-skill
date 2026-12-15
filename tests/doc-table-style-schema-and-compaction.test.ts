import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { JsonMlElement } from "../src/adapters/types.js";
import { foldDocumentDeltas, type DeltaOperationValue } from "../src/doc/delta-folder.js";
import { validateAdocBlocksSchema } from "./helpers/adoc-jsonml-validator.js";

const FIXTURE_PATH = path.resolve(
  import.meta.dirname,
  "fixtures/adoc-table-style-compaction.json",
);

interface TableStyleCompactionFixture {
  nativePalettes: {
    standard: string[][];
    art: string[][];
    semanticMapping: Record<
      string,
      { background: string; textColor: string; backgroundSource: string; textColorSource: string }
    >;
    arbitraryHexSupported: boolean;
    verifiedArbitraryHexSamples: { background: string; textColor: string };
  };
  nativeWebUiClearArtifacts: {
    compactedCell: JsonMlElement;
  };
  complexTableAtomicStyling: {
    compactedHttpRead: { revision: number; baseVersion: number; appliedDeltaCount: number };
    topLevelBlockIndex: number;
    operationValues: DeltaOperationValue[];
    before: JsonMlElement;
    after: JsonMlElement;
    otherBlocksMatched: boolean;
    nonMainPartsMatched: boolean;
    untouchedCellMatched: boolean;
  };
  complexMergedCellClear: {
    compactedHttpRead: { revision: number; baseVersion: number; appliedDeltaCount: number };
    operationValues: DeltaOperationValue[];
    beforeCell: JsonMlElement;
    afterCell: JsonMlElement;
  };
  compactedNoOps: Array<{
    description: string;
    operationValues: DeltaOperationValue[];
  }>;
}

function loadFixture(): TableStyleCompactionFixture {
  return JSON.parse(
    fs.readFileSync(FIXTURE_PATH, "utf8"),
  ) as TableStyleCompactionFixture;
}

function wrapCellInTable(cell: JsonMlElement): JsonMlElement {
  const attrs = (cell[1] ?? {}) as Record<string, unknown>;
  const colSpan = typeof attrs.colSpan === "number" && attrs.colSpan >= 1 ? attrs.colSpan : 1;
  const rowSpan = typeof attrs.rowSpan === "number" && attrs.rowSpan >= 1 ? attrs.rowSpan : 1;
  const makeHiddenCell = (r: number, c: number): JsonMlElement => [
    "tc",
    { uuid: `test-hidden-tc-${r}-${c}`, colSpan: 1, rowSpan: 1, hidden: true },
    [
      "p",
      { uuid: `test-hidden-p-${r}-${c}` },
      ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, ""]],
    ],
  ];
  const rows: JsonMlElement[] = [];
  for (let r = 0; r < rowSpan; r += 1) {
    const rowCells: JsonMlElement[] = [];
    for (let c = 0; c < colSpan; c += 1) {
      rowCells.push(r === 0 && c === 0 ? cell : makeHiddenCell(r, c));
    }
    rows.push(["tr", { uuid: `test-tr-${r + 1}` }, ...rowCells]);
  }
  return [
    "table",
    {
      uuid: "test-table-1",
      colsWidth: Array.from({ length: colSpan }, () => 180),
      styleId: 0,
      tblLook: 0,
    },
    ...rows,
  ];
}

describe("DingTalk table-style JSONML schema & compaction fixture invariants (#50)", () => {
  it("accepts all sanitized compacted complex tables and native web UI clear artifacts", () => {
    const fixture = loadFixture();
    expect(fixture.complexTableAtomicStyling.compactedHttpRead.appliedDeltaCount).toBe(0);
    expect(fixture.complexTableAtomicStyling.compactedHttpRead.baseVersion).toBe(
      fixture.complexTableAtomicStyling.compactedHttpRead.revision,
    );
    expect(fixture.complexTableAtomicStyling.otherBlocksMatched).toBe(true);
    expect(fixture.complexTableAtomicStyling.nonMainPartsMatched).toBe(true);
    expect(fixture.complexTableAtomicStyling.untouchedCellMatched).toBe(true);

    expect(
      validateAdocBlocksSchema([
        fixture.complexTableAtomicStyling.before,
        fixture.complexTableAtomicStyling.after,
        wrapCellInTable(fixture.nativeWebUiClearArtifacts.compactedCell),
        wrapCellInTable(fixture.complexMergedCellClear.beforeCell),
        wrapCellInTable(fixture.complexMergedCellClear.afterCell),
      ]),
    ).toEqual([]);
  });

  it("rejects non-hex tc.fill values and nested tc.data residue from unflattened t=9 ops", () => {
    const invalidFillTable = wrapCellInTable([
      "tc",
      { uuid: "bad-tc-1", colSpan: 1, rowSpan: 1, fill: "blue" },
      [
        "p",
        { uuid: "bad-p-1" },
        ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, "文本"]],
      ],
    ]);
    const nestedDataTable = wrapCellInTable([
      "tc",
      {
        uuid: "bad-tc-2",
        colSpan: 1,
        rowSpan: 1,
        data: { uuid: "bad-tc-2", fill: "#E8F2FE" },
      },
      [
        "p",
        { uuid: "bad-p-2" },
        ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, "文本"]],
      ],
    ]);

    expect(validateAdocBlocksSchema([invalidFillTable])).toEqual([
      expect.stringContaining(".tc: invalid fill color"),
    ]);
    expect(validateAdocBlocksSchema([nestedDataTable])).toEqual([
      expect.stringContaining(".tc: unexpected nested data object"),
    ]);
  });

  it("rejects deprecated non-rendering write-side tc.bgcolor by default, while allowing legacy read-side fixtures with allowLegacyTcBgcolor", () => {
    const legacyBgcolorTable = wrapCellInTable([
      "tc",
      { uuid: "legacy-tc-1", colSpan: 1, rowSpan: 1, bgcolor: "#FFF2CC" },
      [
        "p",
        { uuid: "legacy-p-1" },
        ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, "遗留底色"]],
      ],
    ]);

    expect(validateAdocBlocksSchema([legacyBgcolorTable])).toEqual([
      expect.stringContaining('deprecated non-rendering attribute "bgcolor"'),
    ]);
    expect(
      validateAdocBlocksSchema([legacyBgcolorTable], {
        allowLegacyTcBgcolor: true,
      }),
    ).toEqual([]);
  });

  it("rejects object-shaped or non-hex leaf.color values while allowing compacted #RRGGBB and empty string", () => {
    const objectColorTable = wrapCellInTable([
      "tc",
      { uuid: "ok-tc-1", colSpan: 1, rowSpan: 1 },
      [
        "p",
        { uuid: "ok-p-1" },
        [
          "span",
          { "data-type": "text" },
          ["span", { "data-type": "leaf", color: { value: "#1564DC" } }, "文本"],
        ],
      ],
    ]);
    const shortHexTable = wrapCellInTable([
      "tc",
      { uuid: "ok-tc-2", colSpan: 1, rowSpan: 1 },
      [
        "p",
        { uuid: "ok-p-2" },
        [
          "span",
          { "data-type": "text" },
          ["span", { "data-type": "leaf", color: "#123" }, "文本"],
        ],
      ],
    ]);

    expect(validateAdocBlocksSchema([objectColorTable])).toEqual([
      expect.stringContaining("leaf: invalid color"),
    ]);
    expect(validateAdocBlocksSchema([shortHexTable])).toEqual([
      expect.stringContaining("leaf: invalid color"),
    ]);
  });

  it("covers all 7 semantic colors sourced directly from DingTalk native palettes", () => {
    const fixture = loadFixture();
    const { standard, art, semanticMapping, arbitraryHexSupported, verifiedArbitraryHexSamples } =
      fixture.nativePalettes;
    const allNativeHexes = new Set([...standard.flat(), ...art.flat()]);
    const requiredColors = ["gray", "blue", "green", "yellow", "orange", "red", "purple"];

    expect(arbitraryHexSupported).toBe(true);
    expect(verifiedArbitraryHexSamples.background).toMatch(/^#[0-9A-F]{6}$/);
    expect(verifiedArbitraryHexSamples.textColor).toMatch(/^#[0-9A-F]{6}$/);

    for (const name of requiredColors) {
      const entry = semanticMapping[name];
      expect(entry, `missing semantic color ${name}`).toBeDefined();
      expect(entry!.background).toMatch(/^#[0-9A-F]{6}$/);
      expect(entry!.textColor).toMatch(/^#[0-9A-F]{6}$/);
      expect(allNativeHexes.has(entry!.background), `${name}.background not in native palette`).toBe(
        true,
      );
      expect(allNativeHexes.has(entry!.textColor), `${name}.textColor not in native palette`).toBe(
        true,
      );
    }
  });

  it("folds #50 real t:9/t:0/t:5 compaction operations identically to DingTalk server compaction (and treats t:5 with empty m.d as no-op)", () => {
    const fixture = loadFixture();
    const mainPartId = "main";

    // 重放 complexTableAtomicStyling 全部 t:9 + t:0 操作
    const atomicOps = fixture.complexTableAtomicStyling.operationValues.map((op) => ({
      targetId: mainPartId,
      targetType: "application/x-alidocs-word",
      version: 1,
      value: {
        ...op,
        p: [0, ...(op.p?.slice(1) ?? [])],
      },
    }));
    const foldedAtomic = foldDocumentDeltas({
      body: ["root", {}, fixture.complexTableAtomicStyling.before],
      baseVersion: 219,
      mainPartId,
      inlineDeltas: [{ version: 220, operations: JSON.stringify(atomicOps) }],
    });
    expect(foldedAtomic.body[2]).toEqual(fixture.complexTableAtomicStyling.after);

    // 重放 complexMergedCellClear 全部 t:9 + t:5 清除操作
    const clearOps = fixture.complexMergedCellClear.operationValues.map((op) => ({
      targetId: mainPartId,
      targetType: "application/x-alidocs-word",
      version: 1,
      value: {
        ...op,
        p: [0, ...(op.p?.slice(1) ?? [])],
      },
    }));
    const foldedClear = foldDocumentDeltas({
      body: ["root", {}, wrapCellInTable(fixture.complexMergedCellClear.beforeCell)],
      baseVersion: 220,
      mainPartId,
      inlineDeltas: [{ version: 221, operations: JSON.stringify(clearOps) }],
    });
    expect(((foldedClear.body[2] as JsonMlElement)[2] as JsonMlElement)[2]).toEqual(
      fixture.complexMergedCellClear.afterCell,
    );

    // t:5 传入空 m.d: {} 与真实服务端压缩行为一致：不移除 color
    const coloredCell: JsonMlElement = [
      "tc",
      { uuid: "noop-tc-1", colSpan: 1, rowSpan: 1 },
      [
        "p",
        { uuid: "noop-p-1" },
        [
          "span",
          { "data-type": "text" },
          ["span", { "data-type": "leaf", color: "#123456" }, "状态：待评审"],
        ],
      ],
    ];
    const emptyMarkDataEntry = fixture.compactedNoOps.find((entry) =>
      entry.description.includes("t=5"),
    );
    expect(emptyMarkDataEntry).toBeDefined();
    const emptyMarkDataOp = emptyMarkDataEntry!.operationValues[0]!;
    const foldedNoOp = foldDocumentDeltas({
      body: ["root", {}, wrapCellInTable(coloredCell)],
      baseVersion: 216,
      mainPartId,
      inlineDeltas: [
        {
          version: 217,
          operations: JSON.stringify([
            {
              targetId: mainPartId,
              targetType: "application/x-alidocs-word",
              version: 1,
              value: {
                ...emptyMarkDataOp,
                p: [0, 0, 0, 0, 0],
              },
            },
          ]),
        },
      ],
    });
    expect(((foldedNoOp.body[2] as JsonMlElement)[2] as JsonMlElement)[2]).toEqual(coloredCell);
  });
});
