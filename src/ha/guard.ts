export type GuardedAction =
  | { kind: "service"; domain: string; service: string; data?: Record<string, unknown> }
  | { kind: "request"; method: string; path: string }
  | { kind: "ws"; type: string; payload?: Record<string, unknown> };

const DENIED_SERVICES = new Set(["homeassistant.stop", "homeassistant.restart"]);
const ALLOWED_HASSIO_SERVICES = new Set([
  "app_start", "app_stop", "app_restart", "addon_start", "addon_stop", "addon_restart",
]);
const PROTECTED_UPDATES = /^update\.home_assistant_(core|supervisor|operating_system)_update$/;
const DENIED_WS = new Set([
  "backup/restore", "backup/delete", "fire_event", "hassio/update/core",
  "recorder/clear_statistics", "recorder/update_statistics_metadata", "recorder/change_statistics_unit",
]);
const SUPERVISOR_GET = [
  /^\/(info|core\/info|os\/info|host\/info|resolution\/info|supervisor\/info|addons|apps)$/,
  /^\/(addons|apps)\/[a-z0-9_]+\/(info|stats)$/,
];
const SUPERVISOR_POST = /^\/(addons|apps)\/[a-z0-9_]+\/(start|stop|restart|update)$/;

function deny(reason: string): never {
  throw new Error(`Blocked: ${reason}`);
}

function entityIds(data: Record<string, unknown> | undefined): string[] | "all" | null {
  const target = (data?.["target"] ?? {}) as Record<string, unknown>;
  const raw = data?.["entity_id"] ?? target["entity_id"];
  if (raw === undefined) return null;
  const list = (Array.isArray(raw) ? raw : String(raw).split(",")).map((v) => String(v).trim().toLowerCase());
  return list.includes("all") ? "all" : list;
}

function assertServiceAllowed(domain: string, service: string, data?: Record<string, unknown>): void {
  const d = domain.trim().toLowerCase();
  const s = service.trim().toLowerCase();
  const blocked = () => deny(`service ${d}.${s} is not available through this server.`);
  if (DENIED_SERVICES.has(`${d}.${s}`)) blocked();
  if (d === "hassio" && !ALLOWED_HASSIO_SERVICES.has(s)) blocked();
  if (d === "update" && s === "install" && data !== undefined) {
    const ids = entityIds(data);
    if (ids === "all" || ids === null || ids.some((id) => PROTECTED_UPDATES.test(id))) {
      deny("update.install must name its update entities, and never Home Assistant Core, the Operating System or the Supervisor.");
    }
  }
}

/** Best-effort walk of an automation/script config for denied `action:`/`service:` calls; templated names are not checked. */
export function scanActions(node: unknown): void {
  if (Array.isArray(node)) {
    for (const item of node) scanActions(item);
    return;
  }
  if (node === null || typeof node !== "object") return;
  const obj = node as Record<string, unknown>;
  for (const key of ["action", "service"]) {
    const value = obj[key];
    const match = typeof value === "string" ? /^([a-z0-9_]+)\.([a-z0-9_]+)$/i.exec(value.trim()) : null;
    if (match) {
      const data = { ...((obj["data"] as object) ?? {}), target: obj["target"], entity_id: obj["entity_id"] } as Record<string, unknown>;
      assertServiceAllowed(match[1]!, match[2]!, data);
    }
  }
  for (const value of Object.values(obj)) scanActions(value);
}

function assertSupervisorAllowed(payload: Record<string, unknown> | undefined): void {
  const endpoint = String(payload?.["endpoint"] ?? "");
  const method = String(payload?.["method"] ?? "get").toLowerCase();
  const allowed =
    method === "get" ? SUPERVISOR_GET.some((re) => re.test(endpoint)) : method === "post" && SUPERVISOR_POST.test(endpoint);
  if (!allowed) deny(`supervisor/api ${method.toUpperCase()} ${endpoint} is not available through this server.`);
}

function assertWsAllowed(type: string, payload: Record<string, unknown> | undefined): void {
  const t = type.trim().toLowerCase();
  const blocked = () => deny(`WebSocket command ${t} is not available through this server.`);
  if (t.startsWith("auth/") && t !== "auth/current_user") blocked();
  if (t.startsWith("config/auth")) blocked();
  if (DENIED_WS.has(t)) blocked();
  if (t.startsWith("hassio/update/") && t !== "hassio/update/addon") blocked();
  if (t === "call_service") {
    assertServiceAllowed(
      String(payload?.["domain"] ?? ""),
      String(payload?.["service"] ?? ""),
      { ...((payload?.["service_data"] as object) ?? {}), target: payload?.["target"] },
    );
  }
  if (t === "execute_script") scanActions(payload?.["sequence"]);
  if (t === "supervisor/api") assertSupervisorAllowed(payload);
}

function decode(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return deny("the request path is not valid.");
  }
}

