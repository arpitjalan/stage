import {
  formatIdentity,
  type Identity,
  type IdentityScope,
  readEffectiveIdentity,
  readIdentity,
} from "../../core/identity";
import { setIdentity } from "../../core/mutations";
import type { ControllerContext } from "./context";

/**
 * The about-tab identity editor: settings is its ONLY entry point (no global
 * key, no scope menu). Opening reads the scope's CURRENT values first (prefill)
 * and the effective inherited values (placeholders), then opens the two-field
 * form. Submit writes only the non-empty fields (an empty field leaves that key
 * untouched — v1 is an identity editor, not a config unsetter); both submit and
 * cancel RETURN to the settings about tab via `reopenAbout`, whose reopen makes
 * useAbout re-read the fresh values.
 */
export function useIdentityController(
  ctx: ControllerContext,
  /** Reopen the settings modal on the about tab with the cursor on this scope's
   *  row — the shell owns building the settings modal object. */
  reopenAbout: (scope: IdentityScope) => void,
) {
  const submit = async (scope: IdentityScope, name: string, email: string) => {
    const trimmedName = name.trim();
    const trimmedEmail = email.trim();
    const changes: { name?: string; email?: string } = {};
    if (trimmedName !== "") {
      changes.name = trimmedName;
    }
    if (trimmedEmail !== "") {
      changes.email = trimmedEmail;
    }
    if (changes.name === undefined && changes.email === undefined) {
      ctx.showNotice("nothing to change");
      reopenAbout(scope);
      return;
    }
    try {
      await setIdentity(ctx.repo.root, scope, changes);
      // Name the write by the SCOPE we wrote to, not git's unscoped effective
      // value: with a local override present, `git config --get` resolves the
      // local value over a global write, so a global edit would report the
      // repo's identity. Untouched keys with no value at this scope fall back to
      // the inherited (effective) value so the notice stays whole.
      const [scoped, effective] = await Promise.all([
        readIdentity(ctx.repo.root, scope),
        readEffectiveIdentity(ctx.repo.root),
      ]);
      const written: Identity = {
        name: scoped.name ?? effective.name,
        email: scoped.email ?? effective.email,
      };
      ctx.showNotice(`identity set: ${formatIdentity(written)} (${scope})`);
    } catch (error) {
      ctx.reportError(error);
    }
    reopenAbout(scope);
  };

  const openIdentityForm = async (scope: IdentityScope) => {
    // Read BEFORE opening: prefill from the scope value, placeholder from the
    // effective value (honest "inheriting X" for an unset scope, never a
    // redundant prefill that would mint an override on an unchanged submit). A
    // read failure (a malformed git config exits 128) is reported, not left to
    // become an unhandledRejection that main.tsx turns into a hard crash.
    let scoped: Identity;
    let effective: Identity;
    try {
      [scoped, effective] = await Promise.all([
        readIdentity(ctx.repo.root, scope),
        readEffectiveIdentity(ctx.repo.root),
      ]);
    } catch (error) {
      ctx.reportError(error);
      return;
    }
    ctx.openModal({
      kind: "identity",
      scope,
      initialName: scoped.name ?? "",
      initialEmail: scoped.email ?? "",
      placeholderName: scoped.name === null ? (effective.name ?? "name") : "name",
      placeholderEmail: scoped.email === null ? (effective.email ?? "email") : "email",
      onSubmit: (name, email) => void submit(scope, name, email),
      onCancel: () => reopenAbout(scope),
    });
  };

  return {
    /** About-tab enter/click: read the scope values, then open the editor. */
    openIdentityForm: (scope: IdentityScope) => void openIdentityForm(scope),
  };
}
