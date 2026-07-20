// The app version, read from package.json — bun inlines this JSON import into
// the compiled binary (no --define needed), and it resolves the same in dev.
// The single source for `--version` and the settings about tab.
import pkg from "../package.json";

export const VERSION: string = pkg.version;
