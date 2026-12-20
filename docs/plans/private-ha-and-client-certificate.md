# Plan: private HA path for the Worker, then a client certificate on home.crunchypancake.com

Branch: `plan-private-ha-mtls` (this file is its only commit). The work it describes is done later, in fresh sessions and by hand. Each phase ends with a done-check, and the next phase does not start until that check passes.

## Goal

1. The Worker reaches Home Assistant privately, through the existing Cloudflare Tunnel, not through the public hostname.
2. After that, `home.crunchypancake.com` accepts only devices that present a client certificate the owner issued (the phone first). HA's own login stays in place behind it.

## Context (verified against the live account, 2026-12-20)

- Zone `crunchypancake.com` (`3eeef6476f88687a80362953c7d37bbf`) is on the **Free** plan. It has 3 WAF custom rules: `DK Only` (disabled), `Tor User` (enabled), `AI Crawl Control` (enabled). The Free plan allows 5 custom rules, and disabled rules count toward that limit, so 2 slots are free. The **Log** action is Enterprise-only, so a rule can't be tried in log mode here.
- mTLS is **already enabled** for `*.crunchypancake.com` (Cloudflare-managed CA hostname association). Today that only means Cloudflare asks for a certificate during the TLS handshake. Nothing enforces it, because no rule checks `cf.tls_client_auth.*`.
- One client certificate already exists. It is issued by the Cloudflare Managed CA, `active`, with common name `Cloudflare`, id `ab87c607-da10-44c8-bab9-47221e494d08`, and it expires 2034-02-20. Who holds it is unknown (open question 1).
- Tunnel `Home Network` (`9e35418e-b4db-4925-a652-3869c4f5c964`) has WARP routing on and a private route for `192.168.8.0/24`. Its public ingress:
  - `home.crunchypancake.com` → `http://192.168.8.196:8123` (Home Assistant)
  - `music.crunchypancake.com` → `http://192.168.8.209:4533`
  - `bitwarden.crunchypancake.com` → `http://192.168.8.196:7277`
  - `photos.crunchypancake.com` → `http://192.168.8.209:2283`
  
  This plan changes only `home`. The other three are out of scope and stay as they are.
- VPC Services: only `f1-postgres` exists (tcp, `mediaserver.lan:7005`, same tunnel), so the account has Workers VPC.
- The Worker `home-assistant-mcp` answers only on the custom domain `ha-mcp.crunchypancake.com`, which is in the same zone. `HA_URL` is `https://home.crunchypancake.com`. `getContext` (`src/ha/context.ts`) passes `globalFetcher` (`src/ha/fetcher.ts`) to `HomeAssistantClient`, which passes it on to `HaSocket` (`src/ha/ws.ts`). `HaSocket` opens the WebSocket with `fetcher.fetch(origin + "/api/websocket", { headers: { Upgrade: "websocket" } })` and reads `res.webSocket`. A push to `master` deploys automatically (Cloudflare Workers Builds).
- The installed wrangler schema (`4.171.1`) has `vpc_services: [{ binding, service_id, remote? }]` and `vpc_networks: [{ binding, tunnel_id | network_id, remote? }]`.

## Correction to the brief: the WAF rule probably would not block the Worker

The brief says that once HA's public hostname needs a client certificate, the Worker can only reach HA over the private path. Cloudflare's docs say otherwise for this setup:

> WAF custom rules and WAF managed rules on the target hostname are not evaluated for same-zone subrequests. (Workers → Custom Domains → "Security evaluation of same-zone subrequests")

The Worker runs on a custom domain in `crunchypancake.com` and calls `home.crunchypancake.com` in that same zone. Its subrequests would therefore most likely skip the mTLS rule and keep working over the public hostname. The second half of the brief's claim is still true: the Workers mTLS binding can't present a certificate to a proxied zone (it returns 520).

Consequences for this plan:

- The private path is **not** a hard technical prerequisite for the lockdown. It is still the recommended design, for three reasons:
  - It takes the admin HA token and all Worker traffic off the public edge.
  - It doesn't depend on a WAF exemption that Cloudflare's docs tell you not to rely on.
  - It survives any later move of the Worker to another zone.
- This makes the Phase 1 fallback cheap and clean (see 1.6). Phase 4.6 tests the same-zone behaviour empirically either way.

## Rules for every implementing session

- Change live Cloudflare, Home Assistant, portal or phone configuration only in the steps marked **Owner**, or in steps marked **Session (live)** after the owner explicitly approves that step in that session.
- No comments in code. Keep it self-documenting.
- No workarounds. If a step can't be done as written, stop and report.
- If any access fails (wrangler auth, Cloudflare MCP permission, git push, GitHub API, npm, a blocked host), stop and flag it. Don't route around it.
- Prefer the Cloudflare MCP connector over raw API or CLI calls wherever it covers the step.
- For code changes: `npm ci`, then `npm run typecheck` and `npm test` must pass before a PR is opened and after every fix. Keep `CLAUDE.md` and `README.md` accurate.

