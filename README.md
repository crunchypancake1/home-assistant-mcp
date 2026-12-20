# Home Assistant MCP

An [MCP](https://modelcontextprotocol.io) server that exposes a Home
Assistant instance to a model, running on Cloudflare Workers. Point an MCP
client (Claude, etc.) at the deployed endpoint and it can read entity states,
call services, run scripts and automations and read history — and administer
the instance: author and debug automations, add integrations (core and HACS),
read logs and traces, tidy the registries, manage helpers, dashboards, updates
and apps, with an undo journal for configuration changes.

The server has three tools, `search`, `execute` and `execute_write`. The model writes a
JavaScript async arrow function and the server runs it in a sandboxed
[Dynamic Worker](https://developers.cloudflare.com/workers/runtime-apis/bindings/worker-loader/):
`search` against a `spec` object (services with their fields, entities, areas,
an inventory, the signatures of every `ha.*` function and workflow guides),
`execute` (read-only) and `execute_write` against a typed `ha` API. A whole
turn — resolve, call, read back, history — fits in one execution, and the Home
Assistant token never enters the sandbox.

Reads and writes are separate tools so the MCP client can auto-approve `search`
and `execute` and ask before every `execute_write`.

Entity arguments accept a friendly name as readily as an `entity_id`, and
results are scoped to the entities you exposed to your voice assistant.

## How it works

```
MCP client ─► MCP portal ─Bearer─► Worker /mcp (stateless MCP handler)
                                      │  tools: search, execute, execute_write
                                      ├─ buildSpec() ──► spec JSON embedded in the sandbox code
                                      ├─ ha.* host functions ◄─RPC─ Dynamic Worker sandbox (no outbound network)
                                      └─ EntityCatalog ─► HomeAssistantClient ─► HA REST API + /api/websocket
                                      ├─ HaSocket (one WebSocket per execute call, multiplexed)
                                      └─ Journal ─► D1 (undo log)
```

`EntityCatalog` joins entity states to their area and floor, narrows them to
the exposed set, resolves friendly names to entity IDs, and caches everything.
`HomeAssistantClient` underneath is a thin, cache-free wrapper around the HA
REST API. Areas, floors and hidden entities have no REST endpoint, so they
come from a single `/api/template` Jinja render.

`/mcp` requires `Authorization: Bearer <token>`, checked against the
`home-assistant-mcp-token` secret.

### Only what you exposed

`/api/states` on a real installation is a wall of firmware-update notices,
signal-strength sensors and diagnostic switches. So the server scopes itself
to the entities you picked in **Settings → Voice assistants → Expose**, read
over the WebSocket API (`homeassistant/expose_entity/list` — there is no REST
equivalent, and it requires a token belonging to an admin user).

If that list can't be read, the server falls back to Home Assistant's own
default-exposure rules — lights, switches, covers, climate, media players and
the handful of sensor device classes HA itself exposes by default — and says
so in `spec.exposure`. `spec.entities` lists every entity with an `exposed`
flag, so unexposed ones (automations, scripts, diagnostics) are one filter away.

### Caching

States are cached for 3 seconds and invalidated the moment a service call
changes something, config entries for 30 seconds, the integration index and
flow translations for an hour, and the area registry, the Expose list, the
service catalogue and the instance config for 10 minutes. Registry writes clear
the lot. The cache lives
per Worker isolate, so a burst of calls costs one request to Home Assistant.

### Read and write modes

Every function in the host-API manifest carries a `write` flag. `execute` builds
the host functions in read mode: each write function is replaced by one that
throws `<namespace>.<fn> changes Home Assistant; use execute_write.`, and since
the replacement sits in the function map handed to the sandbox, sandbox code
cannot reach a write function by its flat name either. The four escape hatches
stay usable behind a separate read guard (`assertReadAllowed` in
`src/ha/guard.ts`): `callService` only for services whose response is required
(HA `SupportsResponse.ONLY`) and with `returnResponse: true`, minus a small denylist of response-only services that act in the house (`assist_satellite.ask_question`, `ai_task.generate_image`), `request` for GET,
`ws`/`wsCollect` for an allowlist of read-only commands (`*/list`, `*/get`,
traces, recorder reads, logbook, ...), and `supervisor/api` for GET on the
read endpoints. `activate` is a write. The guard below still applies in
`execute_write`.

### Safety guard

`homeassistant.stop` and `homeassistant.restart` are blocked as service calls
(`ha.system.restart()` restarts after a passing `check_config`), `hassio`
services are limited to app start/stop/restart, and `update.install` must name
its entities and never targets Core, the Operating System or the Supervisor.
`ha.request()` only reaches `/api/` (not `/api/websocket` or `/api/hassio*`), is
GET-only under `/api/config`, `/api/states/*` and `/api/events/*`, and cannot
reach blocked services through the raw `/api/services/...` path. The raw
`ha.ws()` command refuses `auth/*`, `config/auth*`, `backup/restore|delete`,
`fire_event`, Core/OS updates and any Supervisor call outside a read-only list
plus app start/stop/restart/update. Automation and script configs are scanned
for denied services before they are saved.

### Undo journal

Writes to automations, scripts, scenes, blueprints, dashboards, helpers,
registries, assistant exposure and HACS downloads record their before and after
state in a D1 database (`JOURNAL`). `ha.changes.list()` shows them and
`ha.changes.revert(id)` restores the earlier state. Integration and entity
removal, restarts, updates and blueprint removal are recorded as not
revertible. Config-flow input (passwords) is never stored.

## Tools

| Tool | Description |
|---|---|
| `search` | Run code against `spec`: `services[domain][service]` (fields, selectors, targets), `entities`, `areas`, `inventory`, `docs` (signature of every `ha.*` function), `guides`, `ws`, `api`, `config`, `exposure` |
| `execute` | Read-only: run code against `ha` (`states`, `state`, `resolve`, `history`, `template`, `find`, `related`, `audit`, the read functions of every namespace). Functions that change Home Assistant throw and point to `execute_write`; `callService` only accepts services that return data, `request` is GET-only, `ws`/`wsCollect` only accept read-only commands |
| `execute_write` | The same `ha` API without the read restrictions: `callService`, `activate`, `request`, `ws`, `wsCollect` and every write function. `destructiveHint` is set so clients can require approval |

| Namespace | Purpose |
|---|---|
| `ha.automations`, `ha.scripts`, `ha.scenes` | list, get, save (validated, journaled), remove, enable/disable/trigger/run, traces, related |
| `ha.blueprints` | list, import from a URL, remove, expand into a config |
| `ha.dev` | validate, test conditions, run actions, watch triggers, check config, reload |
| `ha.integrations` | search, set up and reconfigure through config flows, reload, enable, disable, remove, diagnostics, log levels |
| `ha.hacs` | list, add, download, remove, releases |
| `ha.updates` | list, release notes, install, skip |
| `ha.logs` | error log, raw Supervisor logs, logbook, log levels |
| `ha.registry` | entities, devices, areas, floors, labels, categories; assistant exposure; orphans |
| `ha.helpers` | input_*, counter, timer, schedule, zone, person, tag and flow helpers |
| `ha.dashboards` | list, get, save, create, remove, resources |
| `ha.system` | info, health, repairs, restart, backups, recorder, statistics |
| `ha.apps` | list, info, logs, start, stop, restart, update |
| `ha.changes` | list, get, revert |

```js
// search: fields of the climate services
async () => Object.fromEntries(
  Object.entries(spec.services.climate).map(([n, s]) => [n, s.fields])
)

// execute: turn off every light upstairs and report what changed
async () => (await ha.callService("light", "turn_off", { area_id: "upstairs" })).changed

// execute: a service that returns data
async () => (await ha.callService("weather", "get_forecasts",
  { entity_id: "weather.home", type: "daily" }, { returnResponse: true })).response
```

Anything taking an entity accepts `"kitchen ceiling"` just as well as
`light.kitchen_ceiling`, and an ambiguous name throws with the candidates
rather than guessing.

## Setup

```bash
npm install
```

The undo journal is a D1 database declared in `wrangler.jsonc` by name;
`wrangler deploy` creates it if it does not exist, and the journal creates its
table on first use.

`HA_URL` is set in `wrangler.jsonc` under `vars` — point it at your own Home
Assistant instance before deploying. `HomeAssistantClient` and `HaSocket` reach
it through an injected fetcher (`src/ha/fetcher.ts`, the shape of a Workers
`Fetcher`); today `getContext` passes one backed by global `fetch`, and a
Workers VPC Service binding can replace it there once the binding exists: add
it to `wrangler.jsonc`, rerun `npm run types`, and pick `HA` in `HaEnv` and use it
in `getContext`.

The Worker answers on `ha-mcp.crunchypancake.com`, a custom domain, and that
is the only public hostname the MCP handler accepts (`localhost` and `127.0.0.1` are allowed for local development). `HA_ASSISTANT` is optional and
names the assistant whose Expose list to use; it defaults to `conversation`.

`HA_TOKEN` (a long-lived access token from HA, belonging to an **admin**
user so the Expose list is readable) is read from Cloudflare's
[Secrets Store](https://developers.cloudflare.com/secrets-store/), not a
plain Wrangler secret. Create it once per account and it's reusable across
Workers:

```bash
wrangler secrets-store secret create <store-id> \
  --name home-assistant-token --scopes workers --remote
```

`wrangler.jsonc` then binds it via `secrets_store_secrets`:

```jsonc
"secrets_store_secrets": [
  { "binding": "HA_TOKEN", "store_id": "<store-id>", "secret_name": "home-assistant-token" }
]
```

`MCP_AUTH_TOKEN` is the bearer token clients must present. Create it the same
way, with a long random value, under the name `home-assistant-mcp-token`, and
configure the MCP portal's upstream server (or any other client) to send it as
`Authorization: Bearer <token>`.

The sandbox needs the `LOADER` Worker Loader binding (`worker_loaders` in
`wrangler.jsonc`), which requires the Workers Paid plan.

After editing `wrangler.jsonc`, run `npm run types` to regenerate
`worker-configuration.d.ts`.

For local dev, create local-only secrets with the same names (omit
`--remote`) so `wrangler dev` has something to read.

## Development

```bash
npm run dev          # wrangler dev
npm test             # vitest run
npm run test:watch   # vitest watch mode
npm run typecheck    # tsc --noEmit
npm run types        # wrangler types
```

Tests inject a fake fetcher — including the WebSocket handshake — so no live
Home Assistant instance is required to run them.

## Deploy

```bash
npm run deploy   # wrangler deploy
```

Or connect this repository to a Cloudflare Worker for git-based deploys.
Either way, the `home-assistant-token` and `home-assistant-mcp-token` secrets
must exist in the account's Secrets Store — they are never stored in the repo.

## Stack

- [Cloudflare Workers](https://developers.cloudflare.com/workers/) + Worker Loader (Dynamic Workers)
- [Cloudflare Agents SDK](https://github.com/cloudflare/agents) (`agents/mcp/server`) and
  [`@cloudflare/codemode`](https://github.com/cloudflare/agents/tree/main/packages/codemode)
- [MCP TypeScript SDK](https://github.com/modelcontextprotocol/typescript-sdk) v2
- TypeScript, [Zod](https://zod.dev/) for tool input schemas, [Vitest](https://vitest.dev/)
