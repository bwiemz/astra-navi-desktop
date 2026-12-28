import { parseAst, type Plugin } from "vite";

/**
 * Keeps every file of the main and CLI bundles to ASCII. V8 holds a source file with one byte a
 * character only while all of them are below U+0100; a single dash or arrow makes it two bytes for
 * the whole file, which is 6 MB more for her largest one.
 *
 * `output.charset: "ascii"` writes the escapes itself, everywhere but in a tagged template, whose
 * tag may read the text as written. Every one here is `String.raw`, so this puts such characters
 * in as substitutions first, which that tag joins back to the same string.
 */
export function asciiBundle(): Plugin {
  return {
    name: "ascii-bundle",
    transform(code) {
      const escaped = escapeRawTemplates(code);
      // No line is added or taken away, so the source map made so far still names the right ones.
      return escaped === code ? null : { code: escaped, map: null };
    },
    generateBundle(_options, bundle) {
      for (const [fileName, output] of Object.entries(bundle)) {
        if (output.type !== "chunk") continue;
        const at = output.code.search(NOT_ASCII);
        if (at === -1) continue;
        this.error(
          `"${fileName}" holds a character outside ASCII, which doubles what the whole file takes in memory: ` +
            `${JSON.stringify(output.code.slice(Math.max(0, at - 60), at + 20))}. ` +
            "In a tagged template, put it in as a substitution.",
        );
      }
    },
  };
}

const NOT_ASCII = /[\u0080-\uffff]/;

/** The same program with the non-ASCII text of its `String.raw` templates put in as substitutions. */
export function escapeRawTemplates(code: string): string {
  if (!code.includes("String.raw") || !NOT_ASCII.test(code)) return code;
  const edits: { start: number; end: number; text: string }[] = [];
  visit(parseAst(code), (node) => {
    if (node["type"] !== "TaggedTemplateExpression" || !isStringRaw(node["tag"])) return;
    for (const part of (node["quasi"] as { quasis: { start: number; end: number }[] }).quasis) {
      const source = code.slice(part.start, part.end);
      // A backslash before it goes along: left behind, it would escape the substitution's `$`.
      for (const found of source.matchAll(/\\*[\u0080-\uffff]+/g)) {
        const start = part.start + found.index;
        edits.push({ start, end: start + found[0].length, text: `\${${asciiLiteral(found[0])}}` });
      }
    }
  });
  let out = code;
  for (const { start, end, text } of edits.sort((a, b) => b.start - a.start)) {
    out = out.slice(0, start) + text + out.slice(end);
  }
  return out;
}

function asciiLiteral(text: string): string {
  const escapes = Array.from({ length: text.length }, (_, i) =>
    `\\u${text.charCodeAt(i).toString(16).padStart(4, "0")}`,
  );
  return `"${escapes.join("")}"`;
}

type Node = Record<string, unknown>;

function isNode(value: unknown): value is Node {
  return typeof value === "object" && value !== null;
}

function isStringRaw(tag: unknown): boolean {
  if (!isNode(tag) || tag["type"] !== "MemberExpression" || tag["computed"] === true) return false;
  const { object, property } = tag;
  return (
    isNode(object) && object["name"] === "String" && isNode(property) && property["name"] === "raw"
  );
}

function visit(value: unknown, enter: (node: Node) => void): void {
  if (Array.isArray(value)) {
    for (const item of value) visit(item, enter);
  } else if (isNode(value)) {
    enter(value);
    for (const child of Object.values(value)) visit(child, enter);
  }
}
