import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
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

function isTypeOnlyImportClause(clause: ts.ImportClause | undefined): boolean {
  if (!clause) {
    return false;
  }
  if (clause.isTypeOnly) {
    return true;
  }
  if (clause.name) {
    return false;
  }
  const bindings = clause.namedBindings;
  if (bindings && ts.isNamedImports(bindings) && bindings.elements.length > 0) {
    return bindings.elements.every((el) => el.isTypeOnly);
  }
  return false;
}

function isTypeOnlyExportDeclaration(node: ts.ExportDeclaration): boolean {
  if (node.isTypeOnly) {
    return true;
  }
  const clause = node.exportClause;
  if (clause && ts.isNamedExports(clause) && clause.elements.length > 0) {
    return clause.elements.every((el) => el.isTypeOnly);
  }
  return false;
}

function extractImportSpecifiers(
  source: string,
  fileName = "module.ts",
): ExtractedImport[] {
  const sourceFile = ts.createSourceFile(
    fileName,
    source,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS,
  );
  const results: ExtractedImport[] = [];

  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      results.push({
        specifier: node.moduleSpecifier.text,
        isTypeOnly: isTypeOnlyImportClause(node.importClause),
      });
    } else if (
      ts.isExportDeclaration(node) &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      results.push({
        specifier: node.moduleSpecifier.text,
        isTypeOnly: isTypeOnlyExportDeclaration(node),
      });
    } else if (
      ts.isImportEqualsDeclaration(node) &&
      ts.isExternalModuleReference(node.moduleReference) &&
      ts.isStringLiteral(node.moduleReference.expression)
    ) {
      results.push({
        specifier: node.moduleReference.expression.text,
        isTypeOnly: node.isTypeOnly,
      });
    } else if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword
    ) {
      const firstArg = node.arguments[0];
      if (firstArg && ts.isStringLiteralLike(firstArg)) {
        results.push({
          specifier: firstArg.text,
          isTypeOnly: false,
        });
      }
    } else if (
      ts.isImportTypeNode(node) &&
      ts.isLiteralTypeNode(node.argument) &&
      ts.isStringLiteral(node.argument.literal)
    ) {
      results.push({
        specifier: node.argument.literal.text,
        isTypeOnly: true,
      });
    }
    ts.forEachChild(node, visit);
  };

  visit(sourceFile);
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
    for (const imp of extractImportSpecifiers(source, fileAbs)) {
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
      for (const imp of extractImportSpecifiers(source, fileAbs)) {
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

  it("detects static, re-export, inline type-only, and dynamic imports accurately via AST without cross-statement or string/comment false positives", () => {
    const syntheticSource = [
      'import { readTableMetadata } from "../adapters/adoc/table-metadata.js";',
      'import type { JsonMlElement } from "../adapters/types.js";',
      'import { type TableCell, type TableRow } from "../transport/http-client.js";',
      'import { type SessionInfo, loadSession } from "../auth/session-store.js";',
      'export type { Foo } from "../transport/ws-client.js";',
      'export { type Bar } from "../auth/types.js";',
      'export { helper } from "../adapters/adoc/jsonml.js";',
      'import { ok } from "./ok.js"; const decoy = "something from \'../adapters/adoc/decoy.js\'";',
      '// import { commented } from "../adapters/adoc/commented.js";',
      'const mod = await import("../adapters/adoc/table-style.js");',
    ].join("\n");

    const extracted = extractImportSpecifiers(syntheticSource);
    expect(extracted).toEqual([
      { specifier: "../adapters/adoc/table-metadata.js", isTypeOnly: false },
      { specifier: "../adapters/types.js", isTypeOnly: true },
      { specifier: "../transport/http-client.js", isTypeOnly: true },
      { specifier: "../auth/session-store.js", isTypeOnly: false },
      { specifier: "../transport/ws-client.js", isTypeOnly: true },
      { specifier: "../auth/types.js", isTypeOnly: true },
      { specifier: "../adapters/adoc/jsonml.js", isTypeOnly: false },
      { specifier: "./ok.js", isTypeOnly: false },
      { specifier: "../adapters/adoc/table-style.js", isTypeOnly: false },
    ]);

    const fakeFileAbs = path.join(SRC_ROOT, "doc", "update-pipeline.ts");
    const adocTargets = extracted
      .map((imp) => resolveImportToSrcRel(fakeFileAbs, imp.specifier))
      .filter((rel): rel is string => Boolean(rel?.startsWith("adapters/adoc/")));

    expect(adocTargets).toEqual([
      "adapters/adoc/table-metadata.ts",
      "adapters/adoc/jsonml.ts",
      "adapters/adoc/table-style.ts",
    ]);
  });
});
