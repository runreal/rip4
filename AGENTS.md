# Working in this repository

rip4: a terminal UI and TypeScript client libraries for official Perforce P4
servers. See `README.md` for the package layout.

## Commands

```sh
vp install                  # Node 26 and pnpm via Vite+
vp run lab:fetch            # pinned vendor inputs -> .lab/
vp run native:build         # libp4x from the pinned P4API -> .lab/native/
vp test run                 # all tests (needs native:build)
vp test run packages/p4     # one package or file
vp run typecheck
vp run lint
vp run format:check
vp run build
vp run tui                  # terminal UI from source (needs vp run build)
vp run lab:server           # seeded local p4d for manual testing
vp run package:local        # standalone rip4 -> .lab/packages/
scripts/docker/test.sh      # full suite in Docker
```

## Rules

- TypeScript on Node.js 26 with Vite+ and the `tui` library. No Bun, Electron
  or Rust.
- Use Perforce's client code (P4API or the stock `p4` CLI); never reimplement
  the protocol. Target only official servers.
- Vendor artefacts (`p4`, `p4d`, P4API and anything linked against it) stay in
  ignored `.lab/`, never in git. Write the shim against the public headers only.
- Tests never touch a real server: every `p4` call goes through
  `LabServer.env()` (or `RemoteServer` for the Docker lab).
- A new field or command in `packages/p4/src/records.ts` needs a case in
  `packages/p4/test/conformance.ts`.
- Perforce logic belongs in `@rip4/p4`, `@rip4/review` and `@rip4/core`, not in
  front ends.
- Library packages use only stable `node:` APIs and run compiled (`dist/`) on
  Node 24 and Electron. `node:ffi` is for `packages/testkit/src/pty.ts` only;
  `ffi-rs` stays in `packages/p4-native/src/ffi-transport.ts`.
- The client identifies as `prog=rip4`, unless an application names itself (`program`).
