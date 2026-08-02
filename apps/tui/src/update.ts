import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** Where `stage update` fetches the installer. install.sh owns the download,
 *  checksum, atomic swap and rollback — keeping that in one place means a fix
 *  reaches every user immediately, including ones on a broken version. */
const DEFAULT_INSTALL_URL = "https://raw.githubusercontent.com/nikok6/stage/main/install.sh";

export type InstallOwner = "homebrew" | "npm" | "nix";

/** Homebrew's keg layout: <prefix>/Cellar/<formula>/<version>/bin/<formula>.
 *  Structural, not a substring match, so a directory that merely contains
 *  "Cellar" cannot pass. */
function isHomebrewKeg(exePath: string): boolean {
  const parts = exePath.split(path.sep);
  const last = parts.length - 1;
  return (
    parts.length >= 5 &&
    parts[last - 1] === "bin" &&
    parts[last - 3] === parts[last] &&
    parts[last - 4] === "Cellar"
  );
}

/** The package manager that owns this binary, or null when stage may replace
 *  it. Writing into a keg or a node_modules bin SUCCEEDS and then desyncs that
 *  manager's manifest, so a permission check cannot catch these. */
export function installOwner(exePath: string): InstallOwner | null {
  if (exePath.startsWith(`${path.sep}nix${path.sep}store${path.sep}`)) return "nix";
  if (exePath.split(path.sep).includes("node_modules")) return "npm";
  if (isHomebrewKeg(exePath)) return "homebrew";
  return null;
}

export function ownerGuidance(owner: InstallOwner): string {
  switch (owner) {
    case "homebrew":
      return "brew update && brew upgrade stage";
    case "npm":
      return "npm install -g stage@latest";
    case "nix":
      return "nix profile upgrade, or update the flake input that provides stage";
  }
}

function installUrl(): string {
  return process.env["STAGE_INSTALL_URL"] || DEFAULT_INSTALL_URL;
}

/** Runs the installer against the RUNNING binary's directory, so an update
 *  never lands a second copy somewhere else on PATH. Returns an exit code. */
export async function runUpdate(exePath: string = process.execPath): Promise<number> {
  const owner = installOwner(exePath);
  if (owner) {
    process.stderr.write(`stage: ${owner} manages this install — update it with:\n`);
    process.stderr.write(`  ${ownerGuidance(owner)}\n`);
    return 1;
  }

  const url = installUrl();
  let script: string;
  try {
    const response = await fetch(url);
    if (!response.ok) throw new Error(`http ${response.status}`);
    script = await response.text();
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    process.stderr.write(`stage: could not fetch the installer from ${url} (${reason})\n`);
    process.stderr.write(`  install by hand: curl -fsSL ${url} | sh\n`);
    return 1;
  }

  // mkdtemp is 0700 and unique, so the script cannot be swapped between the
  // write and the run.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "stage-update-"));
  const file = path.join(dir, "install.sh");
  try {
    fs.writeFileSync(file, script, { mode: 0o700 });
    // No --force: install.sh's own version check reports "already installed"
    // instead of re-downloading. --no-modify-path because an update is not the
    // moment to edit a shell profile.
    const child = Bun.spawn(["sh", file, "--dir", path.dirname(exePath), "--no-modify-path"], {
      stdio: ["inherit", "inherit", "inherit"],
    });
    return await child.exited;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
