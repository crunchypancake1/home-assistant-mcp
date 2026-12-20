# Plan: split execute into read and write tools; prepare private HA access

Branch: `read-write-split-and-private-ha` (this file is its first commit). Deliverable: one PR into `master`, ready for review.

## Context (verified against the live account, 2026-12-20)

- Clients connect to the MCP portal at `mcp.crunchypancake.com` (portal `crunchypancake`).
- The portal calls this Worker at `https://home.crunchypancake.com/mcp` with bearer auth (portal server id `home-assistant`). The Worker is a zone route on Home Assistant's own hostname.
- `home.crunchypancake.com` is public: a proxied CNAME to tunnel `Home Network` (`9e35418e-b4db-4925-a652-3869c4f5c964`), ingress `http://192.168.8.196:8123`, no Access app. It must stay public because the Home Assistant phone app uses it away from home, without a VPN.
- The Worker reaches HA through that same public hostname (`HA_URL`), for REST and `/api/websocket`.
- A VPC Service already exists on the same tunnel (`f1-postgres`), so Workers VPC is set up on the account.

## Rules for the implementing session

- Do not deploy and do not change live Cloudflare, Home Assistant or MCP portal configuration. Code, config files, tests and docs only.
- No comments in code; keep it self-documenting.
- No workarounds: if something can't be done cleanly, stop and say so.
- If any access fails (git push, GitHub API, npm), stop and report it.
- `npm ci`, then `npm run typecheck` and `npm test` must pass before the PR is opened and after every fix.
- Keep `CLAUDE.md` and `README.md` accurate.

## Part A: separate read and write approval

Goal: the MCP client can auto-approve reads and ask before any change.

1. `buildHostApi(session, mode)` in `src/codemode/api/index.ts`, with `mode: "read" | "write"`. Every `api()` manifest entry already has a `write` flag. In read mode each write function is registered as a host function that throws `"<namespace>.<fn> changes Home Assistant; use execute_write."` (core functions: `"<fn> changes ..."`). Enforce this in the host function map passed to `DynamicWorkerExecutor`, never only in the prelude, so sandbox code cannot reach a write function by its flat name.
2. Audit the `write` flag on every function in `core.ts` and each namespace file, and fix any that are wrong. Add a test that snapshots the full list of functions with `write: false`, so a new function can't slip into read mode unnoticed.
3. Read-mode rules for the core escape hatches, in `src/ha/guard.ts` as a separate check (for example `assertReadAllowed`) used only in read mode:
   - `callService`: only services whose response is required (HA `SupportsResponse.ONLY`: in the service catalogue the service has a `response` with `optional: false`), and only with `returnResponse: true`. Otherwise throw and point to `execute_write`. Use the catalogue the catalog already caches.
   - `activate`: write.
   - `request`: GET only.
   - `ws` / `wsCollect`: an allowlist of read-only WebSocket command types. Build it from the commands the read namespace functions actually send, plus clear reads: `get_states`, `get_config`, `get_services`, `*/list`, `*/get`, `search/related`, trace reads, `logbook/get_events`, `history/history_during_period`, `recorder/info`, `recorder/statistics_during_period`, `recorder/validate_statistics`, `homeassistant/expose_entity/list`, `logger/log_info`, `manifest/get`, `integration/descriptions`, `update/release_notes`, `validate_config`, `test_condition`, `hacs/repository/info`, `hacs/repository/releases`. Check each one against how the code uses it, and don't add a pattern that also matches a write. `supervisor/api` in read mode: GET on the existing `SUPERVISOR_GET` endpoints only.
   - `template`: allowed.
   - The existing write-mode guard is unchanged and still applies in write mode.
