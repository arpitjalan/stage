#!/bin/sh
# stage installer — https://github.com/nikok6/stage
#
#   URL=https://stagetui.com/install.sh
#   (github.com/nikok6/stage/raw/main/install.sh serves the same file, for
#    anyone who would rather trust GitHub's domain than this project's)
#   curl -fsSL $URL | sh
#   curl -fsSL $URL | sh -s -- --version v0.2.0
#   curl -fsSL $URL | sh -s -- --dir ~/bin --no-modify-path
#   curl -fsSL $URL | sh -s -- --uninstall
#
# Everything lives in a function and main() runs on the LAST line: a truncated
# download can only define functions, never run half an install.

STAGE_REPO="${STAGE_REPO:-nikok6/stage}"
STAGE_CMD="stage"
STAGE_DL_BASE="${STAGE_DL_BASE:-https://github.com/${STAGE_REPO}/releases/download}"
STAGE_MANIFEST_URL="${STAGE_MANIFEST_URL:-https://stagetui.com/latest.json}"
STAGE_LATEST_URL="${STAGE_LATEST_URL:-https://github.com/${STAGE_REPO}/releases/latest}"
STAGE_API_LATEST="${STAGE_API_LATEST:-https://api.github.com/repos/${STAGE_REPO}/releases/latest}"
STAGE_CHECKSUMS="checksums.txt"

ESC=$(printf '\033')
CLR="${ESC}[K"

# ---------------------------------------------------------------- ui ---------

setup_style() {
  # stderr is the UI channel: `curl | sh > install.log` still shows progress.
  if [ -t 2 ] && [ "${TERM:-}" != "dumb" ] && [ -z "${NO_COLOR:-}" ]; then
    TTY=1
    BOLD="${ESC}[1m"; DIM="${ESC}[2m"; RESET="${ESC}[0m"
    RED="${ESC}[31m"; GREEN="${ESC}[32m"; YELLOW="${ESC}[33m"
    CYAN="${ESC}[36m"
  else
    TTY=0
    BOLD=""; DIM=""; RESET=""
    RED=""; GREEN=""; YELLOW=""; CYAN=""
  fi

  # The installer reports itself as a patch: + added, " " context, ! warning,
  # - removed, @@ summary. Only the gutter and error glyph need an ASCII
  # fallback; the diff markers are ASCII already.
  if unicode_ok; then
    BAR="▌"; BAD="✗"; ELL="…"
  else
    BAR="|"; BAD="x"; ELL="..."
  fi
  ADD="+"; CTX=" "; FLAG="!"; DEL="-"
}

unicode_ok() {
  case "${LC_ALL:-${LC_CTYPE:-${LANG:-}}}" in
    *UTF-8* | *utf-8* | *UTF8* | *utf8*) return 0 ;;
  esac
  case "${TERM_PROGRAM:-}" in
    Apple_Terminal | iTerm.app | vscode | WezTerm | ghostty) return 0 ;;
  esac
  return 1
}

# Fractional sleep is not POSIX; without it animations would take whole seconds.
have_frac_sleep() {
  [ "${FRAC_SLEEP:-}" = "" ] || return "$FRAC_SLEEP"
  if sleep 0.01 >/dev/null 2>&1; then FRAC_SLEEP=0; else FRAC_SLEEP=1; fi
  return "$FRAC_SLEEP"
}

animated() { [ "$TTY" = 1 ] && have_frac_sleep; }

