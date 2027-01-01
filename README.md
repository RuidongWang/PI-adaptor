# PI-adaptor

Node 22 + TypeScript Host built on `@earendil-works/pi-coding-agent@1.11.0`.
PI-IOS drives this host over RACP v2 (protocol `2.0.0`). The name
**PI-adaptor** applies everywhere: package, environment namespace, systemd unit
and release artifacts.

PI-IOS consumes this repository as a git submodule at `apps/pi-adaptor`; the
submodule commit is the client's version pin. The two projects share no source
code — only the frozen RACP contract and the release layout below.

## Layout

| Path | Contents |
|---|---|
| `src/` | Host implementation (RACP, sessions, providers, media, skills, security) |
| `test/` | Vitest suites, including the frozen v2 contract |
| `scripts/build-release.sh` | Builds both linux architecture release archives |
| `scripts/install.sh` | Installer embedded in each release bundle (`--install/--verify/--rollback`) |
| `deploy/pi-adaptor.service` | systemd user unit example |
| `host-release.json` | Release coordinates: version, tag, artifact names and checksums |
| `docs/api/pi-adaptor.md` | Frozen RACP v2 contract |
| `docs/api/pi-adaptor.schema.json` | Machine-readable request/response schema |
| `docs/api/pi-adaptor.golden.json` | Golden protocol fixtures |
| `docs/api/pi-adaptor-install-release.md` | Install/verify/rollback contract |

## Run

```sh
pnpm install --ignore-scripts
# Self-contained: everything lives under ~/.pi-adaptor (data/agent/logs/run).
pnpm start -- --pair
```

`--pair` prints a one-time `ppt2.` token. The PI-IOS client accepts this token
and uses a v1-compatible handshake on the same WebSocket endpoint, so the
current SwiftUI project/session/turn flows work while the additive v2 methods
are adopted incrementally.

The main listener binds to `127.0.0.1`. Reach it through the SSH `direct-tcpip`
tunnel; do not expose that port publicly. Optional direct WSS has a separate TLS listener.

PI-adaptor 0.5.1 advertises optional RACP capabilities including
`sessionPagination` for bounded snapshots, `sessionActivity` for live list state, `turnSteering` for text
that reaches an existing Pi turn (separate from the follow-up queue), and
`promptEnhancement` for a draft-only completion with the bound model and no
tools or transcript writes. See [the RACP contract](docs/api/pi-adaptor.md).

PI-IOS 0.1.6 or newer can also use `turnProgress`, `turnBudget`,
`manualCompaction` and `projectFiles`. These additions are gated by RACP v2
capabilities. A manual compact uses the existing
worker, transient credentials, single-writer admission, cancellation and replay
path. File references insert paths only; authenticated text previews are bounded
and never added to the model context or event journal by the preview RPC.

The production agent runs in a child process, with an allowlisted environment
and private IPC for each turn. Aborts allow five seconds for cooperative cleanup
before a forced stop. **This is not an OS sandbox**: the process shares its
service account's filesystem permissions. Use a dedicated service account,
review extensions and require approvals for tools on untrusted projects.

### Persistent turns

PI-IOS 0.2.2 introduced the per-turn `persistentMode` switch. With `persistentAutoPlan`, the Host asks the current model to derive steps and acceptance criteria from the request. It reviews results in a separate context, continues in the same session when work remains and saves checkpoints. Two stalled retries trigger replanning when available. A third stops the turn. Planning and review can use other models from the same provider.

The defaults are two hours, one million reported tokens and 100 requests across all stages. On a Host advertising `persistentUnlimitedBudget`, use zero for an unlimited persistent limit. With both time and tokens unlimited, the request limit also defaults to unlimited. You can still set an explicit request cap. Usage tracking, approval rules, stalled-work detection and provider limits still apply.

Since 0.3.0, PI-adaptor advertises `persistentEditing` to compatible PI-IOS clients and accepts `turn/update-persistent` for queued, running and resumable tasks. The client can compare the first submission with the current goal, checks and settings. Live edits preserve usage and evidence. A changed goal triggers replanning, and an outdated review cannot complete the updated task. Editing a checkpoint leaves it paused.

