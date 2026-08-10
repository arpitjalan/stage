# Changelog

Written by hand, not generated: a release note says what changed for someone
using stage, which a commit subject only sometimes does.

The `##` headings are a contract — `release.yml` slices this file by them to
write the GitHub release body and the notes the app shows after an upgrade. A
tag whose section is missing fails the release rather than publishing empty
notes. Rename `Unreleased` to the version before tagging.

## Unreleased

### Added

- `u` on a branch opens an upstream menu that sets or unsets its tracking
  branch.
- `P` names where it is pushing, and offers a force only where one can work.
  Force pushing can be turned off in settings; both offers honour it.
- A branch row shows whether its pull request's checks passed.
- `/` narrows the keyboard reference, matching keys as well as labels.

### Changed

- The review comment list reads like the diff it indexes: every anchored line
  quoted in the diff's own colours, the comment under the code rather than
  above it, and wrapped instead of clipped.
- A comment marks the lines it is about, so its range is visible on the code
  instead of only stated in the card's header.
- Comment cards span the pane instead of docking to one side of a split.
- The staged and unstaged sections of a diff say which they are, in colour.
- A created or deleted file fills the pane instead of half of it.
- `stage update` and the installer both resolve the version from one published
  manifest, so an install and an update check cannot disagree about which
  release is current.
- The installer is served from `stagetui.com/install.sh`. The github.com URL
  serves the same file for anyone who would rather trust GitHub's domain.

### Fixed

- `d` on a file discards its staged changes too, instead of reporting success
  and doing nothing.
- A multi-line comment keeps its whole range lit while you write it.
- Opening a repository with no commits no longer assumes what a git failure
  meant.

## v0.1.0

First release.