tilde() {
  # An empty HOME would make the "$HOME"/* pattern below match every absolute
  # path, rewriting /usr/local/bin as ~/usr/local/bin.
  if [ -z "${HOME:-}" ]; then printf '%s' "$1"; return; fi
  case "$1" in
    "$HOME") printf '~' ;;
    "$HOME"/*) printf '~/%s' "${1#"$HOME"/}" ;;
    *) printf '%s' "$1" ;;
  esac
}

# For pasted text and shell profiles: unlike "~", $HOME expands inside the
# double quotes a PATH assignment needs, and survives a moved home directory.
shell_path() {
  if [ -z "${HOME:-}" ]; then printf '%s' "$1"; return; fi
  case "$1" in
    "$HOME"/*) printf '$HOME/%s' "${1#"$HOME"/}" ;;
    *) printf '%s' "$1" ;;
  esac
}

# Every message goes through here, so the whole run reads as one hunk.
diffline() {
  dl_colour="$1"; dl_mark="$2"; dl_text="$3"
  printf '  %s%s%s %s%s%s %s\n' \
    "$dl_colour" "$BAR" "$RESET" "$dl_colour" "$dl_mark" "$RESET" "$dl_text" >&2
}

gutter() { printf '  %s%s%s\n' "$GREEN" "$BAR" "$RESET" >&2; }

step() { diffline "$GREEN" "$ADD" "$*"; }
note() { diffline "$DIM" "$CTX" "${DIM}$*${RESET}"; }
warn() { diffline "$YELLOW" "$FLAG" "${YELLOW}$*${RESET}"; }
gone() { diffline "$RED" "$DEL" "$*"; }

die() {
  printf '\n' >&2
  # Message strings indent their continuation lines; the gutter supplies the
  # indent here, so strip it back off.
  printf '%s\n' "$*" | sed 's/^[[:space:]][[:space:]]*//' | {
    dm="$BAD"
    while IFS= read -r dl; do
      diffline "$RED" "$dm" "${RED}${dl}${RESET}"
      dm=" "
    done
  }
  printf '\n' >&2
  exit 1
}

# --------------------------------------------------------------- splash ------

# The hunk header: installing stage is, literally, two added lines. The reveal
# stages them one at a time, dim then green.
splash() {
  printf '\n' >&2

  if ! animated; then
    step "${BOLD}stage${RESET}"
    step "${DIM}review-grade git, in the terminal${RESET}"
    gutter
    return
  fi

  printf '\n\n' >&2
  frame=0
  while [ "$frame" -le 2 ]; do
    printf '%s[2A' "$ESC" >&2
    printf '%s' "$CLR" >&2
    if [ "$frame" -ge 1 ]; then
      step "${BOLD}stage${RESET}"
    else
      diffline "$DIM" "$ADD" "${DIM}stage${RESET}"
    fi
    printf '%s' "$CLR" >&2
    if [ "$frame" -ge 2 ]; then
      step "${DIM}review-grade git, in the terminal${RESET}"
    else
      diffline "$DIM" "$ADD" "${DIM}review-grade git, in the terminal${RESET}"
    fi
    sleep 0.09
    frame=$((frame + 1))
  done
  gutter
}

# ------------------------------------------------------------- progress ------

spin_frame() {
  if unicode_ok; then
    case $(($1 % 10)) in
      0) printf '⠋' ;; 1) printf '⠙' ;; 2) printf '⠹' ;; 3) printf '⠸' ;;
      4) printf '⠼' ;; 5) printf '⠴' ;; 6) printf '⠦' ;; 7) printf '⠧' ;;
      8) printf '⠇' ;; *) printf '⠏' ;;
    esac
  else
    case $(($1 % 4)) in
      0) printf '-' ;; 1) printf '\\' ;; 2) printf '|' ;; *) printf '/' ;;
    esac
  fi
}

# An unresolved context line; the caller overwrites it with a "+" line, so the
# transition reads as the change being staged.
draw_pending() {
  printf '\r%s  %s%s%s %s%s%s %s%s %s%s' "$CLR" \
    "$DIM" "$BAR" "$RESET" "$DIM" "$CTX" "$RESET" \
    "$CYAN" "$(spin_frame "$1")" "${DIM}$2${RESET}" "$RESET" >&2
}

# Runs "$@" in the background so the spinner animates against real work.
with_progress() {
  prog_label="$1"; shift
  if ! animated; then
    note "${prog_label}${ELL}"
    "$@"
    return $?
  fi
  "$@" &
  prog_pid=$!
  prog_step=0
  while kill -0 "$prog_pid" 2>/dev/null; do
    draw_pending "$prog_step" "$prog_label"
    prog_step=$((prog_step + 1))
    sleep 0.08
  done
  if wait "$prog_pid"; then prog_rc=0; else prog_rc=$?; fi
  printf '\r%s' "$CLR" >&2
  return "$prog_rc"
}

# ------------------------------------------------------------------ net ------

