---
title: Staging by line
description: Stage exactly the lines you accept.
---

`stage` lets you stage individual hunks — or individual lines within a hunk —
so a commit contains exactly what you intend.

```ts title="src/patch.ts"
// stage = keep-old, unstage/discard = keep-new
export function selectLines(hunk: Hunk, lines: number[]): Patch {
  return buildPatch(hunk, lines);
}
```

Select lines with `v`, then `space` to stage the selection.