## Who does what

| Step | Owner only | Implementing session |
|---|---|---|
| Grant roles: Connectivity Directory Admin to whoever runs Phase 1; Connectivity Directory Bind to the Workers Builds token | yes | |
| Create the `home-assistant` VPC Service (1.2) | yes, or a session with Connectivity Directory Admin through the Cloudflare MCP, after approval | |
| Deploy and delete the throwaway probe Worker (1.3–1.5) | yes (wrangler on the owner's machine) | writes the probe files into the session scratchpad |
| Phase 2 code, tests, docs, PR | review and merge | yes |
| Phase 2 post-deploy checks | | yes (through the MCP tools) |
| Phase 3 tests on the phone | yes | prepares the checklist |
| Create client certificates, install on devices (4.2–4.3) | yes (private keys never enter a session) | |
| WAF rule (4.4–4.6) | yes, or a session through the Cloudflare MCP after approval | drafts the exact expression |
| HA `configuration.yaml` edits and restart (Phase 5) | yes | reviews the YAML |
| Final verification (Phase 6) | phone and laptop checks | MCP and Cloudflare checks |

## Order that avoids downtime

1. Phase 1 creates a VPC Service and a throwaway Worker. Production doesn't change.
2. Phase 2 switches the Worker. Before merging, run Phase 2's pre-merge check: the Workers Builds token can bind the VPC Service. If the deploy fails, the previous version keeps serving. If the new version misbehaves, roll back (2.7). The phone app is unaffected because nothing about `home.crunchypancake.com` changes.
3. Wait at least 3 days of normal use on the VPC path. Phase 4 doesn't start before then.
4. Phase 3 runs with the WAF rule absent, so the phone keeps working whether or not the certificate setup does.
5. Phase 4 enables enforcement in an owner-chosen window, with the phone on mobile data. Disabling the rule undoes it within seconds.
6. Phase 5 runs last, on its own, with LAN access to HA as the safety net.

## Phase 1: prove the VPC path (no production change)

The Expose list, `ha.ws`/`wsCollect`, traces, registries and most namespaces depend on HA's WebSocket. Cloudflare documents `fetch()` on VPC bindings, but not WebSocket upgrades. One indirect sign that upgrades are supported: the Workers VPC troubleshooting table lists an `http_upgrade_failed` error code. That is not proof, so this phase tests it.

### 1.1 Prerequisites (Owner)

The account member who runs 1.2–1.5 needs **Connectivity Directory Admin**. That role is needed to create a VPC Service and, separately, for a `vpc_networks` binding on a `tunnel_id`. If they don't have it, stop and grant it. Don't use a broader token instead.

### 1.2 Create the VPC Service

Owner, or a session with approval through the Cloudflare MCP (`POST /accounts/{account_id}/connectivity/directory/services`). Use this body:

```json
{
  "type": "http",
  "name": "home-assistant",
  "http_port": 8123,
  "host": {
    "ipv4": "192.168.8.196",
    "network": { "tunnel_id": "9e35418e-b4db-4925-a652-3869c4f5c964" }
  }
}
```

Only `http_port` is given, so the service accepts only the `http` scheme. That matches the tunnel ingress, which is plain HTTP to `:8123` on the LAN. The traffic is still encrypted between Cloudflare and `cloudflared`.

To verify, `GET .../connectivity/directory/services` shows `home-assistant` with `type: http`, `http_port: 8123`, the IPv4 address and the tunnel id. Record its `service_id`.

### 1.3 Write the probe Worker

The session writes it into its scratchpad, outside the repo; it is never committed. The probe has no route, no `workers.dev` URL and no secrets. It runs from a cron trigger and only logs.

To avoid touching HA's login-failure counter, it makes no unauthenticated calls to `/api/*`. HA counts an unauthenticated request to `/api/` as a failed login, and with `ip_ban_enabled` that could ban the tunnel's address. It requests `/manifest.json`, which is public, and opens the WebSocket only until HA's first message (`auth_required`) arrives. It never sends `auth`.

`wrangler.jsonc`:

```jsonc
{
  "name": "ha-vpc-probe",
  "main": "probe.ts",
  "compatibility_date": "2026-06-11",
  "workers_dev": false,
  "triggers": { "crons": ["* * * * *"] },
  "vpc_services": [{ "binding": "HA_SVC", "service_id": "<service_id from 1.2>" }],
  "vpc_networks": [{ "binding": "HA_NET", "tunnel_id": "9e35418e-b4db-4925-a652-3869c4f5c964" }],
  "observability": { "logs": { "enabled": true } }
}
```

`probe.ts`:

```ts
interface ProbeEnv {
  HA_SVC: Fetcher;
  HA_NET: Fetcher;
}

const ORIGIN = "http://192.168.8.196:8123";
const FIRST_MESSAGE_TIMEOUT_MS = 5_000;

function firstMessage(ws: WebSocket): Promise<string> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve("timeout"), FIRST_MESSAGE_TIMEOUT_MS);
    ws.addEventListener("message", (event) => {
      clearTimeout(timer);
      resolve(String(event.data));
    });
  });
}

async function probe(name: string, fetcher: Fetcher) {
  try {
    const rest = await fetcher.fetch(`${ORIGIN}/manifest.json`);
    const upgrade = await fetcher.fetch(`${ORIGIN}/api/websocket`, { headers: { Upgrade: "websocket" } });
    const ws = upgrade.webSocket;
    if (!ws) return { name, rest: rest.status, upgrade: upgrade.status };
    ws.accept();
    const first = await firstMessage(ws);
    ws.close(1000, "probe");
    return { name, rest: rest.status, upgrade: upgrade.status, first };
  } catch (error) {
    return { name, error: String(error) };
  }
}

export default {
  async scheduled(_controller: ScheduledController, env: ProbeEnv) {
    const results = [await probe("vpc_service", env.HA_SVC), await probe("vpc_network", env.HA_NET)];
    console.log(JSON.stringify(results));
  },
};
```

### 1.4 Run it (Owner)

Run these from the probe directory:

1. `npx wrangler deploy`
2. `npx wrangler tail ha-vpc-probe` and wait up to 2 minutes for one log line.

A deploy failure about permissions means 1.1 is incomplete. Stop and fix the role.

### 1.5 Remove it (Owner)

Run `npx wrangler delete ha-vpc-probe` straight after reading the result. Keep the `home-assistant` VPC Service; Phase 2 uses it.

### 1.6 Done-check and decision

Success is `rest: 200`, `upgrade: 101`, and `first` containing `"type":"auth_required"`. Use whichever binding gives that result:

- **Both bindings pass:** use the VPC Service. It is scoped to one host and port, while a VPC Network binding can reach the whole `192.168.8.0/24` route, including Bitwarden. Phase 2 below is written for this case.
- **Only the VPC Network passes:** Phase 2 uses `vpc_networks` with `tunnel_id` instead, and the binding is still named `HA`. The cost is that the Worker can reach every host behind the tunnel; a bug or prompt-injected `ha.request` still can't, because `request` only takes `/api/*` paths on `HA_URL`. Delete the unused `home-assistant` VPC Service.
- **Neither passes** (the REST probe works but the upgrade fails): don't build a REST-only mode. The Expose list and most namespaces would break. Recommended fallback: **keep the public `HA_URL` and go ahead with Phases 3–5 anyway**. Same-zone subrequests skip the WAF rule (see the correction above), and Phase 4.6 proves it before enforcement stays on. The costs:
  - HA traffic and the admin token keep crossing the public edge (TLS-protected).
  - Correct behaviour depends on documented same-zone semantics that Cloudflare tells you not to rely on for protection. Here we rely on them for an exemption, which fails safe (the MCP server breaks, HA does not open up).
  - The Worker must stay in the `crunchypancake.com` zone.

  Re-run Phase 1 when Cloudflare documents WebSocket support on VPC bindings. Delete the VPC Service.
- **Neither passes, and Phase 4.6 also shows the WAF blocking the Worker:** the owner must choose:
  - **(a)** Lock down without the MCP server. Turn it off, at the cost of the whole MCP integration.
  - **(b)** Exempt the Worker in the rule with `cf.worker.upstream_zone eq "crunchypancake.com"`. Only this account's Workers in this zone match it, so it is not spoofable from outside. But it is exactly the kind of rule the docs warn about, and any future Worker in the zone gets the same pass.
  - **(c)** Skip the lockdown and keep today's public hostname behind HA auth only.

  Recommendation: (b), because (a) loses the product and (c) loses the goal.

## Phase 2: switch the Worker to the private path

Code PR, in a fresh session, branch `private-ha-vpc`.

### 2.1 Pre-merge check (Owner)

The Workers Builds API token for `home-assistant-mcp` (Worker → Settings → Build) needs **Connectivity Directory Bind**. Without it the automatic deploy fails. That causes no downtime, but nothing ships. Add the permission before merging. The session can't see or change this token; if it is unclear, the session stops and asks.

### 2.2 `wrangler.jsonc`

- Add `"vpc_services": [{ "binding": "HA", "service_id": "<service_id from 1.2>", "remote": true }]`. With `remote: true`, `npm run dev` reaches HA through the tunnel as well, so there is no separate local path to maintain.
- Change `vars.HA_URL` to `"http://192.168.8.196:8123"`.

The VPC Service decides the target host and port. The URL only sets the HTTP `Host` header. Using the LAN origin keeps that header identical to what HA sees from LAN clients, and keeps `HA_URL` an honest description of where requests go. HA doesn't validate `Host` and doesn't check `Origin` on `/api/websocket`, so neither `trusted_proxies` nor any HA setting needs to change for this. Phase 2.6 confirms this.

### 2.3 Regenerate types

Run `npm run types`. `Env` gains `HA: Fetcher` (check the exact generated type, and stop if it is not a `fetch`-compatible `Fetcher`).

### 2.4 `src/ha/context.ts`

`HaEnv` becomes `Pick<Env, "HA" | "HA_URL" | "HA_TOKEN"> & { HA_ASSISTANT?: string }`. `getContext` passes `env.HA` as the fetcher. While touching the file, remove its one comment:

```ts
export type HaEnv = Pick<Env, "HA" | "HA_URL" | "HA_TOKEN"> & { HA_ASSISTANT?: string };

let current: { key: string; context: HaContext } | null = null;

export async function getContext(env: HaEnv): Promise<HaContext> {
  const token = await env.HA_TOKEN.get();
  const assistant = env.HA_ASSISTANT?.trim() || DEFAULT_ASSISTANT;
  const key = `${env.HA_URL}\n${assistant}\n${token}`;
  if (current?.key === key) return current.context;
  const client = new HomeAssistantClient(env.HA_URL, token, env.HA);
  const context = { client, catalog: new EntityCatalog(client, assistant) };
  current = { key, context };
  return context;
}
```

### 2.5 Clean up the old path and update docs

- `src/ha/fetcher.ts` keeps only `export type HaFetcher = Pick<Fetcher, "fetch">;`. `globalFetcher` is removed, because nothing in `src` or `test` uses it after this change. Tests keep `fakeFetcher` (`test/fakes.ts`) unchanged.
- `CLAUDE.md`:
  - The `fetcher.ts` bullet.
  - "Runtime environment": `HA_URL` is the LAN origin, reached through the `HA` VPC Service binding (`home-assistant`, tunnel `Home Network`). Add `HA` to the bindings list.
  - The architecture diagram: `HomeAssistantClient ─► env.HA (VPC Service) ─► Tunnel ─► HA`.
  - The hostname note: the Worker no longer uses `home.crunchypancake.com`.
- `README.md`: the setup paragraph that currently describes the global-`fetch` fetcher and the future VPC binding. Describe creating the VPC Service (the 1.2 body), the binding, `remote: true` for dev, and the roles.

### 2.6 Rollout

Rollout is automatic on merge. Right after the deploy, the session runs these checks through the MCP tools:

1. `search` returns `spec.inventory` (REST and template).
2. `execute` with `async () => (await ha.ws({ type: "homeassistant/expose_entity/list" }))` returns the list, which exercises the WebSocket and the admin token.
3. `execute` with `ha.states()` returns states.
4. One `execute_write` that is harmless and journaled, chosen by the owner. For example, toggle a test helper and then `changes.revert` it.

Then check, in the dashboard or through the Cloudflare MCP, that the VPC Service's **Metrics** tab shows successful connections at the time of the checks.

Done-check: all four calls succeed and VPC Service metrics show the connections.

### 2.7 Rollback

Workers & Pages → `home-assistant-mcp` → Deployments → roll back to the previous version. That version carries its own bindings and the public `HA_URL`, so it works immediately. Then revert the PR on `master` so the next push doesn't redeploy the broken version. Rollback to the public path stays possible until Phase 4 is enforced. After that it still works for the reason in the correction, but don't plan on it.

## Phase 3: go/no-go — does the Companion app work with a client certificate?

### 3.1 What sources say

The session read GitHub and searched the web. `companion.home-assistant.io` and `medium.com` were **unreachable from the planning session (DNS failure)**, so the official docs page was not read directly. The owner should open <https://companion.home-assistant.io/docs/getting_started/> before Phase 4.

- **Android: supported.** A search excerpt of the official Companion docs says the app asks for a certificate when the server requires TLS client authentication. The certificate must be installed in Android settings as a **"VPN & app user certificate"**. A community report (Android 16, HA 2026.6.5, behind Caddy mTLS) says the app needed "Retry now" twice before connecting. Wear OS and widgets: no source found, so this is unverified.
- **iOS: supported since the 2026.4.x line, later than Android.**
  - The release notes for 2026.4.1 list "Improved mTLS certificates compatibility".
  - Third-party guides call it a Labs/experimental feature in April 2026. One December 2026 write-up says it stopped being experimental in 2026.8 and works over mobile data with notifications and Apple Watch actions on 2026.12. That is a single source and unverified.
  - The certificate must be **imported inside the app** as a `.p12`. A configuration profile only covers Safari.
  - Reported caveats:
    - An RSA client key made the WebSocket fail with `OSStatus -9800`, and ECDSA worked (community report).
    - Notification **media attachments** fail with "requires a client certificate" on iPhone and Apple Watch: [iOS #6256](https://github.com/home-assistant/iOS/issues/6256), reported on 2026.10.3. It is linked to PR #6343, but whether that shipped was not confirmed.
    - Widgets were reported failing under mTLS (#4568, not read).
- **Notifications in general are not affected by the WAF rule.** HA sends push notifications outbound through the push relay to APNs/FCM. Only things the phone fetches back from HA, such as attachment images and camera snapshots, pass through `home.crunchypancake.com`.
- **Location and sensor updates** are `POST /api/webhook/<id>` from the phone itself, so they carry the certificate if the app presents it on every request.

### 3.2 Certificate for the test (Owner)

Create the key on the owner's computer, never in a session, and never let Cloudflare generate it. The key type is ECDSA P-256, because of the iOS RSA report and because Android accepts it. The common name labels the device.

```sh
openssl ecparam -name prime256v1 -genkey -noout -out phone.key
openssl req -new -key phone.key -out phone.csr -subj "/CN=owner-phone"
```

In the dashboard, go to SSL/TLS → Client Certificates → Create Certificate. Choose "Use my private key and CSR", paste `phone.csr`, and set **validity 2 years**. Save the returned certificate as `phone.pem`. Then build the `.p12` with a strong password:

```sh
openssl pkcs12 -export -inkey phone.key -in phone.pem -name owner-phone -out phone.p12
```

If iOS refuses to import it, regenerate it with `-legacy` added. That changes only the PKCS#12 encryption, not the key. Move the `.p12` to the phone over a private channel (AirDrop, or a USB cable). Delete `phone.key` and `phone.p12` from the computer once Phase 4 is done, or store them in Bitwarden as attachments for rotation.

### 3.3 Install on the phone (Owner)

- **Android:** Settings → Security → Encryption & credentials → Install a certificate → VPN & app user certificate. Then open the Companion app, which should ask for the certificate.
- **iOS:** Companion app → Settings → the server → Client certificate (the label varies by version, and it was under Labs in older builds) → import `phone.p12`. Update the app to the current App Store version first.

### 3.4 Gate test (Owner, phone on mobile data, Wi-Fi off)

The WAF rule doesn't exist yet, so this only shows that the app *presents* the certificate. To see that, create the Phase 4 rule **scoped to a probe path**. It blocks only `/mtls-probe` and nothing real:

```
(http.host eq "home.crunchypancake.com" and http.request.uri.path eq "/mtls-probe" and not cf.tls_client_auth.cert_verified)
```

This uses the 4th of the 5 custom-rule slots. Phase 4 later edits this same rule rather than adding a new one.

1. Safari or Chrome on the phone, without the certificate: `https://home.crunchypancake.com/mtls-probe` is blocked (403). Proof the rule works.
2. With the certificate, run the full checklist after Phase 4.5 makes it enforcing. Until then the gate is the platform evidence in 3.1 plus a successful certificate import.

The real go/no-go is Phase 4.5, done with a one-tap undo.

**Go** if the platform is Android, or iOS on 2026.8 or later with the certificate imported in-app. **No-go** if the import isn't offered, or if Phase 4.5 fails on the WebSocket or the frontend.

### 3.5 If no-go

Recommended alternative: **Cloudflare Access with the WARP client**, on the Zero Trust free plan (up to 50 users). The Access application `home.crunchypancake.com` gets a policy requiring Gateway (WARP) plus the owner's identity. WARP on the phone routes HA traffic through Cloudflare; WARP routing is already enabled on this tunnel. HA's own login stays.

- Costs: an always-on VPN profile on the phone (WARP), which the owner wanted to avoid, and one more agent on the device.
- Gains: identity-bound and revocable per device, and it works with any app behaviour.

Not recommended: matching the Companion app's `User-Agent` (spoofable, and inconsistent on iOS), or enabling the existing `DK Only` rule as the only control (it narrows the audience, it doesn't authenticate). `DK Only` may still be enabled *in addition*; see open question 4.

## Phase 4: lock down `home.crunchypancake.com`

### 4.1 Find every non-phone caller first (session, read-only)

Use the Cloudflare MCP (GraphQL `httpRequestsAdaptiveGroups` on the zone, filter `clientRequestHTTPHost = "home.crunchypancake.com"`, last 7 days, or as far back as the Free plan retains) and group by `clientRequestPath` prefix, `userAgent` and `clientAsn`. If the session lacks the Analytics read permission, stop and flag it.

Expected callers and how each is handled:

| Caller | Path(s) | Handling |
|---|---|---|
| Companion app (phone) | `/api/websocket`, `/api/webhook/<id>`, `/auth/*`, `/api/*`, frontend assets | presents the certificate |
| Browser on a laptop | everything | gets its own certificate (4.3), or uses HA on the LAN |
| MCP Worker | none after Phase 2 | private path |
| OAuth flows when adding an integration (`my.home-assistant.io` redirect to `/auth/external/callback`) | `/auth/external/callback` | the redirect lands in the browser of the device doing the setup, so do setups from a device with a certificate or on the LAN; no exemption |
| Alexa / Google Assistant | depends: through Nabu Casa it is outbound and unaffected; a manual skill/action calls `/api/alexa/*` or `/api/google_assistant` | open question 2; exempt only the exact path if manual |
| Third-party webhooks (IFTTT, Withings, Netatmo, …) | `/api/webhook/<id>` | open question 3; exempt only the exact webhook ids, never the `/api/webhook/` prefix, because the phone's own webhooks live there too |

Done-check: the owner confirms the caller list. Every non-phone caller either goes away or has an exact-path exemption written into 4.4.

### 4.2 Retire the unknown certificate (Owner)

If open question 1 shows the existing `CN=Cloudflare` certificate is unused, revoke it (SSL/TLS → Client Certificates → the certificate → Revoke). Otherwise it remains a valid key to HA for 8 more years. The fingerprint allowlist in 4.4 excludes it anyway, but revoking it is the clean state.

### 4.3 One certificate per device (Owner)

Repeat 3.2 for each further device that must reach HA from outside the LAN (for example `CN=owner-laptop`), and install it in the OS keychain or the browser's certificate store. Record each certificate's SHA-256 fingerprint; the dashboard shows it on the certificate's page. You can also compute it from the certificate file:

```sh
openssl x509 -in phone.pem -noout -fingerprint -sha256 | cut -d= -f2 | tr -d : | tr 'A-F' 'a-f'
```

### 4.4 The rule

Edit the probe rule from 3.4 in place, name it `HA client certificate`, action **Block**, and place it first. The expression:

```
(http.host eq "home.crunchypancake.com"
 and not (cf.tls_client_auth.cert_verified
          and not cf.tls_client_auth.cert_revoked
          and cf.tls_client_auth.cert_fingerprint_sha256 in {"<phone fingerprint>" "<laptop fingerprint>"}))
```

- `cert_verified` means the certificate was issued by this account's CA. The fingerprint set pins it to *these* devices, because mTLS is enabled for `*.crunchypancake.com` and any other certificate from this CA would otherwise also pass. `cert_revoked` covers revocation before the set is edited.
- Exemptions from 4.1, if any, are added as `and not http.request.uri.path in {"/api/webhook/<exact id>"}` inside the outer parentheses. No exemptions are planned unless open questions 2–3 require them.
- It stays one rule, so 4 of 5 Free-plan slots are used.
- Save it **disabled**, using "Save as Draft" or deploying it with the rule toggled off.

### 4.5 Enforcement window (Owner, phone on mobile data)

Enable the rule, then work through this checklist within about 20 minutes:

1. Phone app: cold start, dashboard loads, state updates live (WebSocket), a toggle works, and the camera stream if used.
2. History and logbook open.
3. Location and sensor update: change the battery sensor or force a location update, then see it in HA.
4. Notification with an image: `notify.mobile_app_<phone>` with `data.image`. Known to fail on iOS per #6256 → see 4.7.
5. A watch, widget and CarPlay, if used.
6. Laptop browser with its certificate: frontend works. Without the certificate, or from a private window: 403.
7. Security → Events, filtered on the host and this rule: every blocked request is accounted for. No phone requests appear there.

If anything in steps 1–3 or 6 fails, disable the rule immediately, and the app is back. Then go to 3.5.

### 4.6 MCP still works

Repeat 2.6 checks 1–3 while the rule is on. If Phase 2 shipped, this confirms nothing still depends on the public path. If Phase 1 ended in the "keep public `HA_URL`" fallback, this is the empirical test of same-zone WAF behaviour. If it fails, disable the rule and take the owner decision in 1.6.

Done-check for Phase 4: the 4.5 checklist passes (with step 4's iOS caveat accepted or fixed), 4.6 passes, and the rule stays enabled for 24 hours without unexplained Security Events.

### 4.7 Known iOS caveat

If image attachments fail (step 4), accept it until #6256's fix ships. Don't exempt `/api/` paths for it: attachment URLs are authenticated HA endpoints, and exempting them reopens the hostname. Text notifications are unaffected.

### 4.8 Rotation and loss

- **Lifetime:** 2 years. Put a calendar reminder 1 month before expiry.
- **Rotation:** create a new certificate (3.2) → install it → add its fingerprint to the set → test → remove the old fingerprint → revoke the old certificate.
- **Lost or stolen phone, do all three:**
  1. SSL/TLS → Client Certificates → revoke `owner-phone`.
  2. Remove its fingerprint from the rule.
  3. In HA, Profile → Security → delete the phone's refresh token, and under Settings → Devices delete the `mobile_app` device, which kills its webhooks.

  Steps 1–2 close the network door; step 3 removes the HA session the phone held.

## Phase 5: HA reverse-proxy settings and IP bans (Owner)

The earlier plan said IP bans hit the tunnel's address. **That is unverified and probably wrong.** Cloudflare adds `X-Forwarded-For` to requests through the tunnel, and HA answers `400 Bad Request` to any request carrying that header unless `use_x_forwarded_for` is on and the sender is in `trusted_proxies`. The phone app works today, so the `http:` block is most likely already configured. This phase therefore starts by reading the current configuration rather than adding settings.

### 5.1 Read the current block

Open `configuration.yaml` (or the package it lives in) and copy the `http:` block into the session for review. The session can't read it through the API.

### 5.2 Target block

```yaml
http:
  use_x_forwarded_for: true
  trusted_proxies:
    - <exact address cloudflared connects from>
  ip_ban_enabled: true
  login_attempts_threshold: 5
```

`<exact address>` is where `cloudflared` runs as HA sees it:

- `127.0.0.1` and `::1` if it runs on the HA host itself;
- `172.30.33.0/24` if it is the Cloudflared add-on on HA OS;
- the LAN IP of the machine running it otherwise.

Find it from the existing `trusted_proxies` entry. If that entry is broad, such as `192.168.8.0/24` or `0.0.0.0/0`, narrow it to the single address. A broad entry lets any LAN device forge `X-Forwarded-For` and dodge bans.

### 5.3 Lock-out risks and the safety net

- A wrong `trusted_proxies` value turns every tunnel request into `400`, which locks out the phone app and, before Phase 2 ships, the MCP server.
- With `ip_ban_enabled`, five failed logins from one real client IP ban it until `ip_bans.yaml` is edited.
- Always change this from the LAN, keeping a LAN browser session open. If you're locked out, remove the offending line or entry from `ip_bans.yaml` and/or revert the `http:` block over SSH or the File editor, then restart.
- The Worker on the VPC path presents a valid token and never fails a login. The Phase 1 probe was written to avoid failed logins.

### 5.4 Apply

Run Developer Tools → YAML → Check configuration, then restart HA. The MCP's `system.restart()` also refuses when `check_config` is invalid; use either.

### 5.5 Done-check

- The phone app works over mobile data.
- A deliberately wrong password from a laptop with a certificate (not on the LAN) shows a persistent notification in HA. It names the laptop's *public* IP, not the tunnel's address.
- Remove that IP from `ip_bans.yaml` if it reached the threshold.

## Phase 6: final verification and end state

### 6.1 Checklist

- [ ] `home.crunchypancake.com` from a device without a certificate: 403 from Cloudflare.
- [ ] The same from the phone and from the laptop with their certificates: HA works, including live updates.
- [ ] MCP `search`, `execute` (including the Expose list) and `execute_write` work. VPC Service metrics show the traffic.
- [ ] `HA_URL` in the deployed Worker is `http://192.168.8.196:8123`. `src` has no reference to `home.crunchypancake.com` except the docs that describe it.
- [ ] Client Certificates lists only the per-device certificates. The old `CN=Cloudflare` certificate is revoked, or its owner is known.
- [ ] The rule's fingerprint set equals that list.
- [ ] HA `trusted_proxies` is one exact address. The failed-login notification shows real client IPs.
- [ ] Calendar reminder for certificate expiry exists.
- [ ] The throwaway `ha-vpc-probe` Worker no longer exists (`GET /accounts/{id}/workers/scripts` doesn't list it).

### 6.2 End state

```
                        Internet
                           │
  ┌────────────────────────┼──────────────────────────────────────────┐
  │ Cloudflare edge        │                                          │
  │                        │                                          │
  │  mcp.crunchypancake.com          MCP portal (portal Access/OAuth: owner's identity)
  │        │ Bearer MCP_AUTH_TOKEN
  │        ▼
  │  ha-mcp.crunchypancake.com       Worker home-assistant-mcp (SHA-256 bearer check, host allowlist,
  │        │                         read/write tool split, sandbox, guard, journal)
  │        │ env.HA (VPC Service "home-assistant", no public hop)
  │        │
  │  home.crunchypancake.com         WAF: client cert verified + not revoked + fingerprint ∈ {phone, laptop}
  │        │                         (phone app, laptop browser only)
  └────────┼───────────────┬──────────────────────────────────────────┘
           │               │
           ▼               ▼
        Tunnel "Home Network" (cloudflared, outbound-only from the LAN)
                           │
                           ▼
        Home Assistant 192.168.8.196:8123  — HA login/token, IP bans on real client IPs,
                                             trusted_proxies = cloudflared only
        (LAN devices reach it directly on Wi-Fi)
```

Public hostnames involved: **three, the minimum for this design**:

- `mcp.crunchypancake.com`: the portal clients connect to.
- `ha-mcp.crunchypancake.com`: the portal needs a public upstream URL, and there is no private portal-to-Worker binding.
- `home.crunchypancake.com`: the phone needs it off-LAN without a VPN.

No new hostname is added: the probe has none, and the VPC Service is private. `music`, `bitwarden` and `photos` are outside this plan and unchanged. Each is its own public surface, and Bitwarden is worth the same treatment later.

## Open questions for the owner

1. Who holds the existing client certificate `CN=Cloudflare` (expires 2034)? If no one, revoke it in 4.2.
2. Is Alexa or Google Assistant connected through Nabu Casa (no change) or as a manual skill or action that calls `home.crunchypancake.com` (needs an exact-path exemption)?
3. Does any external service post to an HA webhook (`/api/webhook/<id>`) other than the phone app? If so, which ids?
4. Phone platform and app version, iOS or Android? The plan covers both; the answer decides which caveats in 3.1 apply.
5. Should the disabled `DK Only` rule be enabled as an extra layer for `home` once mTLS works? Recommendation: no. The certificate already authenticates; a geo rule only breaks travel.

## Unverified, by design or because the source was unreachable

- WebSocket upgrades over VPC bindings: undocumented. Phase 1 tests them.
- Same-zone subrequests skipping WAF custom rules for a Worker on a custom domain: documented, and tested in 4.6.
- Companion app behaviour (3.1): the official docs weren't read directly (host unreachable from the planning session). iOS non-experimental status rests on one third-party source. iOS #6256 fix status is unknown. Android Wear OS and widgets: no source.
- HA's current `http:` block: unknown until 5.1. The claim that IP bans hit the tunnel is probably wrong.
- Whether the Workers Builds token already has Connectivity Directory Bind: not visible to the planning session (2.1).

## Sources

- Workers VPC, VPC Services (host/port fixed by config, URL host sets only `Host`/SNI): <https://developers.cloudflare.com/workers-vpc/configuration/vpc-services/>
- Workers VPC, binding API and VPC Networks (roles, `tunnel_id`): <https://developers.cloudflare.com/workers-vpc/api/>, <https://developers.cloudflare.com/workers-vpc/configuration/vpc-networks/>
- Workers VPC troubleshooting (`http_upgrade_failed`): <https://developers.cloudflare.com/workers-vpc/reference/troubleshooting/>
- Same-zone subrequests and WAF: <https://developers.cloudflare.com/workers/configuration/routing/custom-domains/>
- Workers mTLS binding cannot target a proxied zone: <https://developers.cloudflare.com/workers/runtime-apis/bindings/mtls/>
- mTLS with WAF, revocation, fingerprint field: <https://developers.cloudflare.com/learning-paths/mtls/mtls-app-security/>, <https://developers.cloudflare.com/learning-paths/mtls/mtls-app-security/related-features/>
- Custom rules, Log action Enterprise-only: <https://developers.cloudflare.com/waf/custom-rules/create-dashboard/>
- Companion app getting started (not reachable from the planning session): <https://companion.home-assistant.io/docs/getting_started/>
- iOS release 2026.4.1: <https://github.com/home-assistant/iOS/releases/tag/release/2026.4.1/2026.1904>
- iOS #6256 (mTLS notification attachments): <https://github.com/home-assistant/iOS/issues/6256>
- Android mTLS retry report: <https://community.home-assistant.io/t/android-app-mtls-unable-to-connect-to-home-assistant/1023838>
- iOS mTLS key-type report and Cloudflare mTLS guide (community): <https://community.home-assistant.io/t/secure-remote-access-with-cloudflare-tunnel-and-mtls/1024873>, <https://medium.com/@JoooostB/home-assistant-why-a-cloudflare-tunnel-is-not-enough-and-how-to-add-mtls-without-breaking-the-def5c80b62a1>