detect_downloader() {
  if command -v curl >/dev/null 2>&1; then
    DL=curl
  elif command -v wget >/dev/null 2>&1; then
    DL=wget
  else
    die "need curl or wget to download stage"
  fi
}

# -f so an HTTP error never lands a 404 body on disk; -S keeps curl's own DNS
# and TLS diagnosis visible when a download genuinely fails.
http_download() {
  case "$DL" in
    curl) curl -fsSL --retry 3 --retry-delay 1 -o "$2" -- "$1" ;;
    wget) wget -q --tries=3 -O "$2" -- "$1" ;;
  esac
}

# Silent variant, for probes whose failure this script reports itself.
http_try_download() {
  case "$DL" in
    curl) curl -fsL --retry 1 -o "$2" -- "$1" 2>/dev/null ;;
    wget) wget -q --tries=1 -O "$2" -- "$1" 2>/dev/null ;;
  esac
}

http_body() {
  case "$DL" in
    curl) curl -fsSL --retry 2 -- "$1" ;;
    wget) wget -qO- --tries=2 -- "$1" ;;
  esac
}

# ------------------------------------------------------------- platform ------

detect_target() {
  os=$(uname -s 2>/dev/null || echo unknown)
  arch=$(uname -m 2>/dev/null || echo unknown)

  case "$os" in
    Darwin) plat=darwin ;;
    Linux)  plat=linux ;;
    MINGW* | MSYS* | CYGWIN* | Windows_NT)
      die "windows is not supported yet — stage runs under WSL" ;;
    *) die "unsupported operating system: $os" ;;
  esac

  case "$arch" in
    x86_64 | amd64)  cpu=x64 ;;
    arm64 | aarch64) cpu=arm64 ;;
    *) die "unsupported architecture: $arch (stage ships x64 and arm64)" ;;
  esac

  # An arm64 Mac under Rosetta reports x86_64; that build runs, but emulated.
  if [ "$plat" = darwin ] && [ "$cpu" = x64 ]; then
    if [ "$(sysctl -n sysctl.proc_translated 2>/dev/null || echo 0)" = "1" ]; then
      cpu=arm64
      note "rosetta detected — installing the native arm64 build"
    fi
  fi

  # The binaries embed fff's native lib built against glibc (FFF_LIBC="gnu" in
  # apps/tui/package.json), so on musl the download could not link.
  if [ "$plat" = linux ] && is_musl; then
    die "musl libc detected — the release binaries are glibc-only.
      Build from source instead: https://github.com/${STAGE_REPO}#building"
  fi

  TARGET="${plat}-${cpu}"
  PLATFORM="$plat"
}

is_musl() {
  # Trust ldd in BOTH directions: Debian's musl package installs
  # /lib/ld-musl-*.so.1 on glibc, so the loader glob alone refuses a supported
  # machine. musl's own ldd exits non-zero to stderr, hence 2>&1 and || true.
  ldd_out=$(ldd --version 2>&1 || true)
  case "$ldd_out" in
    *musl*) return 0 ;;
    *"GNU libc"* | *GLIBC* | *glibc*) return 1 ;;
  esac
  for loader in /lib/ld-musl-*.so.1; do
    if [ -e "$loader" ]; then return 0; fi
  done
  return 1
}

# ------------------------------------------------------------- checksum ------

sha256_of() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | awk '{print $1}'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$1" | awk '{print $1}'
  elif command -v openssl >/dev/null 2>&1; then
    openssl dgst -sha256 "$1" | awk '{print $NF}'
  else
    return 1
  fi
}

have_sha256() {
  command -v sha256sum >/dev/null 2>&1 ||
    command -v shasum >/dev/null 2>&1 ||
    command -v openssl >/dev/null 2>&1
}

# -------------------------------------------------------------- version ------

