// All eight %G? states, only two of which a fixture can produce (G and U —
// expired/revoked/bad keys need key material this suite has no way to forge),
// so the mapping is pinned here instead.

import { describe, expect, test } from "bun:test";
import type { SignatureStatus } from "../../core/types";
import { resolveStageTheme } from "../theme";
import { commitHeaderRowCount, commitSignatureLine } from "./commitSignature";

const theme = resolveStageTheme("github-dark-default");

describe("commitSignatureLine", () => {
  test("G names the signer in the added color", () => {
    const line = commitSignatureLine("G", "probe@stage", theme)!;
    expect(line.text).toBe("Signed: good — probe@stage");
    expect(line.fg).toBe(theme.added);
  });

  test("G with no signer drops the dash rather than dangling it", () => {
    expect(commitSignatureLine("G", "", theme)!.text).toBe("Signed: good");
  });

  test("B is the only removed-colored state", () => {
    const line = commitSignatureLine("B", "", theme)!;
    expect(line.text).toBe("Signed: BAD signature");
    expect(line.fg).toBe(theme.removed);
  });

  test("the four qualified-good states and E read as caveats, never as names", () => {
    const cases: [SignatureStatus, string][] = [
      ["U", "Signed: good, untrusted key"],
      ["X", "Signed: good, signature expired"],
      ["Y", "Signed: good, key expired"],
      ["R", "Signed: good, key revoked"],
      ["E", "Signed: cannot verify"],
    ];
    for (const [status, text] of cases) {
      // A signer is supplied deliberately: these labels must not append it.
      const line = commitSignatureLine(status, "probe@stage", theme)!;
      expect(line.text).toBe(text);
      expect(line.fg).toBe(theme.modified);
    }
  });

  test("N renders nothing at all", () => {
    expect(commitSignatureLine("N", "", theme)).toBeNull();
  });

  test("every label pads to the neighbouring Author:/Date: labels' 8 columns", () => {
    for (const status of ["G", "B", "U", "X", "Y", "R", "E"] as SignatureStatus[]) {
      expect(commitSignatureLine(status, "probe@stage", theme)!.text.slice(0, 8)).toBe("Signed: ");
    }
  });

  test("an unrecognized status from a future git reads as cannot-verify, not as unsigned", () => {
    // The core parser maps unknown characters to E; a line still renders.
    const line = commitSignatureLine("Q" as SignatureStatus, "", theme)!;
    expect(line.text).toBe("Signed: cannot verify");
  });
});

describe("commitHeaderRowCount", () => {
  test("the signature row is counted exactly when one renders", () => {
    expect(commitHeaderRowCount("N")).toBe(3);
    expect(commitHeaderRowCount(undefined)).toBe(3);
    for (const status of ["G", "B", "U", "X", "Y", "R", "E"] as SignatureStatus[]) {
      expect(commitHeaderRowCount(status)).toBe(4);
      expect(commitSignatureLine(status, "", theme)).not.toBeNull();
    }
  });
});
