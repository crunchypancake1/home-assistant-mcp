import { describe, it, expect } from "vitest";
import { assertAllowed } from "../src/ha/guard";

const service = (domain: string, svc: string) => () => assertAllowed({ kind: "service", domain, service: svc });
const request = (method: string, path: string) => () => assertAllowed({ kind: "request", method, path });

describe("assertAllowed services", () => {
  it("blocks stop, restart and the hassio domain", () => {
    expect(service("homeassistant", "restart")).toThrow(/Blocked/);
    expect(service("homeassistant", "stop")).toThrow(/Blocked/);
    expect(service("HomeAssistant", "Restart")).toThrow(/Blocked/);
    expect(service("hassio", "addon_stop")).toThrow(/Blocked/);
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
    expect(request("POST", "/api/services/hassio/addon_start")).toThrow(/Blocked/);
    expect(request("POST", "/api/services/light/turn_on")).not.toThrow();
  });
});