resolve_version() {
  if [ -n "$REQ_VERSION" ]; then
    VERSION="$REQ_VERSION"
    return
  fi

  # The release manifest first: one document, published BY the release, and the
  # same one the TUI's update check reads — so an install and an update cannot
  # disagree about which version is current. It names the tag and where the
  # binaries are; it deliberately carries no checksums, which still come from
  # the release's own checksums.txt below.
  VERSION=""
  VERSION=$(http_body "$STAGE_MANIFEST_URL" 2>/dev/null |
    tr '{,' '\n\n' |
    sed -n 's/.*"tag"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' |
    head -1 || true)
  # A tag reaches a URL and a filename, so anything that is not tag-shaped is
  # dropped rather than interpolated — the manifest is remote input.
  case "$VERSION" in
    v[0-9]*) : ;;
    *) VERSION="" ;;
  esac

  # Both GitHub paths stay as the fallback: a manifest that is unreachable —
  # the Worker down, DNS blocked, an air-gapped mirror — must cost nothing more
  # than the extra round trip it already cost.
  #
  # /releases/latest 302s to /releases/tag/<tag>; the redirect costs no API
  # quota, unlike api.github.com's 60-per-hour anonymous limit.
  if [ -z "$VERSION" ] && [ "$DL" = curl ]; then
    effective=$(curl -fsSLI -o /dev/null -w '%{url_effective}' \
      -- "$STAGE_LATEST_URL" 2>/dev/null || true)
    case "$effective" in
      */tag/*) VERSION="${effective##*/tag/}" ;;
    esac
  fi

  if [ -z "$VERSION" ]; then
    VERSION=$(http_body "$STAGE_API_LATEST" 2>/dev/null |
      tr '{,' '\n\n' |
      sed -n 's/.*"tag_name"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' |
      head -1 || true)
  fi

  [ -n "$VERSION" ] || die "no published release found for ${STAGE_REPO}.
      Pass an explicit tag with --version <tag>, or build from source."
}

# The tag is v0.2.0; the binary reports 0.2.0.
version_number() { printf '%s' "${1#v}"; }

# --------------------------------------------------------------- target ------

# $1 = "create" (default) or "probe". Uninstall must not create anything: a
# removal that mkdir -p's ~/.local/bin on its way to "not installed" is absurd.
resolve_install_dir() {
  if [ -n "$REQ_DIR" ]; then
    INSTALL_DIR="$REQ_DIR"
  elif [ -n "${XDG_BIN_HOME:-}" ]; then
    INSTALL_DIR="$XDG_BIN_HOME"
  else
    INSTALL_DIR="$HOME/.local/bin"
  fi

  # A literal ~ that arrived quoted (argv, config files) never got expanded.
  case "$INSTALL_DIR" in
    "~") INSTALL_DIR="$HOME" ;;
    "~/"*) INSTALL_DIR="$HOME/${INSTALL_DIR#~/}" ;;
  esac

  if [ "${1:-create}" = create ]; then
    if ! mkdir -p "$INSTALL_DIR" 2>/dev/null; then
      die "cannot create $(tilde "$INSTALL_DIR") — pass --dir <path> to choose another"
    fi
    if [ ! -w "$INSTALL_DIR" ]; then
      die "$(tilde "$INSTALL_DIR") is not writable — pass --dir <path> to choose another"
    fi
  fi

  BIN_PATH="${INSTALL_DIR}/${STAGE_CMD}"
}

dir_on_path() {
  case ":${PATH}:" in
    *":$1:"*) return 0 ;;
  esac
  return 1
}

# ------------------------------------------------------------- download ------