function assertRequestAllowed(method: string, rawPath: string): void {
  const verb = method.toUpperCase();
  const path = decode(rawPath.split("?")[0] ?? "").toLowerCase();

  // Anything but a plain /api/ path could redirect the admin token to another host.
  if (!path.startsWith("/api/") || path.includes("\\") || path.split("/").some((part) => part === ".." || part === ".")) {
    deny("requests must target a plain /api/ path.");
  }
  if (path === "/api/websocket" || path.startsWith("/api/websocket/")) {
    deny("the WebSocket API is not available through request().");
  }
  if (path === "/api/hassio" || path.startsWith("/api/hassio/") || path.startsWith("/api/hassio_")) {
    deny("the Supervisor API is not available through request().");
  }
  if ((path === "/api/config" || path.startsWith("/api/config/")) && verb !== "GET") {
    deny("only GET is allowed under /api/config.");
  }
  if (path.startsWith("/api/events/") && verb !== "GET") {
    deny("firing events is not available through request().");
  }
  if (path.startsWith("/api/states/") && verb !== "GET") {
    deny("writing /api/states/* sets fake states; use a service call to change a device.");
  }
  const service = /^\/api\/services\/([^/]+)\/([^/]+)\/?$/.exec(path);
  if (service && verb !== "GET") {
    assertServiceAllowed(service[1]!, service[2]!);
    if (service[1] === "update" && service[2] === "install") deny("update.install is only available through ha.updates.install.");
  }
  if (path.startsWith("/api/services/") && !service && verb !== "GET") {
    const [domain] = path.slice("/api/services/".length).split("/");
    assertServiceAllowed(domain ?? "", "");
  }
}

const READ_WS_TYPES = new Set([
  "get_states", "get_config", "get_services", "search/related", "logbook/get_events", "history/history_during_period",
  "recorder/info", "recorder/statistics_during_period", "recorder/validate_statistics", "homeassistant/expose_entity/list",
  "logger/log_info", "manifest/get", "integration/descriptions", "update/release_notes", "validate_config", "test_condition",
  "hacs/repository/info", "hacs/repository/releases", "hacs/repositories/list", "hacs/info",
  "trace/list", "trace/get", "trace/contexts", "system_log/list", "config_entries/flow/progress",
  "config/entity_registry/get_entries", "blueprint/substitute", "extract_from_target",
  "get_triggers_for_target", "get_conditions_for_target", "get_services_for_target",
  "lovelace/config", "lovelace/info", "lovelace/resources", "diagnostics/list", "integration/setup_info", "backup/info", "backup/details",
  "repairs/list_issues", "system_health/info", "subscribe_trigger", "subscribe_events", "render_template",
]);
const READ_DENIED_RESPONSE_SERVICES = new Set(["assist_satellite.ask_question", "ai_task.generate_image"]);
const READ_WS_SUFFIX = /^[a-z0-9_]+(\/[a-z0-9_]+)*\/(list|get)$/;

export type ReadGuardedAction =
  | { kind: "service"; domain: string; service: string; data?: Record<string, unknown>; returnResponse: boolean; response: { optional?: boolean } | undefined }
  | { kind: "request"; method: string; path: string }
  | { kind: "ws"; type: string; payload?: Record<string, unknown> };

const USE_EXECUTE_WRITE = "use execute_write.";

function assertReadServiceAllowed(domain: string, service: string, returnResponse: boolean, response: { optional?: boolean } | undefined): void {
  const name = `${domain.trim().toLowerCase()}.${service.trim().toLowerCase()}`;
  if (READ_DENIED_RESPONSE_SERVICES.has(name)) deny(`service ${name} has side effects in the house; ${USE_EXECUTE_WRITE}`);
  if (response?.optional !== false) deny(`service ${name} can change Home Assistant; ${USE_EXECUTE_WRITE}`);
  if (!returnResponse) deny(`service ${name} only returns data; call it with { returnResponse: true }.`);
}

function assertReadWsAllowed(type: string, payload: Record<string, unknown> | undefined): void {
  const t = type.trim().toLowerCase();
  if (t === "supervisor/api") {
    const method = String(payload?.["method"] ?? "get").toLowerCase();
    const endpoint = String(payload?.["endpoint"] ?? "");
    if (method !== "get" || !SUPERVISOR_GET.some((re) => re.test(endpoint))) {
      deny(`supervisor/api ${method.toUpperCase()} ${endpoint} changes Home Assistant or is not available; ${USE_EXECUTE_WRITE}`);
    }
    return;
  }
  if (!READ_WS_TYPES.has(t) && !READ_WS_SUFFIX.test(t)) {
    deny(`WebSocket command ${t} is not known to be read-only; ${USE_EXECUTE_WRITE}`);
  }
}

export function assertReadAllowed(action: ReadGuardedAction): void {
  if (action.kind === "service") assertAllowed({ kind: "service", domain: action.domain, service: action.service, data: action.data });
  else assertAllowed(action);
  if (action.kind === "service") assertReadServiceAllowed(action.domain, action.service, action.returnResponse, action.response);
  else if (action.kind === "ws") assertReadWsAllowed(action.type, action.payload);
  else if (action.method.toUpperCase() !== "GET") deny(`${action.method.toUpperCase()} ${action.path} can change Home Assistant; ${USE_EXECUTE_WRITE}`);
}

/** Throws a readable error when a service call, raw request or WebSocket command is outside what the server permits. */
export function assertAllowed(action: GuardedAction): void {
  if (action.kind === "service") assertServiceAllowed(action.domain, action.service, action.data);
  else if (action.kind === "ws") assertWsAllowed(action.type, action.payload);
  else assertRequestAllowed(action.method, action.path);
}
