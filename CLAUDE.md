# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Commands

```bash
npm run dev        # local dev via wrangler dev
npm run deploy     # deploy to Cloudflare Workers
npm test           # run tests once (vitest)
npm run test:watch # vitest in watch mode
npm run typecheck  # tsc --noEmit
npm run types      # regenerate worker-configuration.d.ts from wrangler.jsonc
```

Run a single test file: `npx vitest run test/catalog.test.ts`

## Architecture

This is a **Cloudflare Workers MCP server** with three tools, `search`, `execute` and `execute_write`. The calling
model writes a JavaScript async arrow function; `search` runs it against a `spec` object
(services, entities, areas, ...); `execute` (read-only) and `execute_write` run it against an `ha` API (entity basics plus administration namespaces), all inside a
sandboxed Dynamic Worker (`@cloudflare/codemode`'s `DynamicWorkerExecutor`, `LOADER` binding, no
outbound network). The HA token never enters the sandbox: `ha.*` calls are RPC'd back to the host.
The MCP layer is stateless (`createMcpHandler` from `agents/mcp/server`, MCP SDK v2).

```
MCP client ─► MCP portal (Access) ─Bearer─► Worker /mcp (createMcpHandler, stateless)
                                              │  tools: search, execute (read), execute_write
                                              ├─ buildSpec()  ──► spec JSON embedded in sandbox code
                                              ├─ host fns (ha.*) ◄─RPC─ Dynamic Worker sandbox (LOADER, no outbound)
                                              ├─ Session (per execute): HaSocket (WebSocket) + Journal (D1)
                                              └─ EntityCatalog (module scope, per isolate) ─► HomeAssistantClient ─► HA
```

### Key components

- **`src/index.ts`** — Worker entry. Checks the bearer token on `/mcp`, then hands off to the handler. The handler accepts the hostnames `ha-mcp.crunchypancake.com` (custom domain) and `home.crunchypancake.com` (route).
- **`src/auth.ts`** — `isAuthorized`: compares SHA-256 digests of the presented and expected token.
- **`src/server.ts`** — `createServer()`: the `McpServer` with `search`/`execute`/`execute_write`, their descriptions
  (TS types of `spec` and `ha`, the namespace index with write functions marked, examples), the executor (60 s timeout), result
  truncation, and the per-call `Session` (closed in `finally`). `execute` is `readOnlyHint: true` and builds the host API in
  read mode; `execute_write` is `destructiveHint: true` and builds it in write mode; its description points to `execute` for types.
  The only module that imports `cloudflare:workers` and `@cloudflare/codemode`, so tests never load it.
- **`src/codemode/spec.ts`** — `buildSpec(catalog)`: services with fields/selectors/targets, all
  entities with an `exposed` flag, areas, `docs` (from the manifest), `guides`, `ws` catalog,
  `inventory` (config entries, automations/scripts/scenes), REST endpoints, config, exposure.
- **`src/codemode/guides.ts`** — `GUIDES` recipes and the `WS_COMMANDS` catalog shown in `spec`.
- **`src/codemode/host.ts`** — `createHostFns(catalog, client)`: the entity-basics functions
  (`states`, `state`, `resolve`, `callService`, `activate`, `history`, `template`, `request`).
- **`src/codemode/api/`** — the host-API manifest. Each namespace file exports
  `{ summary, fns: { name: { signature, doc, write, run(session, ...args) } } }`. `index.ts` derives
  from it, for a `mode` of `read` or `write` (`buildHostApi(session, mode)`), the flat sandbox functions (`automations_save`), the prelude that assembles
  `ha.automations.save`, `spec.docs` and the execute-description namespace index, so docs cannot
  drift from the code. `core.ts` holds the top-level fns (entity basics, `find`, `related`, `audit`,
  `ws`, `wsCollect`); `automations|scripts|scenes` share `config-items.ts` (config editor, validation,
  traces); `integrations.ts` + `flow.ts` normalise config/options/repair flows; `registry`, `helpers`,
  `dashboards`, `hacs`, `updates`, `logs`, `system`, `apps`, `blueprints`, `dev` map onto WebSocket
  and REST endpoints; `changes.ts` holds the revert dispatch; `audit.ts` builds the findings report.
