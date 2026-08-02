import { describe, expect, test } from "bun:test";
import { installOwner, ownerGuidance } from "./update";

describe("installOwner", () => {
  test("homebrew keg on apple silicon", () => {
    expect(installOwner("/opt/homebrew/Cellar/stage/0.2.0/bin/stage")).toBe("homebrew");
  });

  test("homebrew keg on intel macos", () => {
    expect(installOwner("/usr/local/Cellar/stage/0.2.0/bin/stage")).toBe("homebrew");
  });

  test("linuxbrew keg", () => {
    expect(installOwner("/home/linuxbrew/.linuxbrew/Cellar/stage/0.2.0/bin/stage")).toBe(
      "homebrew",
    );
  });

  test("a directory merely named Cellar is not a keg", () => {
    expect(installOwner("/home/me/Cellar/wine-notes/bin/stage")).toBeNull();
  });

  test("the formula directory must match the binary name", () => {
    expect(installOwner("/opt/homebrew/Cellar/lazygit/0.58.1/bin/stage")).toBeNull();
  });

  test("npm global install", () => {
    expect(installOwner("/usr/local/lib/node_modules/stage/bin/stage")).toBe("npm");
  });

  test("npm project-local install", () => {
    expect(installOwner("/home/me/app/node_modules/.bin/stage")).toBe("npm");
  });

  // stage is not packaged for nix, so a /nix/store path is nobody's install:
  // it is replaceable like any other, and the store's own read-only mode is
  // what stops a write there.
  test("a nix store path is not an owner", () => {
    expect(installOwner("/nix/store/9k3xa-stage-0.2.0/bin/stage")).toBeNull();
  });

  test("install.sh default location is replaceable", () => {
    expect(installOwner("/home/me/.local/bin/stage")).toBeNull();
  });

  test("a source build is replaceable", () => {
    expect(installOwner("/home/me/code/stage/apps/tui/dist/stage")).toBeNull();
  });

  test("a bare system path is replaceable", () => {
    expect(installOwner("/usr/local/bin/stage")).toBeNull();
  });
});

describe("ownerGuidance", () => {
  test("names the manager's own upgrade command", () => {
    expect(ownerGuidance("homebrew")).toContain("brew upgrade stage");
    expect(ownerGuidance("npm")).toContain("npm install -g stage");
  });
});
