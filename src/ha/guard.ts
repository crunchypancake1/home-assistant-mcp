export type GuardedAction =
  | { kind: "service"; domain: string; service: string }
  | { kind: "request"; method: string; path: string };

const DENIED_SERVICES = new Set(["homeassistant.stop", "homeassistant.restart"]);
const DENIED_SERVICE_DOMAINS = new Set(["hassio"]);

function deny(reason: string): never {
  throw new Error(`Blocked: ${reason}`);
}

function assertServiceAllowed(domain: string, service: string): void {
  const d = domain.trim().toLowerCase();
  const s = service.trim().toLowerCase();
  if (DENIED_SERVICES.has(`${d}.${s}`) || DENIED_SERVICE_DOMAINS.has(d)) {
    deny(`service ${d}.${s} is not available through this server.`);
  }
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
  if (service && verb !== "GET") assertServiceAllowed(service[1]!, service[2]!);
  if (path.startsWith("/api/services/") && !service && verb !== "GET") {
    const [domain] = path.slice("/api/services/".length).split("/");
    assertServiceAllowed(domain ?? "", "");
  }
}

/** Throws a readable error when a service call or raw request is outside what the server permits. */
export function assertAllowed(action: GuardedAction): void {
  if (action.kind === "service") assertServiceAllowed(action.domain, action.service);
  else assertRequestAllowed(action.method, action.path);
}
