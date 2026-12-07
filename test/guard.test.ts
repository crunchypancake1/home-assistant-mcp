import { describe, it, expect } from "vitest";
import { assertAllowed } from "../src/ha/guard";

const service = (domain: string, svc: string) => () => assertAllowed({ kind: "service", domain, service: svc });
const request = (method: string, path: string) => () => assertAllowed({ kind: "request", method, path });

describe("assertAllowed services", () => {
  it("blocks stop, restart and hassio host services", () => {
    expect(service("homeassistant", "restart")).toThrow(/Blocked/);
    expect(service("homeassistant", "stop")).toThrow(/Blocked/);
    expect(service("HomeAssistant", "Restart")).toThrow(/Blocked/);
    expect(service("hassio", "host_reboot")).toThrow(/Blocked/);
  });

  it("allows ordinary services", () => {
    expect(service("light", "turn_on")).not.toThrow();
    expect(service("homeassistant", "turn_off")).not.toThrow();
  });
});

describe("assertAllowed requests", () => {
  it("allows plain /api/ reads and template renders", () => {
    expect(request("GET", "/api/states")).not.toThrow();
    expect(request("GET", "/api/config")).not.toThrow();
    expect(request("POST", "/api/template")).not.toThrow();
    expect(request("GET", "/api/logbook/2026-01-01T00:00:00Z?entity=light.a")).not.toThrow();
  });

  it("rejects paths outside /api/ or trying to escape it", () => {
    expect(request("GET", "/auth/token")).toThrow(/plain \/api\//);
    expect(request("GET", "@evil.example/api/x")).toThrow(/plain \/api\//);
    expect(request("GET", "/api/../auth/token")).toThrow(/plain \/api\//);
    expect(request("GET", "/api/%2e%2e/auth")).toThrow(/plain \/api\//);
  });

  it("rejects the WebSocket and Supervisor APIs", () => {
    expect(request("GET", "/api/websocket")).toThrow(/WebSocket/);
    expect(request("GET", "/api/hassio/addons")).toThrow(/Supervisor/);
    expect(request("GET", "/api/hassio_ingress/x")).toThrow(/Supervisor/);
  });

  it("allows only GET under /api/config and for /api/states/*", () => {
    expect(request("POST", "/api/config/core/check_config")).toThrow(/GET/);
    expect(request("GET", "/api/config/core/check_config")).not.toThrow();
    expect(request("POST", "/api/states/light.a")).toThrow(/fake states/);
    expect(request("DELETE", "/api/states/light.a")).toThrow(/fake states/);
    expect(request("GET", "/api/states/light.a")).not.toThrow();
  });

  it("applies the service deny list to the raw services path", () => {
    expect(request("POST", "/api/services/homeassistant/restart")).toThrow(/Blocked/);
    expect(request("POST", "/api/services/homeassistant/%72estart")).toThrow(/Blocked/);
    expect(request("POST", "/api/services/hassio/host_reboot")).toThrow(/Blocked/);
    expect(request("POST", "/api/services/light/turn_on")).not.toThrow();
  });
});

import { scanActions } from "../src/ha/guard";

const ws = (type: string, payload: Record<string, unknown> = {}) => () => assertAllowed({ kind: "ws", type, payload });

describe("assertAllowed services (management rules)", () => {
  it("allows app start/stop/restart and denies the rest of hassio", () => {
    expect(service("hassio", "app_start")).not.toThrow();
    expect(service("hassio", "addon_restart")).not.toThrow();
    expect(service("hassio", "host_reboot")).toThrow(/Blocked/);
    expect(service("hassio", "backup_full")).toThrow(/Blocked/);
  });

  it("requires update.install to name non-core update entities", () => {
    const install = (data: Record<string, unknown>) => () => assertAllowed({ kind: "service", domain: "update", service: "install", data });
    expect(install({ entity_id: "update.hacs_update" })).not.toThrow();
    expect(install({ entity_id: "update.home_assistant_core_update" })).toThrow(/Core/);
    expect(install({ entity_id: ["update.a", "update.home_assistant_operating_system_update"] })).toThrow(/Core/);
    expect(install({ entity_id: "all" })).toThrow(/Core/);
    expect(install({})).toThrow(/Core/);
    expect(request("POST", "/api/services/update/install")).toThrow(/ha\.updates\.install/);
  });
});

describe("assertAllowed websocket", () => {
  it("denies auth, backup restore/delete, fire_event and core updates", () => {
    for (const type of ["auth/long_lived_access_token", "config/auth/create", "config/auth_provider/homeassistant/create", "backup/restore", "backup/delete", "fire_event", "hassio/update/core", "hassio/update/os", "recorder/clear_statistics"]) {
      expect(ws(type), type).toThrow(/Blocked/);
    }
    expect(ws("auth/current_user")).not.toThrow();
    expect(ws("trace/list", { domain: "automation" })).not.toThrow();
    expect(ws("hassio/update/addon", { addon: "a" })).not.toThrow();
  });

  it("re-checks call_service and execute_script", () => {
    expect(ws("call_service", { domain: "homeassistant", service: "restart" })).toThrow(/Blocked/);
    expect(ws("call_service", { domain: "light", service: "turn_on" })).not.toThrow();
    expect(ws("execute_script", { sequence: [{ action: "homeassistant.stop" }] })).toThrow(/Blocked/);
    expect(ws("execute_script", { sequence: [{ action: "light.turn_on" }] })).not.toThrow();
  });

  it("limits supervisor/api to the read endpoints and app control", () => {
    expect(ws("supervisor/api", { endpoint: "/core/info", method: "get" })).not.toThrow();
    expect(ws("supervisor/api", { endpoint: "/addons/core_ssh/restart", method: "post" })).not.toThrow();
    expect(ws("supervisor/api", { endpoint: "/host/reboot", method: "post" })).toThrow(/Blocked/);
    expect(ws("supervisor/api", { endpoint: "/backups/abc/restore/full", method: "post" })).toThrow(/Blocked/);
    expect(ws("supervisor/api", { endpoint: "/addons/x/uninstall", method: "post" })).toThrow(/Blocked/);
  });
});

describe("scanActions", () => {
  it("finds denied services nested in choose/sequence blocks, old and new keys", () => {
    expect(() => scanActions([{ choose: [{ sequence: [{ service: "homeassistant.restart" }] }] }])).toThrow(/Blocked/);
    expect(() => scanActions({ actions: [{ if: [], then: [{ action: "hassio.host_shutdown" }] }] })).toThrow(/Blocked/);
    expect(() => scanActions([{ action: "light.turn_on", target: { entity_id: "light.a" } }])).not.toThrow();
  });
});
