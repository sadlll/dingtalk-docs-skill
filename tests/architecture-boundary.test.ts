import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");
const SRC_ROOT = path.join(REPO_ROOT, "src");

/**
 * 确定性架构分层守门测试：
 * 1. `src/doc/*.ts` 通用文档管线（http-reader / update-pipeline / rename-pipeline / node-ref / content-fingerprint 等）
 *    仅通过 `adapters/registry` 与 `adapters/types` 交互，禁止直接耦合 `adapters/adoc/*` 私有子模块
 *    （仅 `delta-folder.ts` 显式豁免 `../adapters/adoc/inline-text.js` 用于 `t=0/2/5/7` 文本 span 折叠）。
 * 2. `src/transport/**`、`src/auth/**`、`src/config/**`、`src/security/**`、`src/smoke/**`
 *    禁止直接导入 `adapters/adoc/*`。
 * 3. `src/adapters/adoc/**` 保持纯离线转换语义，禁止对 `transport/` 或 `auth/` 产生运行时导入（仅允许 `import type`）。
 */

interface ExtractedImport {
  specifier: string;
  isTypeOnly: boolean;
}

const STATIC_IMPORT_RE =
  /(?:^|\n)\s*(?:import|export)\s+(type\s+)?(?:[\s\S]*?\s+from\s+)?["']([^"']+)["']/g;
const DYNAMIC_IMPORT_RE = /\bimport\(\s*["']([^"']+)["']\s*\)/g;

function extractImportSpecifiers(source: string): ExtractedImport[] {
  const results: ExtractedImport[] = [];
  for (const match of source.matchAll(STATIC_IMPORT_RE)) {
    results.push({
      isTypeOnly: Boolean(match[1]),
      specifier: match[2]!,
    });
  }
  for (const match of source.matchAll(DYNAMIC_IMPORT_RE)) {
    results.push({
      isTypeOnly: false,
      specifier: match[1]!,
    });
  }
  return results;
}

function listTsFiles(dir: string, recursive: boolean): string[] {
  if (!fs.existsSync(dir)) {
    return [];
  }
  const files: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (recursive) {
        files.push(...listTsFiles(abs, true));
      }
    } else if (entry.isFile() && entry.name.endsWith(".ts")) {
      files.push(abs);
    }
  }
  return files.sort();
}

function resolveImportToSrcRel(fileAbs: string, specifier: string): string | undefined {
  if (!specifier.startsWith(".")) {
    return undefined;
  }
  const resolved = path.resolve(path.dirname(fileAbs), specifier).replace(/\.js$/, ".ts");
  const rel = path.relative(SRC_ROOT, resolved).split(path.sep).join("/");
  return rel.startsWith("..") ? undefined : rel;
}

function findAdocBoundaryViolations(
  files: readonly string[],
  allowedRelImportsByFile: Readonly<Record<string, ReadonlySet<string>>> = {},
): string[] {
  const violations: string[] = [];
  for (const fileAbs of files) {
    const fileRel = path.relative(SRC_ROOT, fileAbs).split(path.sep).join("/");
    const allowed = allowedRelImportsByFile[fileRel];
    const source = fs.readFileSync(fileAbs, "utf8");
    for (const imp of extractImportSpecifiers(source)) {
      const targetRel = resolveImportToSrcRel(fileAbs, imp.specifier);
      if (!targetRel?.startsWith("adapters/adoc/")) {
        continue;
      }
      if (allowed?.has(targetRel)) {
        continue;
      }
      violations.push(`${fileRel} -> ${targetRel} (via "${imp.specifier}")`);
    }
  }
  return violations;
}

describe("architecture layer boundary guardrails", () => {
  it("prevents generic src/doc/*.ts pipeline modules from importing private src/adapters/adoc/* submodules", () => {
    const docCoreFiles = listTsFiles(path.join(SRC_ROOT, "doc"), false);
    expect(docCoreFiles.length).toBeGreaterThanOrEqual(5);

    const violations = findAdocBoundaryViolations(docCoreFiles, {
      // delta-folder 负责主文档 JSONML body 文本 span 协同增量折叠
      "doc/delta-folder.ts": new Set(["adapters/adoc/inline-text.ts"]),
    });
    expect(violations).toEqual([]);
  });

  it("prevents transport, auth, config, security, and smoke layers from importing src/adapters/adoc/*", () => {
    const isolatedDirs = ["transport", "auth", "config", "security", "smoke"];
    const files = isolatedDirs.flatMap((dir) =>
      listTsFiles(path.join(SRC_ROOT, dir), true),
    );
    expect(files.length).toBeGreaterThan(0);

    expect(findAdocBoundaryViolations(files)).toEqual([]);
  });

  it("keeps src/adapters/adoc/** free of runtime imports from transport or auth layers", () => {
    const adocFiles = listTsFiles(path.join(SRC_ROOT, "adapters", "adoc"), true);
    expect(adocFiles.length).toBeGreaterThan(0);

    const violations: string[] = [];
    for (const fileAbs of adocFiles) {
      const fileRel = path.relative(SRC_ROOT, fileAbs).split(path.sep).join("/");
      const source = fs.readFileSync(fileAbs, "utf8");
      for (const imp of extractImportSpecifiers(source)) {
        if (imp.isTypeOnly) {
          continue;
        }
        const targetRel = resolveImportToSrcRel(fileAbs, imp.specifier);
        if (
          targetRel &&
          (targetRel.startsWith("transport/") || targetRel.startsWith("auth/"))
        ) {
          violations.push(`${fileRel} -> ${targetRel} (runtime import "${imp.specifier}")`);
        }
      }
    }

    expect(violations).toEqual([]);
  });

  it("detects both static and dynamic private adoc imports in boundary scanner", () => {
    const syntheticSource = [
      'import { readTableMetadata } from "../adapters/adoc/table-metadata.js";',
      'import type { JsonMlElement } from "../adapters/types.js";',
      'const mod = await import("../adapters/adoc/table-style.js");',
    ].join("\n");

    const extracted = extractImportSpecifiers(syntheticSource);
    const fakeFileAbs = path.join(SRC_ROOT, "doc", "update-pipeline.ts");
    const adocTargets = extracted
      .map((imp) => resolveImportToSrcRel(fakeFileAbs, imp.specifier))
      .filter((rel): rel is string => Boolean(rel?.startsWith("adapters/adoc/")));

    expect(adocTargets).toEqual([
      "adapters/adoc/table-metadata.ts",
      "adapters/adoc/table-style.ts",
    ]);
  });
});
