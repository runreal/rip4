# rip4

A fast terminal UI and TypeScript libraries for Perforce P4.

<p>
  <a href="https://github.com/runreal/rip4/releases"><img alt="Latest release" src="https://img.shields.io/github/v/release/runreal/rip4.svg?style=for-the-badge&amp;include_prereleases&amp;labelColor=000000&amp;color=E51A2F&amp;label=release" height="28"></a>
  <a href="LICENSE"><img alt="License: MIT" src="https://img.shields.io/badge/license-MIT-E51A2F.svg?style=for-the-badge&amp;labelColor=000000" height="28"></a>
</p>

<p align="center">
  <img src=".github/media/splash.gif" alt="rip4 connection" width="800">
</p>

Switch workspaces, sync and browse files, manage changelists and shelves, review
diffs, and resolve and submit changes from the terminal. rip4 stays responsive
across thousands of changelists and thousands of files in a single changelist.

rip4 connects to your existing Perforce server. Release archives include the runtime.

Status: **early preview (0.0.7).** Tested against P4D 2026.1. Expect rough edges.

## Installation

Download the archive for your platform from
[Releases](https://github.com/runreal/rip4/releases): macOS (arm64, x64),
Linux with glibc (arm64, x64) or Windows (x64). Extract it and run `rip4` from the
extracted folder, or add the folder to your `PATH`. Keep `rip4`, `ffi-rs.node` and `libp4x` side
by side.

```bash
tar -xzf rip4-0.0.7-darwin-arm64.tar.gz
cd rip4-0.0.7-darwin-arm64
./rip4 doctor                   # check the native library and environment
./rip4
```

On Windows, unzip the archive and run `rip4.exe`. The binaries are not signed
yet, so macOS Gatekeeper and Windows SmartScreen warn on first run. On macOS, if
a browser download refuses to open, clear the quarantine flag on the folder:
`xattr -dr com.apple.quarantine rip4-0.0.7-darwin-arm64`.

## Quick start

<p align="center">
  <img src=".github/media/hero.gif" alt="rip4 connecting to a Perforce server, then scrolling and filtering thousands of changelists and stepping through a changelist's file diffs" width="800">
</p>

1. **Connect.** If `P4PORT` and `P4USER` are already set (environment,
   `P4CONFIG` or `p4 set`), rip4 connects straight away. Otherwise it opens the
   connection manager: press `a`, fill in the server and user (Tab between
   fields), and press Enter to connect. Flags `-p`, `-u`, `-c`, `-C`, `-H` and
   `-d` work as they do in `p4`.
2. **Pick a workspace** with `w`, or create one with `m`.
3. **Work.** Select a pending changelist to review its diff, press `p` to manage
   changelists, `f` to browse files and `Shift+S` to submit.

Changes to files or the server always show a preview first: `y` applies it, `n`
or Esc cancels it. `Ctrl+P` lists every command available in the current view.

| Key                   | Action                       | Key (in a diff) | Action                 |
| --------------------- | ---------------------------- | --------------- | ---------------------- |
| `Ctrl+P`              | Command palette              | `j` / `k`       | Move cursor            |
| `?` / `F1`            | Help and key bindings        | `[` / `]`       | Previous / next file   |
| `w`                   | Switch workspace             | `n` / `Shift+N` | Next / previous hunk   |
| `m`                   | Manage workspaces            | `/`             | Search                 |
| `s`                   | Preview sync                 | `v`             | Cycle split / unified  |
| `p`                   | Manage changelists           | `+`             | Expand context         |
| `Shift+J` / `Shift+K` | Next / previous changelist   | `i`             | Ignore whitespace      |
| `f` / `Shift+F`       | Browse files / local changes | `Space`         | Mark file reviewed     |
| `h`                   | Submitted history            | `b`             | Local review notes     |
| `Shift+S`             | Review and submit            | `y`             | Copy selection or path |
| `Shift+R`             | Preview resolves             | `o`             | Open line in `$EDITOR` |
| `r` / `x`             | Refresh / cancel operation   |                 |                        |
| `c` / `q`             | Connections / quit           |                 |                        |

Rebind any command in `~/.config/rip4/keys.json`, for example
`{"workspace":["z"],"changelists.revert":["shift+x"]}`. Command ids are listed in
[`packages/core/src/commands.ts`](packages/core/src/commands.ts).

## How it works

rip4 uses TypeScript and [tui](https://github.com/vercel-labs/tui) and ships as a
Node.js executable alongside `libp4x`, a shim for Perforce's public C++ API
(P4API).

Tools that shell out to `p4` start a process and open a connection for every
command. rip4 uses P4API in a separate process to reuse connections, cutting
per-command overhead and delivering structured results through typed commands.
Reviews list files first and load diffs on demand.

Set `RIP4_P4` to the absolute path of the stock `p4` executable to enable
fallback if `libp4x` fails to load. Set `RIP4_TRANSPORT=cli` to select that
transport explicitly. Both transports identify themselves to the server as
`rip4` and share a conformance suite against disposable P4D servers. An
application names itself with `program` and `programVersion`.

The TypeScript packages also work independently of the terminal UI.
After `vp run build` they run on Node.js 24 or later and in Electron's Node mode.
An application that ships its own `libp4x` passes its path as `libraryPath` to
`SidecarTransport.open`, or sets `RIP4_LIBP4X_PATH`. `RIP4_NODE` selects another
Node.js executable for the session host.

| Package           | Purpose                                                    |
| ----------------- | ---------------------------------------------------------- |
| `@rip4/p4`        | Typed Perforce commands over a pluggable transport         |
| `@rip4/p4-native` | The `libp4x` shim, its `ffi-rs` transport and session host |
| `@rip4/review`    | UI-independent review and diff model                       |
| `@rip4/core`      | Application state and use cases shared by front ends       |
| `@rip4/swarm`     | Optional P4 Code Review (Swarm) client                     |
| `@rip4/ai`        | Optional AI-assisted code review                           |
| `@rip4/testkit`   | Pinned toolchain and disposable test servers               |

## Development

| Requirement                   | Notes                                                                  |
| ----------------------------- | ---------------------------------------------------------------------- |
| [Vite+](https://viteplus.dev) | Provides `vp`, which installs the pinned Node.js 26 and pnpm           |
| CMake 3.20+                   | Builds `libp4x`                                                        |
| Perl                          | Builds the pinned OpenSSL                                              |
| C++ toolchain                 | macOS: Xcode Command Line Tools                                        |
|                               | Linux (glibc): build-essential                                         |
|                               | Windows: VS 2022 x64 Native Tools prompt (MSVC, nmake)                 |
| Docker (optional)             | `scripts/docker/test.sh` runs the whole suite without any of the above |

`vp run lab:fetch` downloads and verifies the rest (P4API, `p4`, `p4d` and the
OpenSSL source) into the git-ignored `.lab/`, as pinned in `toolchain.json`.

```bash
vp install
vp run lab:fetch                # pinned vendor inputs -> .lab/
vp run native:build             # build libp4x
vp test run                     # full suite against disposable local p4d servers
vp run typecheck
vp run lint && vp run format:check
```

Run the terminal UI from source against a seeded local server:

```bash
vp run build                    # the libraries, terminal UI, session host load
vp run lab:server               # prints export lines; paste them into another shell
vp run tui
```

Build a standalone binary for your platform:

```bash
vp run package:local            # -> .lab/packages/
vp run package:smoke /absolute/path/to/.lab/packages/rip4-<version>-<target>.tar.gz
```

Tests only ever run against disposable, isolated `p4d` instances, never a real
server. [AGENTS.md](AGENTS.md) lists the commands and rules for changes.

## License

rip4 is released under the [MIT License](LICENSE). Release archives also embed
Perforce P4API, OpenSSL, Node.js and npm packages under their own licences; see
[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

"Perforce", "P4", "P4V", "P4D" and "Swarm" are trademarks of Perforce Software,
Inc. rip4 is an independent project, not affiliated with or endorsed by
Perforce Software, Inc.