fetch_release() {
  asset="stage-${TARGET}"
  base="${STAGE_DL_BASE}/${VERSION}"

  # Download into the destination directory so the rename is atomic: a
  # cross-filesystem mv copies byte-by-byte and can leave a partial binary at
  # the path the user is about to run.
  # mktemp for O_EXCL: $$ is predictable and neither `curl -o` nor `wget -O`
  # refuses to write through a planted symlink, so in a shared $INSTALL_DIR the
  # download and the later chmod would follow it.
  temp_prefix="${INSTALL_DIR}/.${STAGE_CMD}."
  if command -v mktemp >/dev/null 2>&1; then
    TMP_BIN=$(mktemp "${temp_prefix}XXXXXX") || die "cannot create a temp file in $(tilde "$INSTALL_DIR")"
    TMP_SUM=$(mktemp "${temp_prefix}XXXXXX") || die "cannot create a temp file in $(tilde "$INSTALL_DIR")"
  else
    TMP_BIN="${temp_prefix}download.$$"
    TMP_SUM="${temp_prefix}sums.$$"
    for t in "$TMP_BIN" "$TMP_SUM"; do
      if [ -e "$t" ] || [ -L "$t" ]; then
        die "refusing to overwrite an existing $(tilde "$t")"
      fi
    done
  fi

  if ! with_progress "downloading ${asset} ${VERSION}" \
    http_download "${base}/${asset}" "$TMP_BIN"; then
    die "download failed: ${base}/${asset}
      Check that ${VERSION} exists and publishes a ${asset} asset."
  fi
  step "downloaded ${BOLD}${asset}${RESET} ${DIM}${VERSION}${RESET}"

  if [ "$SKIP_VERIFY" = 1 ]; then
    warn "skipping checksum verification (STAGE_SKIP_VERIFY=1)"
    return
  fi

  if ! http_try_download "${base}/${STAGE_CHECKSUMS}" "$TMP_SUM"; then
    die "no ${STAGE_CHECKSUMS} published for ${VERSION}, refusing to install
      an unverified binary. Override with STAGE_SKIP_VERIFY=1 if you accept
      that risk."
  fi

  expected=$(grep -E "[ *]${asset}\$" "$TMP_SUM" | awk '{print $1}' | head -1)
  [ -n "$expected" ] || die "${STAGE_CHECKSUMS} has no entry for ${asset}"

  actual=$(sha256_of "$TMP_BIN") || die "no sha256 tool available to verify"
  if [ "$expected" != "$actual" ]; then
    die "checksum mismatch for ${asset}
      expected ${expected}
      actual   ${actual}"
  fi
  # The full digest is what was compared; echoing 16 hex chars is enough to
  # confirm it happened without wrapping an 80-column line.
  step "verified sha256 ${DIM}$(printf '%.16s' "$actual")${ELL}${RESET}"
}

install_binary() {
  chmod 0755 "$TMP_BIN"
  # curl does not set com.apple.quarantine, but a proxy or security agent can,
  # and Gatekeeper would then refuse to exec.
  if [ "$PLATFORM" = darwin ] && command -v xattr >/dev/null 2>&1; then
    xattr -d com.apple.quarantine "$TMP_BIN" >/dev/null 2>&1 || true
  fi

  # Keep whatever was there until the smoke test passes, so a binary that
  # cannot exec does not replace a working stage with nothing runnable.
  BACKUP=""
  if [ -e "$BIN_PATH" ]; then
    if mv -f "$BIN_PATH" "${BIN_PATH}.replaced" 2>/dev/null; then
      BACKUP="${BIN_PATH}.replaced"
    fi
  fi

  mv -f "$TMP_BIN" "$BIN_PATH"
  TMP_BIN=""
  step "installed to ${BOLD}$(tilde "$BIN_PATH")${RESET}"
}

# macOS refuses to exec an arm64 binary with no signature at all, so if the
# shipped ad-hoc signature was lost in transit, re-sign rather than give up.
# </dev/null so the binary cannot consume the unread remainder of this script,
# which is still this shell's stdin under `curl | sh`.
smoke_test() {
  if out=$("$BIN_PATH" --version 2>&1 </dev/null); then
    INSTALLED_VERSION="$out"
    cleanup_files
    return 0
  fi
  if [ "$PLATFORM" = darwin ] && command -v codesign >/dev/null 2>&1; then
    codesign --force --sign - "$BIN_PATH" >/dev/null 2>&1 || true
    if out=$("$BIN_PATH" --version 2>&1 </dev/null); then
      INSTALLED_VERSION="$out"
      note "re-signed the binary locally (ad-hoc) so macOS would run it"
      cleanup_files
      return 0
    fi
  fi
  # Drop the unrunnable binary first; cleanup_files then moves the backup back.
  rm -f "$BIN_PATH"
  cleanup_files
  die "installed binary would not run:
      $out"
}

# ------------------------------------------------------------------ path -----

