# Ops: multi-user profiles & Compose

Runbook for **Solution B**: each Voice user binds to an isolated [Hermes Agent profile](https://hermes-agent.nousresearch.com/docs/user-guide/profiles) (own `HERMES_HOME`, API port, API key). This does **not** replace the systemd + nginx path in [deploy/README.md](../deploy/README.md) — Compose is an optional packaging example for Voice.

Config reference: [CONFIGURATION.md](CONFIGURATION.md).

## Cost (do not hide)

| Resource                  | Single-user                           | Multi-user (N Voice users) |
| ------------------------- | ------------------------------------- | -------------------------- |
| Voice process             | 1                                     | 1                          |
| Shared voice provider key | 1 (`XAI_API_KEY` or `OPENAI_API_KEY`) | 1 (same)                   |
| Hermes gateway processes  | 1                                     | **N**                      |
| Hermes API ports          | 1 (e.g. `8642`)                       | **N** distinct ports       |
| Hermes API keys           | 1                                     | **N**                      |
| `HERMES_HOME` / data dirs | 1                                     | **N**                      |

N Voice users ≈ N Hermes profile processes. Isolation is the profile, not `HERMES_SESSION_KEY` alone.

## Provision N Hermes profiles

Official docs: [Profiles](https://hermes-agent.nousresearch.com/docs/user-guide/profiles), [API server](https://hermes-agent.nousresearch.com/docs/user-guide/features/api-server), [Docker](https://hermes-agent.nousresearch.com/docs/user-guide/docker).

Typical host/CLI pattern:

1. Create profiles: `hermes profile create alice`, `hermes profile create bob` (names are examples).
2. In **each profile’s own** `.env` (never one global port for all profiles):

```bash
API_SERVER_ENABLED=true
API_SERVER_HOST=127.0.0.1
API_SERVER_PORT=8642   # unique per profile — e.g. 8643, 8644, …
API_SERVER_KEY=…       # openssl rand -hex 32; ≥ 8 chars
```

3. Start each gateway: `hermes -p alice gateway` (and likewise for `bob`), or your process supervisor / Docker setup.
4. Confirm loopback only: `curl -sS http://127.0.0.1:8642/health` — do **not** publish Hermes API ports on `0.0.0.0` to the public internet.

Docker: either **one container per profile** (distinct volume + `127.0.0.1:PORT:8642` publish) or one Hermes install with co-located profiles and distinct `API_SERVER_PORT` values. Pin upstream image tags yourself — Hermes Voice does not own or version Hermes images.

## Wire Voice bindings

1. Finish single-user setup first (`SETUP_COMPLETE=1`, working Lounge).
2. Enable multi-user (`/owner/users` → Enable, or `MULTI_USER=1` + restart). systemd needs `ReadWritePaths` covering `.env` and `data/` — see [deploy/hermes-voice.service](../deploy/hermes-voice.service).
3. Add users in `/owner/users`, each with:
   - Voice URL key
   - `hermesApiBase` = `http://127.0.0.1:<that profile’s port>`
   - `hermesApiKey` = that profile’s `API_SERVER_KEY`
   - `hermesSessionKey` (default `agent:main:voice` is fine)

Sample shape (placeholders only): [deploy/bindings.example.json](../deploy/bindings.example.json). Live file: `data/bindings.json` or `BINDINGS_FILE` (mode `600`). Prefer the WebUI over hand-editing secrets.

Owner health: `/owner/health` probes the active voice provider mint and **each** enabled Hermes binding.

## Networking & SSRF allowlist

Voice validates Hermes bases on wizard save, user create/update, and probes (`validateHermesApiBase` in `src/lib/server/setupProbes.server.ts`). Runtime tool calls also refuse disallowed bases.

**Allowed hosts:** `localhost` / `127.0.0.1` / `::1`, RFC1918 IPv4, IPv6 ULA, `*.local` / `*.localhost`.

**Not allowed:** public DNS names, cloud metadata, and typical Compose **service DNS** names (`hermes-alice`, etc.) — those fail with `base_not_allowed`.

On top of that host check, Voice only talks to **configured** `host:port` targets: `HERMES_API_BASE` (or the default `127.0.0.1:8642`), each binding’s `hermesApiBase`, and anything in `HERMES_ALLOWED_TARGETS` — otherwise `base_not_allowlisted`. Add extra ports to `HERMES_ALLOWED_TARGETS` before probing them from the wizard.

Recommended patterns:

1. **systemd Voice on the host** + Hermes containers publishing `127.0.0.1:8642`, `127.0.0.1:8643`, … Bindings use `http://127.0.0.1:…` (matches current VPS-style deploys).
2. **Compose Voice with `network_mode: host`** (Linux/VPS) so the same loopback URLs work. On Docker Desktop (Mac/Windows), host networking differs — prefer Voice on the host or use numeric RFC1918 gateway IPs carefully.
3. Avoid binding Hermes API to public interfaces. Keep TLS termination on host nginx/Caddy in front of Voice only.

## fail2ban

Every rejected voice key or setup token writes one line to stdout (the journal under systemd): `hv-auth-fail ip=<addr> scope=key`. `<addr>` is the same client address the in-app lockout uses (`unknown` if it is not a literal IP); the credential is never logged. Point a fail2ban filter at that line (`failregex = hv-auth-fail ip=<HOST> scope=key`) with the `systemd` backend.

## Compose (Voice example)

Example files (not a full production stack):

| File                                                      | Role                                      |
| --------------------------------------------------------- | ----------------------------------------- |
| [deploy/Dockerfile](../deploy/Dockerfile)                 | Multi-stage Voice image                   |
| [deploy/docker-compose.yml](../deploy/docker-compose.yml) | Voice service + commented Hermes sidecars |
| [deploy/env.example](../deploy/env.example)               | Env template                              |

```bash
# From repo root — create a real .env first (never commit it)
cp deploy/env.example .env   # edit secrets; chmod 600 .env
mkdir -p data
docker compose -f deploy/docker-compose.yml build
docker compose -f deploy/docker-compose.yml up -d
curl -sS http://127.0.0.1:4331/health
```

Put host nginx (or [deploy/nginx-example.conf](../deploy/nginx-example.conf)) in front with `ORIGIN=https://your.domain`. Hermes sidecars in the compose file are **commented examples only** — pin and operate them yourself.

## Running a binding without Hermes

A binding with `"hermesEnabled": false` needs no Hermes profile, port or key (see [CONFIGURATION.md](CONFIGURATION.md#running-a-binding-without-hermes-hermesenabled-false-opt-in-per-binding)), so it does not add to the N-profiles cost above.

1. Deploy a build that knows the field **first**. An older build ignores the flag, and its owner PATCH rewrites `data/bindings.json` without it.
2. Back up `data/bindings.json` (before this phase and again before step 5), then set the flag with an atomic edit that writes a JSON boolean, as the user that owns the file (mode `600`; the `umask` keeps the temp file private), e.g. `(umask 077; jq '(.users[] | select(.id=="<id>")) += {hermesEnabled: false}' bindings.json > bindings.json.new) && mv bindings.json.new bindings.json`. Keep the Hermes base/key in the row until the backend is gone for good (rollback = set the flag back to `true`).
3. The file is re-read per request, but the persona is captured at page load: reload the Lounge on each device.
4. Check `jq '.users[].hermesEnabled' bindings.json` prints `false`/`true` booleans (not strings or `null`) and that `/owner/health` shows the binding as "Not used".
5. Only after the backend is stopped and you have signed off, and after re-running the `jq '.users[].hermesEnabled'` check from step 4 (it must print boolean `false` for every row you are about to strip), optionally remove `hermesApiBase`/`hermesApiKey`/`hermesSessionKey` from the off rows and the `HERMES_*` lines from `.env`, then restart.

Expected consequences once the backend is removed: the owner Settings "Test Hermes" button and `/api/setup/test/hermes` fail (they probe the single env/owner Hermes target), and the per-user probe answers `hermes_disabled` for off rows.

## Voice-only memory

For `hermesEnabled: false` rows with `reviewConversationForMemory: true` (xAI provider; see [CONFIGURATION.md](CONFIGURATION.md#local-memory-for-voice-only-bindings-hermesenabled-false--reviewconversationformemory)), the app keeps a notes file per binding. The `ReadWritePaths` of the shipped unit already cover `data/`.

- Read: `cat data/memory/<id>.md` (a short telegraphic file; mode `600`).
- Cost: `jq -s 'map(.cost_usd)|add' data/usage/<id>.jsonl`; today only: add `select(.ts|startswith("YYYY-MM-DD"))`. Failures and refusals: `jq -c 'select(.outcome|startswith("rejected") or startswith("error"))' data/usage/<id>.jsonl`. The usage file holds figures only, never text.
- Cost caveat: a call that times out is logged with cost 0 although xAI may still have billed it, so `MEMORY_DAILY_USD_CAP` can rarely undercount spend; check the xAI console for the real figure.
- Logs: one `hv-memory binding=<id> outcome=... in=... out=... usd=...` line per call (never any transcript or memory text); `hv-memory warning ... 3 consecutive rejected/failed runs` means the model keeps producing unusable files: look at `<id>.md.rejected` and consider `MEMORY_MODEL` / `MEMORY_REASONING_EFFORT`.
- Reset or delete a user's memory: `rm data/memory/<id>.md data/memory/<id>.md.prev data/memory/<id>.md.rejected`. Restore the previous version: `mv data/memory/<id>.md.prev data/memory/<id>.md`. Hand-editing `<id>.md` is fine (keep the `#MEM v1` header and the section headers); an edit that removes much of the durable content may be refused the next time the model rewrites it.
- Backup: `data/memory/` and `data/usage/` alongside `data/bindings.json`. A lost memory only means the assistant starts learning again.
- Tuning the prompt/validator: `XAI_API_KEY=<your own key> node scripts/memory-eval.mjs [--runs N] [fixture.json ...]` (fixtures in `scripts/fixtures/memory/`; `--dry-run` prints the requests without a key). It spends real money on the key you give it, so use your own, never a client's.
- Turning it off for a user: set `reviewConversationForMemory` to `false` (the notes file is kept, nothing reads it).

## Backup

Back up together: `.env` (mode `600`) and `data/bindings.json` (or `BINDINGS_FILE`). Losing either breaks Lounge auth or Hermes routing.

## Related

- [deploy/README.md](../deploy/README.md) — systemd / rsync install
- [CONFIGURATION.md](CONFIGURATION.md) — env vars and multi-user table

## Per-binding xAI key and voice options

The fields described under [Per-binding voice options](CONFIGURATION.md#per-binding-voice-options-file-only) are set by editing `data/bindings.json`. As for `hermesEnabled`: deploy a build that knows them first, back up the file, and use an atomic edit as the file's owner (mode `600`), for example:

`(umask 077; jq '(.users[] | select(.id=="<id>")) += {xaiApiKey: "xai-REPLACE_ME", idleCheckInMs: 30000}' bindings.json > bindings.json.new) && mv bindings.json.new bindings.json`

Keep the key out of shell history (read it from a file or a prompt, not the command line). Users must reload the Lounge to pick up persona fields. Verify with `/owner/users` (shows only "set" and the last four characters) and by starting a session. Rollback = remove the field.