- **`src/codemode/types.ts`** — the TypeScript declarations of `spec` and `ha` shown to the model.
- **`src/codemode/wrap.ts`** — embeds the spec around search code.
- **`src/journal.ts`** — undo log: `Journal` interface, `D1Journal` (binding `JOURNAL`, creates its
  `changes` table on first use) and `MemoryJournal` (used when the binding is absent and in tests).
- **`src/ha/context.ts`** — `getContext(env)`: one `{client, catalog}` per isolate, keyed by URL,
  assistant and token.
- **`src/ha/guard.ts`** — `assertAllowed` for services, raw requests and WebSocket commands. Denies
  `homeassistant.stop|restart`, `hassio.*` except `app_*`/`addon_*` start/stop/restart, `update.install`
  without explicit non-Core/OS/Supervisor entities, request paths outside `/api/`, `/api/websocket`,
  `/api/hassio*`, non-GET under `/api/config` and `/api/states/*` and `/api/events/*`, and the same
  services through `POST /api/services/...`. WebSocket denylist: `auth/*` (except `auth/current_user`),
  `config/auth*`, `backup/restore|delete`, `fire_event`, `hassio/update/*` except `addon`;
  `call_service` and `execute_script` are re-checked and `supervisor/api` is limited to read endpoints
  plus app start/stop/restart/update. `scanActions` walks automation/script configs for denied
  `action`/`service` strings (templated names cannot be checked). Runs inside `callService`, `request`,
  `ha.ws`/`wsCollect`, the config writers and `dev.runActions`.
  `assertReadAllowed` runs `assertAllowed` first (so always-blocked calls say "Blocked"), then is the additional read-mode check: `callService` only for response-only services (service
  catalogue `response.optional === false`, minus the `READ_DENIED_RESPONSE_SERVICES` denylist) with `returnResponse: true`, `request` GET only, `ws`/`wsCollect` only for
  an allowlist of read-only types (exact names plus `*/list` and `*/get`), `supervisor/api` only GET on `SUPERVISOR_GET`.
- **`src/ha/fetcher.ts`** — `HaFetcher` (`Pick<Fetcher, "fetch">`) and `globalFetcher`. `HomeAssistantClient` and
  `HaSocket` take one instead of calling global `fetch`; `getContext` chooses it, so switching to a Workers VPC
  Service binding (`env.HA`) means a `wrangler.jsonc` entry, `npm run types`, `HA` added to the `HaEnv` pick and one line in `getContext`.
  `HaEnv` is picked from the generated `Env`.
- **`src/ha/catalog.ts`** — `EntityCatalog`: the queryable view of the house. Joins states to areas
  and floors, narrows them to the exposed set, resolves friendly names to entity IDs, and owns every
  cache. Holds no Workers-runtime imports, so tests can exercise it directly.
- **`src/ha/ws.ts`** — `HaSocket`: one authenticated WebSocket, connected lazily, commands multiplexed
  by id (`command`), event subscriptions gathered for a few seconds (`collect`), `close()`.
- **`src/ha/session.ts`** — `createSession(env)`: `{client, catalog, ws, journal, core}` for one
  `execute` call; `buildSession` assembles one from parts (tests).
- **`src/ha/api.ts`** — `HomeAssistantClient`: thin, cache-free wrapper around the HA REST API plus
  `socket()` and `listExposedEntities`. Includes `getServices`, `getConfig`, `callService` (with
  `?return_response`) and `raw` (generic `/api/*`). Normalises errors into `HaApiError`.
- **`src/ha/format.ts`** — pure helpers (`domainOf`, `stateWithUnit`, durations, history summaries).
- **`src/types.ts`** — HA data types; `Env` comes from the generated `worker-configuration.d.ts`.

