# Home Assistant MCP

An [MCP](https://modelcontextprotocol.io) server that exposes a Home
Assistant instance to a model, running on Cloudflare Workers. Point an MCP
client (Claude, etc.) at the deployed endpoint and it can read entity states,
call services, run scripts and automations, read history and send commands to
phones via the HA companion app — all against your own Home Assistant
instance.

The server has two tools, `search` and `execute`. The model writes a
JavaScript async arrow function and the server runs it in a sandboxed
[Dynamic Worker](https://developers.cloudflare.com/workers/runtime-apis/bindings/worker-loader/):
`search` against a `spec` object (services with their fields, entities, areas,
phone commands), `execute` against a typed `ha` API. A whole turn — resolve,
call, read back, history — fits in one execution, and the Home Assistant token
never enters the sandbox.

Entity arguments accept a friendly name as readily as an `entity_id`, and
results are scoped to the entities you exposed to your voice assistant.

## How it works

```
MCP client ─► MCP portal ─Bearer─► Worker /mcp (stateless MCP handler)
                                      │  tools: search, execute
                                      ├─ buildSpec() ──► spec JSON embedded in the sandbox code
                                      ├─ ha.* host functions ◄─RPC─ Dynamic Worker sandbox (no outbound network)
                                      └─ EntityCatalog ─► HomeAssistantClient ─► HA REST API + /api/websocket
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
changes something, while the area registry, the Expose list, the service
catalogue and the instance config are cached for 10 minutes. The cache lives
per Worker isolate, so a burst of calls costs one request to Home Assistant.

### Safety guard

`homeassistant.stop`, `homeassistant.restart` and the `hassio` domain are
blocked, `ha.request()` only reaches `/api/` (not `/api/websocket` or
`/api/hassio*`), is GET-only under `/api/config`, `/api/states/*` and `/api/events/*`, and
cannot reach blocked services through the raw `/api/services/...` path.

## Tools

| Tool | Description |
|---|---|
| `search` | Run code against `spec`: `services[domain][service]` (fields, selectors, targets), `entities`, `areas`, `phoneCommands`, `api`, `config`, `exposure` |
| `execute` | Run code against `ha`: `states`, `state`, `resolve`, `callService`, `activate`, `history`, `template`, `request`, `phoneCommand` |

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

`HA_URL` is set in `wrangler.jsonc` under `vars` — point it at your own Home
Assistant instance before deploying. `HA_ASSISTANT` is optional and names the
assistant whose Expose list to use; it defaults to `conversation`.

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

Tests mock `fetch` — including the WebSocket handshake — so no live Home
Assistant instance is required to run them.

## Deploy

```bash
npm run deploy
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