profile_for_shell() {
  case "$(basename "${SHELL:-sh}")" in
    zsh)  printf '%s' "${ZDOTDIR:-$HOME}/.zshrc" ;;
    bash)
      # macOS Terminal starts login shells, which read .bash_profile only — so
      # on darwin that is the default even when neither file exists yet, and
      # .bashrc is used only when it is the one already there.
      if [ "$PLATFORM" = darwin ] &&
        { [ -f "$HOME/.bash_profile" ] || [ ! -f "$HOME/.bashrc" ]; }; then
        printf '%s' "$HOME/.bash_profile"
      else
        printf '%s' "$HOME/.bashrc"
      fi
      ;;
    fish) printf '%s' "${XDG_CONFIG_HOME:-$HOME/.config}/fish/conf.d/stage.fish" ;;
    *)    printf '%s' "$HOME/.profile" ;;
  esac
}

ensure_path() {
  if dir_on_path "$INSTALL_DIR"; then
    return
  fi

  if [ "$MODIFY_PATH" != 1 ]; then
    manual_path_advice
    return
  fi

  profile=$(profile_for_shell)
  mkdir -p "$(dirname "$profile")" 2>/dev/null || true

  # Match the written form so re-running appends nothing, but strip comments
  # first: a commented-out PATH line counted as "already references".
  written=$(shell_path "$INSTALL_DIR")
  if [ -f "$profile" ] && grep -v '^[[:space:]]*#' "$profile" 2>/dev/null |
    grep -qF -e "$written" -e "$INSTALL_DIR"; then
    note "$(basename "$profile") already references $(tilde "$INSTALL_DIR")"
    PATH_PENDING=1
    return
  fi

  # A read-only profile is routine (nix home-manager, chezmoi). Unchecked, bash
  # printed its own error and then still claimed success.
  if ! write_path_line "$profile" "$written"; then
    warn "could not write $(tilde "$profile")"
    manual_path_advice
    return
  fi
  step "added $(tilde "$INSTALL_DIR") to PATH in ${BOLD}$(tilde "$profile")${RESET}"
  PATH_PENDING=1
}

write_path_line() {
  case "$1" in
    *stage.fish)
      # Quoted: fish splits an unquoted path on spaces into two wrong entries.
      {
        printf '\n# added by the stage installer\n'
        printf 'fish_add_path "%s"\n' "$INSTALL_DIR"
      } >>"$1" 2>/dev/null
      ;;
    *)
      {
        printf '\n# added by the stage installer\n'
        printf 'export PATH="%s:$PATH"\n' "$2"
      } >>"$1" 2>/dev/null
      ;;
  esac
}

# Shell-correct: `export` is not fish syntax, and profile_for_shell already
# knows which shell this is.
manual_path_advice() {
  case "$(basename "${SHELL:-sh}")" in
    fish) pathline=$(printf 'fish_add_path "%s"' "$INSTALL_DIR") ;;
    # Single-quoted format, so $PATH reaches the user literally.
    *) pathline=$(printf 'export PATH="%s:$PATH"' "$(shell_path "$INSTALL_DIR")") ;;
  esac
  warn "$(tilde "$INSTALL_DIR") is not on your PATH; add it with:"
  diffline "$DIM" "$CTX" ""
  diffline "$DIM" "$CTX" "  ${BOLD}${pathline}${RESET}"
  diffline "$DIM" "$CTX" ""
}

# A stage earlier on PATH would silently keep winning after this install.
check_shadowing() {
  other=$(command -v "$STAGE_CMD" 2>/dev/null || true)
  if [ -n "$other" ] && [ "$other" != "$BIN_PATH" ]; then
    warn "another stage is earlier on your PATH: $(tilde "$other")"
    note "remove it, or it will keep shadowing $(tilde "$BIN_PATH")"
  fi
}

# --------------------------------------------------------------- actions -----

do_install() {
  detect_downloader
  if [ "$SKIP_VERIFY" != 1 ] && ! have_sha256; then
    die "no sha256 tool (sha256sum, shasum or openssl) — cannot verify the download"
  fi
  detect_target
  step "detected ${BOLD}${TARGET}${RESET}"

  if ! command -v git >/dev/null 2>&1; then
    warn "git was not found — stage shells out to git for everything"
  fi

  resolve_install_dir
  resolve_version

  if [ -x "$BIN_PATH" ] && [ "$FORCE" != 1 ]; then
    current=$("$BIN_PATH" --version 2>/dev/null </dev/null | awk '{print $NF}' || true)
    if [ -n "$current" ] && [ "$current" = "$(version_number "$VERSION")" ]; then
      step "stage ${VERSION} is already installed at ${BOLD}$(tilde "$BIN_PATH")${RESET}"
      note "reinstall anyway with --force"
      finish_quiet
      exit 0
    fi
  fi

  fetch_release
  install_binary
  smoke_test
  ensure_path
  check_shadowing
  finish
}

