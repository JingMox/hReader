// This layer: wording guard — user-visible copy sources must never reintroduce the retired
// "foreign/imported" framing for plain HTML pages. String literals are collected through the
// TypeScript compiler AST (not a regex over source text), so comments and identifiers cannot
// regress it.

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";
import * as ts from "typescript";

const COPY_SOURCES = ["../../app/src/widgets/copy.ts", "../../cli/src/output.ts"] as const;

const literalsOf = (relativePath: string): readonly string[] => {
  const file = fileURLToPath(new URL(relativePath, import.meta.url));
  const tree = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true);
  const literals: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
      literals.push(node.text);
    } else if (ts.isTemplateExpression(node)) {
      literals.push(node.head.text, ...node.templateSpans.map((span) => span.literal.text));
    }
    node.forEachChild(visit);
  };
  visit(tree);
  return literals;
};

describe("copy wording guard", () => {
  it.each(COPY_SOURCES)(
    "should keep every string literal of %s free of the retired wording",
    (relativePath) => {
      for (const literal of literalsOf(relativePath)) {
        expect(literal).not.toContain("外来");
      }
    },
  );
});
