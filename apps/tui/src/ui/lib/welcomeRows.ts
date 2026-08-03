import { bindingDisplayById } from "../keys";

/**
 * The first-run welcome's rows.
 *
 * The KEYS are read from the live binding table rather than written here, so a
 * config override moves them along with the footer and the help modal — the
 * same rule the panel jump badges follow. Hand-writing "E" would tell a user
 * who remapped `global.explorer` to press a key that does nothing.
 *
 * Built per call, not a constant: setKeyOverrides runs before the first render
 * and a settings-tab rebind runs long after, so a frozen array would be wrong
 * in both directions.
 */
export function welcomeRows(): Array<{ keys: string; text: string }> {
  return (
    [
      // Each text stays inside the 60-wide frame's text column (~43 cells after
      // the key gutter) — fitText clips silently, so length is the contract.
      { binding: "global.jump", text: "status · files · branches · commits · stash" },
      { binding: "global.explorer", text: "explorer — the whole tree, not just diffs" },
      { binding: "global.grep", text: "grep the repository" },
      { binding: "global.settings", text: "settings — themes, layout, keybindings" },
      { binding: "global.help", text: "every key, for wherever you are" },
    ]
      .map((row) => ({ keys: bindingDisplayById(row.binding), text: row.text }))
      // A binding a config disabled ("<disabled>") displays as "": advertising a
      // key the user turned off is worse than saying nothing, so the row goes.
      .filter((row) => row.keys !== "")
  );
}
