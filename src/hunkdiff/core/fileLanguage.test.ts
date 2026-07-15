// Vendored from hunk (https://github.com/modem-dev/hunk, MIT) at 059dd13; local changes marked STAGE:.
import { describe, expect, test } from "bun:test";
import { getFiletypeFromFileName } from "./fileLanguage";

describe("custom file language registration", () => {
  test("maps TypeScript module/commonjs extensions to typescript", () => {
    expect(getFiletypeFromFileName("foo.mts")).toBe("typescript");
    expect(getFiletypeFromFileName("foo.cts")).toBe("typescript");
    expect(getFiletypeFromFileName("src/nested/foo.mts")).toBe("typescript");
  });

  test("preserves Pierre's built-in extension detection", () => {
    expect(getFiletypeFromFileName("foo.ts")).toBe("typescript");
    expect(getFiletypeFromFileName("foo.tsx")).toBe("tsx");
    expect(getFiletypeFromFileName("foo.mjs")).toBe("javascript");
    expect(getFiletypeFromFileName("foo.cjs")).toBe("javascript");
  });
});