### Authentication

`/mcp` requires `Authorization: Bearer <token>`. The token is the `MCP_AUTH_TOKEN` Secrets Store
binding (secret `home-assistant-mcp-token`); a missing or wrong token gets `401` with
`WWW-Authenticate: Bearer`. The MCP portal's upstream server is configured with the same token.

### The exposed-entity set

`/api/states` on a real installation is hundreds of kilobytes of entities, most of them diagnostics
no one would ask about by voice. The tool surface is therefore scoped to the entities the user
exposed in **Settings → Voice assistants → Expose**.

That list is only reachable over the WebSocket API — `homeassistant/expose_entity/list`, which has no
REST equivalent and is `@require_admin`, so `HA_TOKEN` must belong to an admin user. The Worker opens
the socket with `fetch(url, { headers: { Upgrade: "websocket" } })`, runs HA's
`auth_required` → `auth` → `auth_ok` handshake, sends the one command and closes.

When that fails — non-admin token, socket refused, or the list comes back empty because the user has
never opened the Expose page — the catalog falls back to Home Assistant's *own* default-exposure
rules, mirrored in `catalog.ts` from `homeassistant/components/homeassistant/exposed_entities.py`
(`DEFAULT_EXPOSED_DOMAINS` plus the default-exposed `sensor`/`binary_sensor` device classes, minus
hidden entities). `Exposure.note` then explains the situation and `list_areas` surfaces it.

A query narrow enough to match no exposed entity (`domain: "automation"`, say) automatically widens
to the unexposed ones and says so, so a caller never has to retry with `include_unexposed`.

### Service-call targeting

`ha.callService` runs the payload through `EntityCatalog.resolveServiceData` before it reaches HA:

- **`target` is nested.** HA's YAML puts `entity_id` under `target:`, so models emit it that way, but
  `POST /api/services/...` reads the targeting keys off the top level and rejects the nested form. It
  is unwrapped.
- **`entity_id: "all"` is a literal.** HA resolves `all`/`none` itself; passing them through the name
  resolver would match some unrelated entity whose name contains "all".
- **Names, not IDs.** `entity_id` and `area_id` accept friendly names, room names and floor names, and
  are resolved to IDs; an unresolvable reference is reported with the offending string rather than
  being sent on.

Services that return data (`weather.get_forecasts`, `calendar.get_events`, ...) need
`{ returnResponse: true }`, which appends `?return_response` and yields `{ changed, response }`.

### Caching

`getContext` keeps one `EntityCatalog` per isolate, so its caches span requests. `EntityCatalog`
caches through a `Slot<T>` that holds the **in-flight promise** rather than the resolved value, so
concurrent handlers cannot all miss at once and stampede HA, and a rejected load is dropped
instead of pinning the failure for the TTL.

| Cache | TTL | Invalidated by |
|---|---|---|
| `/api/states` | 3 s | `invalidateStates()` after every service call and non-GET `request` |
| Registry (areas, floors, hidden) | 10 min | `invalidateAll()` |
| Expose list | 10 min | `invalidateAll()` |
| Services (`/api/services`) | 10 min | `invalidateAll()` |
| Config (`/api/config`) | 10 min | `invalidateAll()` |
| Config entries | 30 s | `invalidateAll()` |
| Integration index, flow translations | 1 h | `invalidateAll()` |

The Expose list is cached separately from the fallback so the fallback is always computed against
current states, not against whatever states were loaded when the Expose call last failed.

### Management API

- **Config writers** (`automations|scripts|scenes.save`) normalise legacy keys, run `validate_config`
  and throw HA's messages before anything is written, scan actions with `scanActions`, journal the
  prior config, POST to `/api/config/<domain>/config/<id>` and resolve the entity id from the entity
  registry (`unique_id` = config id).
- **Flows** (`integrations.setup|step|options|reconfigure`, `system.fixRepair`) return
  `{flowId, kind, type, step, fields, errors, description, url?}`; `step` probes config, options
  then repair endpoints unless `kind` is given. Flow input is never journaled.
