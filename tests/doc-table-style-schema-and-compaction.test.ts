import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { JsonMlElement } from "../src/adapters/types.js";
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
    before: JsonMlElement;
    after: JsonMlElement;
    otherBlocksMatched: boolean;
    nonMainPartsMatched: boolean;
    untouchedCellMatched: boolean;
  };
  complexMergedCellClear: {
    compactedHttpRead: { revision: number; baseVersion: number; appliedDeltaCount: number };
    beforeCell: JsonMlElement;
    afterCell: JsonMlElement;
  };
}

function loadFixture(): TableStyleCompactionFixture {
  return JSON.parse(
    fs.readFileSync(FIXTURE_PATH, "utf8"),
  ) as TableStyleCompactionFixture;
}

function wrapCellInTable(cell: JsonMlElement): JsonMlElement {
  return [
    "table",
    { uuid: "test-table-1", colsWidth: [180], styleId: 0, tblLook: 0 },
    ["tr", { uuid: "test-tr-1" }, cell],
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
});
