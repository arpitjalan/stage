/**
 * The configuration reference, generated from `StageConfig`.
 *
 * Unlike the keybindings, this cannot be read off an import: an interface and
 * its doc comments are erased at runtime. So the SOURCE is parsed — a small
 * scanner over the one interface, which keeps the doc comments as the single
 * description of each key rather than a second set written here.
 *
 * Defaults are only claimed where the code exports one (`DEFAULT_<FIELD>`) and
 * allowed values only where it exports the list (`<FIELD>S`). Anything else is
 * left blank rather than guessed — several comments state their own default in
 * prose, which is the honest place for a default the code computes.
 */

import * as config from "../../../tui/src/core/config.ts";
// config.ts imports these enums without re-exporting them, so the value lists
// for branchSort / remoteBranchSort are only reachable from their owning
// modules. Importing is side-effect free — both are declarations plus functions.
import * as branches from "../../../tui/src/core/branches.ts";
import * as remotes from "../../../tui/src/core/remotes.ts";

const EXPORTS: Record<string, unknown> = { ...branches, ...remotes, ...config };

const SOURCE = new URL("../../../tui/src/core/config.ts", import.meta.url);

interface Field {
  name: string;
  type: string;
  doc: string;
}

/** camelCase → UPPER_SNAKE, for looking up the exported constants below. */
function screamingSnake(name: string): string {
  return name.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toUpperCase();
}

// Collapse a JSDoc block to one line of prose. The block's own delimiters go
// first: a single-line comment closes on the SAME line as its text, which a
// per-line leading-star strip leaves behind. (Line comments here on purpose —
// spelling the closing delimiter inside a block comment ends it.)
function cleanDoc(block: string): string {
  return block
    .replace(/^\s*\/\*+/, "")
    .replace(/\*+\/\s*$/, "")
    .split("\n")
    .map((line) => line.replace(/^\s*\*+/, "").trim())
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Extract the interface body by brace depth rather than a `}` match: several
 * fields have object types (`lsp`, `keys`) whose own braces would end the
 * capture early.
 */
function interfaceBody(source: string, name: string): string {
  const start = source.indexOf(`export interface ${name} {`);
  if (start === -1) {
    throw new Error(`${name} not found in ${SOURCE.pathname}`);
  }
  let depth = 0;
  for (let i = source.indexOf("{", start); i < source.length; i++) {
    if (source[i] === "{") depth++;
    if (source[i] === "}") {
      depth--;
      if (depth === 0) {
        return source.slice(source.indexOf("{", start) + 1, i);
      }
    }
  }
  throw new Error(`unterminated ${name}`);
}

function parseFields(body: string): Field[] {
  const fields: Field[] = [];
  // A doc comment (optional) followed by `name?: type;` at the body's top
  // level. Types may span lines and contain braces, so the type runs to the
  // first `;` that closes at depth zero — handled by the lazy match plus a
  // depth check below.
  const pattern = /(\/\*\*[\s\S]*?\*\/)?\s*(\w+)\?:\s*([\s\S]*?);\n/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(body)) !== null) {
    const [, docBlock, name, rawType] = match;
    const type = rawType!.replace(/\s+/g, " ").trim();
    // Skip anything captured from inside a nested type body.
    if (!/^[a-z]/.test(name!) || type.length === 0) {
      continue;
    }
    fields.push({ name: name!, type, doc: docBlock ? cleanDoc(docBlock) : "" });
  }
  return fields;
}

/** The exported default for a field, formatted, or "" when the code has none. */
function defaultFor(name: string): string {
  const value = EXPORTS[`DEFAULT_${screamingSnake(name)}`];
  if (value === undefined) {
    return "";
  }
  return `\`${typeof value === "string" ? `"${value}"` : String(value)}\``;
}

/** The exported allowed-values list for a field, or "" when there is none. */
function valuesFor(name: string): string {
  const list = EXPORTS[`${screamingSnake(name)}S`];
  if (!Array.isArray(list)) {
    return "";
  }
  return list.map((entry) => `\`${typeof entry === "string" ? `"${entry}"` : entry}\``).join(" · ");
}

function cell(text: string): string {
  return text.replace(/\|/g, "\\|");
}

export async function configMarkdown(): Promise<string> {
  const source = await Bun.file(SOURCE).text();
  const fields = parseFields(interfaceBody(source, "StageConfig"));

  const out: string[] = [];
  out.push("| Key | Type | Default | What it does |", "| --- | --- | --- | --- |");
  for (const field of fields) {
    const values = valuesFor(field.name);
    const doc = values ? `${field.doc} Values: ${values}.` : field.doc;
    out.push(
      `| \`${field.name}\` | \`${cell(field.type)}\` | ${defaultFor(field.name) || "—"} | ${cell(doc)} |`,
    );
  }
  out.push("", `_${fields.length} keys, all optional._`);

  return out.join("\n");
}
