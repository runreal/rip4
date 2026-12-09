# Docker lab

Run rip4's full test suite, and a seeded official p4d for local work, with nothing
but Docker and this repository. The images fetch the pinned Perforce `p4`, `p4d`
and P4API listed in `toolchain.json` and check each SHA-256; changed vendor
content fails the build, as it fails `vp run lab:fetch`.

Linux x64 and arm64 are pinned, so this runs natively on Intel and Apple silicon.

## Run the tests

```sh
scripts/docker/test.sh            # everything CI gates on: typecheck, lint, format, build, tests
scripts/docker/test.sh test       # tests only (extra args go to vp test run)
scripts/docker/test.sh remote     # only the checks against the seeded lab p4d
scripts/docker/test.sh package    # release artefact, its smoke test, and the suite on it
scripts/docker/test.sh e2e        # web UI Chromium scripts (larger image)
scripts/docker/test.sh bash       # a shell in the runner, lab p4d running
```

Each run starts a throwaway seeded p4d on a free loopback port, runs the runner
container against it and deletes both afterwards (`RIP4_LAB_KEEP=1` keeps them).
The first build compiles OpenSSL and libp4x and takes several minutes; later
builds reuse Docker's layer cache until `toolchain.json`, a `package.json` or the
native sources change.

Two kinds of server are involved:

- **Disposable p4d per test.** As outside Docker, `@rip4/testkit`'s `LabServer`
  starts the pinned p4d inside the runner for each test file, with whatever that
  test needs (unicode, SSL, secure defaults, case-insensitive, restarts).
- **The lab p4d** in its own container, reached over the network as `p4d:1666`.
  The runner seeds it (`vp run lab:seed`, a no-op when already seeded), then
  `packages/p4-native/test/remote-server.test.ts` checks it read-only through the
  stock CLI and the P4API session host in strict mode. That test is skipped
  unless `RIP4_REMOTE_P4PORT` is set, and refuses a server without the
  `rip4.seed` key, so it cannot be pointed at a real server by accident.

Tests run as an unprivileged user: as root, read-only workspace files would be
writable and permission checks would pass for the wrong reason.

## A local lab server

```sh
scripts/docker/lab.sh up          # build, start on 127.0.0.1:1666, seed once
eval "$(scripts/docker/lab.sh env)"
vp run tui                        # or rip4 --web, or the pinned p4 in .lab/tools/
scripts/docker/lab.sh p4 changes  # run p4 inside the container
scripts/docker/lab.sh down        # stop; the depot is kept
scripts/docker/lab.sh reset       # delete the depot and the seeded workspaces
```

The seed is `@rip4/testkit`'s deterministic depot (`packages/testkit/src/seed.ts`):
users `dev` and `alice`; workspaces `dev-main`, `dev-feature` and `alice-main`;
two submitted changes; a numbered pending change, a default-change edit, a shelved
change, and alice's pending change. The workspaces are under `.lab/docker/ws`,
the same path recorded as each client's Root, so `dev-main`'s opened files are
real files on your machine. `lab.sh env` isolates `P4CONFIG`, `P4ENVIRO`, tickets
and trust from your own settings.

`RIP4_LAB_PORT` changes the host port; `RIP4_LAB_CASE=1` and `RIP4_LAB_UNICODE=1`
pick a case-insensitive or unicode server for a fresh depot (`reset` first).

Seeding any other test p4d works the same way:

```sh
vp run lab:seed --port 127.0.0.1:1666 --dir .lab/remote
```

## Server profile

`docker/p4d-entrypoint.sh` starts p4d with LabServer's reference profile
(`security=0`, users auto-created, no initial password): a fixture, never a
production configuration. It listens only on the host's loopback.

## Images

`docker/Dockerfile` stages, built through `docker/compose.yaml`:

| Stage    | Contents                                                       |
| -------- | -------------------------------------------------------------- |
| `p4d`    | pinned p4d and p4 on Debian slim                               |
| `seeder` | Node, pnpm, pinned p4, `packages/testkit` only                 |
| `runner` | Ubuntu 24.04, build tools, Node, pnpm, P4API, libp4x, the repo |
| `e2e`    | `runner` plus Playwright's Chromium                            |

The images contain `p4` and `p4d`, which may not be redistributed. Do not push them
to a registry, and do not put their layers in a cache that public forks can read
(`.github/workflows/docker.yml` builds without one).