do_uninstall() {
  resolve_install_dir probe

  target="$BIN_PATH"
  if [ ! -e "$target" ]; then
    # "stage" is a plausible name for an unrelated tool, so anything found on
    # $PATH must prove it is us before being offered for deletion.
    found=$(command -v "$STAGE_CMD" 2>/dev/null || true)
    if [ -n "$found" ] && "$found" --version 2>/dev/null </dev/null |
      grep -q "^${STAGE_CMD} "; then
      target="$found"
    else
      die "stage is not installed under $(tilde "$INSTALL_DIR")"
    fi
  fi

  if [ "$ASSUME_YES" != 1 ]; then
    # confirm returns 2 when it could not ask at all, 1 when the answer was no.
    # Declining is the user's call and succeeds; being unable to ask is not.
    if confirm "remove $(tilde "$target")?"; then
      :
    else
      confirm_rc=$?
      note "aborted"
      printf '\n' >&2
      if [ "$confirm_rc" = 2 ]; then exit 1; fi
      exit 0
    fi
  fi

  rm -f "$target" || die "could not remove $(tilde "$target")"
  gone "removed ${BOLD}$(tilde "$target")${RESET}"

  config="${XDG_CONFIG_HOME:-$HOME/.config}/stage"
  if [ -d "$config" ]; then
    note "settings kept at $(tilde "$config")"
  fi
  note "remove the PATH line from your shell profile if you added one"
  printf '\n' >&2
}

# `[ -r /dev/tty ]` is not the question: detached, the node stats fine but
# cannot be opened. Probe with a real open, in a subshell because a failed
# `exec` redirection would otherwise kill a POSIX sh outright.
tty_readable() { (exec 3</dev/tty) 2>/dev/null; }

confirm() {
  if ! tty_readable; then
    warn "not interactive — pass --yes to confirm"
    return 2
  fi
  printf '  %s%s%s %s%s%s %s [y/N] ' \
    "$YELLOW" "$BAR" "$RESET" "$YELLOW" "$FLAG" "$RESET" "$1" >&2
  read -r reply </dev/tty || reply=""
  case "$reply" in
    y | Y | yes | YES) return 0 ;;
  esac
  return 1
}

# git paints @@ headers cyan, so the summary reads as the patch's closing line
# rather than another change.
hunk_header() {
  printf '  %s%s%s %s@@ %s @@%s\n' "$GREEN" "$BAR" "$RESET" "$CYAN" "$1" "$RESET" >&2
}

finish() {
  gutter
  hunk_header "stage $VERSION is ready"
  printf '\n' >&2
  if [ "${PATH_PENDING:-0}" = 1 ]; then
    printf '     %srestart your shell (or `source %s`), then:%s\n\n' \
      "$DIM" "$(tilde "$(profile_for_shell)")" "$RESET" >&2
  fi
  printf '     %s%s%s   %sinside any git repository%s\n\n' \
    "$BOLD" "$STAGE_CMD" "$RESET" "$DIM" "$RESET" >&2
}

finish_quiet() {
  gutter
  printf '\n     %s%s%s   %sinside any git repository%s\n\n' \
    "$BOLD" "$STAGE_CMD" "$RESET" "$DIM" "$RESET" >&2
}

usage() {
  cat >&2 <<EOF
stage installer

  --version <tag>    install a specific release tag (default: latest)
  --dir <path>       install directory (default: \$XDG_BIN_HOME or ~/.local/bin)
  --no-modify-path   never touch a shell profile
  --force            reinstall even if the target version is already present
  --skip-verify      install without checking the published sha256 (unsafe)
  --uninstall        remove the installed binary
  --yes, -y          do not prompt
  --help, -h         show this message

Environment:
  STAGE_VERSION, STAGE_INSTALL_DIR, STAGE_NO_MODIFY_PATH, STAGE_SKIP_VERIFY
  STAGE_REPO         install from another repo's releases
  NO_COLOR           disable colour

  STAGE_DL_BASE, STAGE_LATEST_URL, STAGE_API_LATEST retarget the download.
  checksums.txt is fetched from the same base, so pointing these at a host you
  do not trust makes verification meaningless.
EOF
}