- **Journal**: every writer records `{kind, target, action, before, after, summary, revertible}`;
  `changes.revert` dispatches on `kind` (`changes.ts`) and journals the revert itself.
- **Restart** only through `system.restart()`, which refuses when `check_config` is invalid.
- **Unverified payloads** (confirm against a live instance): `integration/descriptions`,
  `system_health/info`, device/area/floor/label/category registry fields, `recorder/*`,
  `logbook`, and the Supervisor `/addons` vs `/apps` endpoint naming (`supervisorApps` tries both).

### Jinja templates

Areas, floors, area membership and the hidden-entity set have no REST endpoint, so they come from one
`POST /api/template` render, cached for 10 minutes.

**Jinja2 has no list comprehensions.** `{{ [{"area_id": a} for a in areas()] }}` is a
`TemplateSyntaxError`, not a working template — build lists with `{% set ns = namespace(...) %}` and
a `{% for %}` loop instead. `test/ha-api.test.ts` asserts the template does not regress to a
comprehension.

### Runtime environment

- `HA_URL` is a `vars` entry in `wrangler.jsonc` (`https://home.crunchypancake.com`), reached through the global-`fetch` fetcher for now.
- `HA_TOKEN` is a Secrets Store binding (`secrets_store_secrets`), pointing at the
  `home-assistant-token` secret. It's an async binding — read via `await env.HA_TOKEN.get()` (in
  `getContext`), not a plain string like a `vars` entry. It must belong to an **admin**
  HA user for the Expose list to be readable.
- `MCP_AUTH_TOKEN` is a Secrets Store binding to `home-assistant-mcp-token`, same store.
- `LOADER` is a `worker_loaders` binding for the Dynamic Worker sandbox (Workers Paid plan).
- `JOURNAL` is a D1 binding (`home-assistant-mcp-journal`); `wrangler deploy` provisions the database by name if it does not exist.
  Create the database and put its id in `wrangler.jsonc`.
- `HA_ASSISTANT` is an optional `vars` entry naming the assistant whose Expose list to use; it
  defaults to `conversation` (the others are `cloud.alexa` and `cloud.google_assistant`).
- `worker-configuration.d.ts` is generated by `npm run types`; rerun it after editing `wrangler.jsonc`.
- Routes: the custom domain `ha-mcp.crunchypancake.com` and, until the portal is repointed, `home.crunchypancake.com/mcp` (zone `crunchypancake.com`). The Worker's own subrequests to
  `/api/*` on that same hostname fall through to Home Assistant, since the route is path-scoped.
- The MCP portal can apply its own Code Mode; connect without `?codemode=search_and_execute` to
  avoid nested sandboxes.

### Tests

Vitest with `environment: "node"`; `HomeAssistantClient` and `HaSocket` get a fake fetcher
(`fakeFetcher` in `test/fakes.ts`), so no live HA instance is needed. `test/ha-api.test.ts` drives the WebSocket handshake against a fake socket and
covers the REST wrapper, `test/catalog.test.ts` exercises filtering, exposure fallback, caching and
name resolution against a stub client, `test/host.test.ts` covers the `ha.*` functions,
`test/guard.test.ts` the deny/allow matrix (services, requests, WebSocket, `scanActions`, `assertReadAllowed`),
`test/read-mode.test.ts` the read-mode host API (snapshot of the `write: false` functions, write stubs, escape hatches),
`test/ws.test.ts` `HaSocket`, `test/journal.test.ts` the journals, `test/api/*.test.ts` the namespaces
against a stub `Session` (`test/fakes.ts`), `test/docs.test.ts` the manifest, `test/spec.test.ts` `buildSpec`, `test/auth.test.ts`
the bearer check and `test/format.test.ts` the pure helpers. The sandbox and MCP layer
(`src/server.ts`) need workerd and are not unit-tested.
