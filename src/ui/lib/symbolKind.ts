// LSP SymbolKind (1–26) → a short lowercase label for the symbol picker's
// suggestion string. The numeric codes are the LSP spec's own; an unknown or
// out-of-range code degrades to "symbol" (the picker still lists the name).

const SYMBOL_KIND_LABELS: Record<number, string> = {
  1: "file",
  2: "module",
  3: "namespace",
  4: "package",
  5: "class",
  6: "method",
  7: "property",
  8: "field",
  9: "constructor",
  10: "enum",
  11: "interface",
  12: "function",
  13: "variable",
  14: "constant",
  15: "string",
  16: "number",
  17: "boolean",
  18: "array",
  19: "object",
  20: "key",
  21: "null",
  22: "enum member",
  23: "struct",
  24: "event",
  25: "operator",
  26: "type param",
};

/** The short label for an LSP SymbolKind code, or "symbol" when unrecognized. */
export function symbolKindLabel(kind: number): string {
  return SYMBOL_KIND_LABELS[kind] ?? "symbol";
}
