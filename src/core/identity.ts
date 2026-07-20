import { runGit } from "./gitRunner";

/** Which config scope an identity read/write targets. "repo" is the local
 *  .git/config (git's default write scope), "global" is ~/.gitconfig. */
export type IdentityScope = "repo" | "global";

export interface Identity {
  name: string | null;
  email: string | null;
}

/** The scope flag: repo writes/reads the LOCAL config (git's default, so a bare
 *  `git config` — but reads need --local to stay scope-specific), global uses
 *  --global. */
function scopeFlag(scope: IdentityScope): "--local" | "--global" {
  return scope === "global" ? "--global" : "--local";
}

/** Read one key at one scope; exit 1 (unset at that scope) → null. Same
 *  acceptExitCodes [0, 1] pattern as tagSigningEnabled / guessEditorCommand. */
async function readScopedKey(
  root: string,
  scope: IdentityScope,
  key: string,
): Promise<string | null> {
  const result = await runGit(["config", scopeFlag(scope), "--get", key], {
    cwd: root,
    acceptExitCodes: [0, 1], // 1 = unset at this scope
  });
  return result.exitCode === 0 ? result.stdout.trim() || null : null;
}

/** Read one key UNSCOPED (`git config --get`) — the effective value git would
 *  actually use, inherited from whichever scope defines it. */
async function readEffectiveKey(root: string, key: string): Promise<string | null> {
  const result = await runGit(["config", "--get", key], {
    cwd: root,
    acceptExitCodes: [0, 1], // 1 = unset everywhere
  });
  return result.exitCode === 0 ? result.stdout.trim() || null : null;
}

/** The scope-specific identity: what THIS scope's config file records, ignoring
 *  inheritance. Powers the about-tab rows and the form's prefill. */
export async function readIdentity(root: string, scope: IdentityScope): Promise<Identity> {
  const [name, email] = await Promise.all([
    readScopedKey(root, scope, "user.name"),
    readScopedKey(root, scope, "user.email"),
  ]);
  return { name, email };
}

/** The effective (inherited) identity — the form's placeholder source and the
 *  success notice's merged values. */
export async function readEffectiveIdentity(root: string): Promise<Identity> {
  const [name, email] = await Promise.all([
    readEffectiveKey(root, "user.name"),
    readEffectiveKey(root, "user.email"),
  ]);
  return { name, email };
}

/** The display string for an identity: `Name <email>`, or "not set" when
 *  NEITHER key exists (a half-set identity keeps the `<>` structure honest). */
export function formatIdentity(identity: Identity): string {
  if (identity.name === null && identity.email === null) {
    return "not set";
  }
  return `${identity.name ?? ""} <${identity.email ?? ""}>`.trim();
}