# One quoted variable per file: a space-joined list needs an unquoted expansion
# to split, which zsh does not do at all and which an install dir containing a
# space splits in the wrong places. Also owns the rollback — a surviving
# $BIN_PATH means the install took, so an EXIT or ctrl-c restores itself.
cleanup_files() {
  if [ -n "${TMP_BIN:-}" ]; then rm -f "$TMP_BIN"; TMP_BIN=""; fi
  if [ -n "${TMP_SUM:-}" ]; then rm -f "$TMP_SUM"; TMP_SUM=""; fi
  if [ -n "${BACKUP:-}" ] && [ -e "$BACKUP" ]; then
    if [ -e "${BIN_PATH:-}" ]; then
      rm -f "$BACKUP"
    else
      mv -f "$BACKUP" "$BIN_PATH" && warn "restored the previous stage"
    fi
    BACKUP=""
  fi
}

# ------------------------------------------------------------------ main -----

stage_install_main() {
  set -eu

  ACTION=install
  ASSUME_YES=0
  FORCE=0
  PATH_PENDING=0
  PLATFORM=""
  BIN_PATH=""
  TMP_BIN=""
  TMP_SUM=""
  BACKUP=""
  REQ_VERSION="${STAGE_VERSION:-}"
  REQ_DIR="${STAGE_INSTALL_DIR:-}"
  SKIP_VERIFY=0
  MODIFY_PATH=1
  # Under `set -u` an unset HOME (env -i, systemd units, `su` without -) aborted
  # with a raw shell error after the binary was already in place.
  HOME="${HOME:-}"
  if [ "${STAGE_SKIP_VERIFY:-0}" = 1 ]; then SKIP_VERIFY=1; fi
  if [ "${STAGE_NO_MODIFY_PATH:-0}" = 1 ]; then MODIFY_PATH=0; fi

  while [ $# -gt 0 ]; do
    case "$1" in
      # Guard before shifting: a valueless trailing flag would shift twice past
      # the end, which dash treats as fatal.
      --version)
        if [ -z "${2:-}" ]; then
          setup_style
          die "--version needs a release tag, e.g. --version v0.2.0"
        fi
        REQ_VERSION="$2"
        shift
        ;;
      --version=?*) REQ_VERSION="${1#*=}" ;;
      --dir)
        if [ -z "${2:-}" ]; then
          setup_style
          die "--dir needs a path, e.g. --dir ~/bin"
        fi
        REQ_DIR="$2"
        shift
        ;;
      --dir=?*) REQ_DIR="${1#*=}" ;;
      --no-modify-path) MODIFY_PATH=0 ;;
      --skip-verify) SKIP_VERIFY=1 ;;
      --force) FORCE=1 ;;
      --uninstall) ACTION=uninstall ;;
      -y | --yes) ASSUME_YES=1 ;;
      -h | --help) setup_style; usage; exit 0 ;;
      *) setup_style; die "unknown option: $1 (try --help)" ;;
    esac
    shift
  done

  setup_style
  # EXIT covers die(); INT/TERM re-exit so ctrl-c mid-install leaves no
  # half-written temp file and no missing binary.
  trap cleanup_files EXIT
  trap 'cleanup_files; exit 130' INT
  trap 'cleanup_files; exit 143' TERM

  # Without HOME there is no default install dir and no profile to edit.
  if [ -z "$HOME" ]; then
    MODIFY_PATH=0
    if [ -z "$REQ_DIR" ] && [ -z "${XDG_BIN_HOME:-}" ]; then
      die "HOME is not set — pass --dir <path> to choose an install directory"
    fi
  fi

  if [ "$ACTION" = uninstall ]; then
    do_uninstall
    exit 0
  fi

  splash
  do_install
}

stage_install_main "$@"