A disconnected phone does not interrupt execution. Timers and authenticated events can wake a waiting turn. After a pause or an unconfirmed restart, check the workspace and confirm the checkpoint before resuming with fresh credentials. See [the protocol and examples](docs/api/pi-adaptor.md#813-持续执行).

### Bot workspace

Since 0.4.0, PI-IOS discovers the optional `workspace` capability. An owner device gets a separate board for each accessible project. A discussion is not an execution grant. Private and group messages, explicit memory, reusable teams and scheduled drafts do not add entries to a Pi session. The workspace stores content in the service data directory, so protect that directory and its backups.

In 0.5.0, paired owners share the Bot library and workspace history for accessible projects. PI-IOS can stream Bot replies, show tool activity and request approval. Text-only tasks use independent drafts, a merge and separate verification and review. Final confirmation applies only to the reviewed content.

In 0.5.1, `workspaceFreeDiscussion` lets the group coordinator select relevant members based on the conversation and their responsibilities. Each invited member can pass or add a new perspective. The coordinator can request checks, assess the result, ask a clarifying question or end quietly. Optional commands and edits always require approval for each operation. They never inherit automatic task grants. Stopping prevents pending approvals and late replies from taking effect. Already executed operations may have changed files. See [group discussions](docs/api/pi-adaptor.md#首席主持的自由讨论).

Choose tool permissions carefully. In direct delivery mode, **full access** lets the agent run commands and change files outside the project with the service account's permissions, without individual approvals. Proposal mode restricts these tools to read-only access.

Team schedules create drafts by default. Optional document-only delegation stays in memory until expiry, revocation, exhaustion or restart. With `workspaceRoutineEdit`, owners can edit a team or single-Bot schedule while it runs. Changes apply to future runs, keep paused schedules paused and invalidate unused team delegation. See [workspace methods and limits](docs/api/pi-adaptor.md#84-bot-工作空间).

## Release and install

Before upgrading to 0.5.1, finish active turns, stop the service and back up the entire data directory. Include any custom session directories. On first startup, the service adds workspace tables and, if necessary, imports previous turn and idempotency records into `data/meta/host-state.sqlite`. The retained JSON files only contain pre-upgrade state. If you roll back, restore the corresponding backup with the service stopped.

New project registration and directory browsing default to the service account’s home directory. Set `projectRoot` in `config.json` to an absolute path for projects stored elsewhere. Service data and credentials stay private.

The headless Linux packages do not require X11. The bundler removes the TUI’s optional native desktop helpers, not the JavaScript modules imported by the SDK.

```sh
# Version comes from package.json (single source); the script refuses to build
# bytes whose runtime version differs from host-release.json.
scripts/build-release.sh
# -> release/pi-adaptor-0.5.1-linux-x64.tar.gz(+.sha256)
# -> release/pi-adaptor-0.5.1-linux-arm64.tar.gz(+.sha256)

# The immutable release directory includes the full asset SHA-256.
scripts/install.sh --install \
  --bundle /absolute/path/pi-adaptor-0.5.1-linux-arm64 \
  --home "$HOME/.pi-adaptor" \
  --version 0.5.1 \
  --target linux-arm64 \
  --asset-sha256 <64-lowercase-hex> \
  --manifest-sha256 <64-lowercase-hex>
```

`install.sh` publishes into
`~/.pi-adaptor/releases/0.5.1-<full asset sha256>` and atomically replaces
`~/.pi-adaptor/current`. It also implements `--verify` and `--rollback` as
defined in `docs/api/pi-adaptor-install-release.md`. The generated bootstrap
uses the architecture-specific tarball selected from the server's `uname -m`.

The iOS app installs the latest stable `pi-adaptor-v<version>` release by
default, skipping drafts and prereleases. If that release cannot be resolved,
it falls back to the release manifest embedded in the app and uses its pinned
SHA-256. Both paths verify the digest on the server before switching `current`.

Verify the active installation on the Linux server:

```sh
readlink -f "$HOME/.pi-adaptor/current"
node -p 'require(process.argv[1]).name + " " + require(process.argv[1]).version' \
  "$HOME/.pi-adaptor/current/package.json"
systemctl --user show pi-adaptor.service \
  --property=ActiveState --property=ExecStart --value
jq '{step,status,error}' "$HOME/.pi-adaptor/.bootstrap/state.json"
```

The expected active directory ends in
`releases/0.5.1-<full asset sha256>`, the package is
`@pi-ios/pi-adaptor 0.5.1`, the unit is active, and `ExecStart` contains
`~/.pi-adaptor/current/dist/main.js`. A successful bootstrap state also has
`status=ok` and an `error=null`; the app should report RACP
`server.name=pi-adaptor` and `server.version=0.5.1`.

### Publishing

`scripts/build-release.sh` refuses to build when `package.json.version`,
`host-release.json.version` or the release tag disagree, and when the built
`dist/config.js` reports a different `HOST_VERSION`. Publish the two archives
and their checksums on the GitHub release `pi-adaptor-v<version>`.

The cross-repository gate lives in PI-IOS, because it also checks the client's
Swift constants and embedded install script:

```sh
# In a PI-IOS checkout with this submodule initialized:
python3 scripts/check-host-release-consistency.py
python3 scripts/check-host-release-consistency.py --published   # after upload
```

## Isolated configuration (independent of the legacy PI-Desktop host)

This Host is designed to run alongside the legacy PI-Desktop `pi-host` with
**zero shared state**. Full design: `docs/specs/pi-adaptor-isolated-config.md`.

- Single root: `--home <dir>` / `PI_ADAPTOR_HOME` (default `~/.pi-adaptor`).
  Derived defaults: `data/`, `agent/`, `logs/`, `run/`.
- Defaults never point at the legacy `~/.pi-desktop` or the shared `~/.pi/agent`.
- Config layers, high → low: CLI flag → `PI_ADAPTOR_*` env → `<home>/config.json`
  → derived default.
- Config file example: `config.example.json`.
- systemd user unit example: `deploy/pi-adaptor.service` (unit name
  `pi-adaptor.service`; never touches the legacy host's unit/socket/locks).

```sh
pnpm start -- --home "$HOME/.pi-adaptor" --port 19445 --pair
```

### Token activity

PI-IOS 0.1.8 and later sync model-reported usage through the owner-only `usage/tokens` method. The Host keeps a per-turn digest, settlement time, token counts and reporting status under `data/meta/token-usage.sqlite`. Session and project deletion leaves these statistics available. At first startup the Host imports the terminal turns it can still recover.

### Optional task reminders

PI-adaptor 0.1.8 with PI-IOS 0.1.8 or newer offers `turn/list`, read-only `turn/lookup`, and `turn/report` without a push provider. A phone disconnect does not stop a turn. This is not crash recovery: active turns at a Host restart are marked `uncertain`.

Reminders are **off by default** and require both an administrator configuration and an authenticated opt-in from one paired owner device. Use an isolated test device first. Install Bark, allow notifications and obtain its device key. In PI-IOS, Settings → Preferences → Task reminders → Notification channel settings shows the paired device ID on a connected Host. Store **only** the Bark device key (not the full URL) in a regular, owner-only file outside the workspace, owned by the Host user, mode `0600`. Do not put the key in this repository, logs, command-line arguments or the JSON file. Merge this section into `<home>/config.json`, replacing both placeholders:

```json
{
  "taskNotifications": {
    "deviceId": "00000000-0000-4000-8000-000000000000",
    "keyFile": "/home/deploy/.pi-adaptor/bark-device-key"
  }
}
```

Restart the test Host, reconnect PI-IOS and enable the separate Bark toggle. Session reminders cover turns submitted by this device. The same device can receive results from shared single-Bot schedules when the schedule also has result notifications enabled. HTTPS POSTs go to `https://api.day.app/push` without redirects. Bark receives its device key, generic status text and a link with a pseudonymous binding tag and a random locator. The payload omits the goal, reply, project path, command, source, model key and PI-adaptor credentials. The link cannot approve a tool. The server limits retries. HTTP acceptance does not guarantee delivery. Disable the toggle to clear pending deliveries and invalidate links. Remove the configuration and restart to disable the transport. Re-pairing requires updating the device ID and opting in again.

Single-Bot schedules require `workspaceSoloRoutines`. The Host checks due times every 15 seconds and posts each result to the bot’s bound private conversation. The schedule can run while the phone is offline. API keys stay in process memory for the authorized schedule. Restarting the Host pauses schedules that need keys until an owner supplies credentials again. The Host records an interrupted occurrence as failed and leaves completed tool operations in place. Muting reminders keeps chat delivery enabled.

With `workspaceRoutineRunNow`, a paired owner can run an enabled or paused schedule once using credentials supplied for that invocation. This leaves the next scheduled time, cadence, stored authorization and team delegation count unchanged. The Host defers a due occurrence while a manual run is active, then resumes scheduling from the original time. Single-Bot results go to the same private chat. Team runs follow the usual acceptance flow.

Reports compare eligible Git file metadata, not file contents. Changes during concurrent work are not attributable to a particular agent. Vitest verification requires a direct `vitest run … --reporter=json` invocation, e.g. `pnpm exec vitest run test/example.test.ts --reporter=json`, with complete structured tool output. The Host never runs additional tests to generate reports. See `docs/api/pi-adaptor.md` §8.1.2 for limits.

### Remote HTTP model providers

For a model provider on a trusted network that serves only HTTP, add its HTTP
origin to the running Host user's `~/.pi-adaptor/config.json` (or the file
given to `--config`). Merge the setting into the existing JSON object.

```json
{
  "allowedHttpProviderOrigins": ["http://192.168.1.20:8080"]
}
```

Use the scheme, host and port in the configuration entry. After restarting
PI-adaptor (`systemctl --user restart pi-adaptor.service` for a user unit), enter
the full Base URL in the app, for example `http://192.168.1.20:8080/v1`.
The entry authorizes provider creation and updates, model discovery, and model
requests. Each entry matches one origin. The list is empty by default, and
loopback model gateways also support HTTP. HTTP sends model API keys and
messages in cleartext on the Host-to-provider connection. Use this setting on
a trusted network.

## Security

- Data directories are `0700`; token files are `0600`.
- Device and pairing tokens are stored only as SHA-256 hashes.
- Provider API keys are never persisted: `provider/create|update` only validate
  them, `turn/start` carries a transient key used for that turn, and legacy
  `data/providers/secrets/` is deleted on startup.
- Revoking a device closes its active WebSocket connections.
- WebSocket frames are text-only and bounded to 1 MiB.

## Tests

```sh
pnpm typecheck
pnpm test
pnpm build
```

The test suite includes the frozen v2 contract, real Pi v3 JSONL append/branch,
project/session metadata, token rotation, media uploads/GC, provider metadata
without persisted keys, Skill versions, WebSocket pairing, turn streaming and
approval gating.