4. Read-mode namespace functions that call `ws` or `request` internally must keep working. A function flagged read that writes internally is a write.
5. Tools in `src/server.ts`:
   - `execute` becomes read-only: `readOnlyHint: true, destructiveHint: false`. Its description keeps the full types and namespace index and says writes go through `execute_write`. Write functions are marked in the namespace index (for example a suffix), derived from the manifest, not written by hand.
   - New `execute_write`: today's behaviour, `destructiveHint: true`. Keep its description short and point to `execute` for types and namespaces, so the tool list doesn't double in size.
   - `INSTRUCTIONS`: read with `execute`; change with `execute_write`, only for the step that changes something.
   - Bump the server version.
6. Tests: read-mode write stubs throw the right message; flat names of write functions throw in read mode; the read guard accepts and refuses the right `ws` types, `request` methods and services (response-only and not); write mode is unchanged. Follow the existing style (`test/fakes.ts`, stub sessions).

## Part B: prepare private HA access and give the Worker its own hostname

1. `HomeAssistantClient` (`src/ha/api.ts`) and `HaSocket` (`src/ha/ws.ts`) take an injected fetcher (an object with `fetch(input, init)`, the shape of a Workers `Fetcher`) instead of calling global `fetch`. `getContext` (`src/ha/context.ts`) passes it in. For now production uses a fetcher backed by global `fetch`, because the VPC Service binding doesn't exist yet. Shape `HaEnv` and `getContext` so that moving to a future `env.HA` VPC Service binding is a one-line change in `getContext` plus a `wrangler.jsonc` entry. Do not add the binding or a placeholder service id. Where it makes tests cleaner, inject a fake fetcher instead of spying on global `fetch`.
2. `wrangler.jsonc`: add a custom domain, `{ "pattern": "ha-mcp.crunchypancake.com", "custom_domain": true }`, and keep the existing `home.crunchypancake.com/mcp` route so the rollout has no downtime. `src/index.ts`: add `ha-mcp.crunchypancake.com` to `allowedHostnames`. Run `npm run types` if the bindings change.
3. Update `README.md` and `CLAUDE.md` for the new tools, the read/write split, the read guard, the injected fetcher and both hostnames.

## Decisions taken by default (can be overturned in review)

- Tool names: `execute` (read) and `execute_write`.
- Read-mode `callService` allows only response-only services, not an explicit allowlist of service names.

## Pull request

Title: "Split execute into read and write tools; prepare private HA access". The body covers Part A and Part B, the default decisions above, the rollout checklist below (not part of the PR), and the test/typecheck result.

GitHub GraphQL may be unavailable in some sessions; if `gh pr create` fails, use REST: `gh api repos/crunchypancake1/home-assistant-mcp/pulls -f title=... -f head=read-write-split-and-private-ha -f base=master -f body=...`.

## Rollout checklist (after merge, done by hand)

1. Deploy.
2. Re-sync the portal server: `POST /accounts/{account_id}/access/ai-controls/mcp/servers/home-assistant/sync`.
3. In the Claude connector settings: `search` and `execute` always allow; `execute_write` asks every time.
4. Point the portal server at `https://ha-mcp.crunchypancake.com/mcp` and re-sync.
5. Rotate `MCP_AUTH_TOKEN` in Secrets Store and update the portal server's bearer.
6. Remove the `home.crunchypancake.com/mcp` route in a follow-up PR.

## Follow-up (separate PR)

1. Test whether a VPC Service binding passes WebSocket upgrades to HA (`/api/websocket`). If not, try a VPC Network binding on the tunnel (`tunnel_id`). If neither works, keep the public `HA_URL`.
2. Create the VPC Service: type `http`, host `192.168.8.196`, port `8123`, tunnel `9e35418e-b4db-4925-a652-3869c4f5c964`.
3. Add the `vpc_services` binding `HA` and switch `getContext` to `env.HA`, with `HA_URL` set to the internal origin.
4. Optional: limit `home.crunchypancake.com` to the phone with Cloudflare client certificates (mTLS plus a WAF rule on `cf.tls_client_auth.cert_verified`), once the phone app's client-certificate support is confirmed. Independently, set `http: use_x_forwarded_for` and `trusted_proxies` in HA so IP bans hit real client addresses rather than the tunnel.
