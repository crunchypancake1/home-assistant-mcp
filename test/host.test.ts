import { describe, it, expect, vi } from "vitest";
import { EntityCatalog } from "../src/ha/catalog";
import type { HomeAssistantClient } from "../src/ha/api";
import { createHostFns } from "../src/codemode/host";

const now = "2026-01-01T00:00:00+00:00";
const st = (entity_id: string, state: string, attributes: Record<string, unknown> = {}) => ({
  entity_id, state, attributes, last_changed: now, last_updated: now,
});

function setup() {
  const callService = vi.fn(async (..._args: unknown[]) => ({ changed: [st("light.kitchen", "off", { friendly_name: "Kitchen" })], response: undefined as unknown }));
  const raw = vi.fn(async (..._args: unknown[]) => "rendered");
  const getHistory = vi.fn(async () => [
    [
      { entity_id: "light.kitchen", state: "off", last_changed: "2026-01-01T00:00:00Z" },
      { entity_id: "light.kitchen", state: "on", last_changed: "2026-01-01T06:00:00Z" },
    ],
  ]);
  const client = {
    getStates: vi.fn(async () => [
      st("light.kitchen", "on", { friendly_name: "Kitchen" }),
      st("light.lamp_a", "on", { friendly_name: "Lamp" }),
      st("light.lamp_b", "on", { friendly_name: "Lamp" }),
      st("automation.morning", "on", { friendly_name: "Morning" }),
      st("sensor.temp", "20", { friendly_name: "Temp" }),
    ]),
    getRegistry: vi.fn(async () => ({
      areas: [{ area_id: "kitchen", name: "Kitchen", floor: "Ground", entities: ["light.kitchen"] }],
      hidden: [],
    })),
    listExposedEntities: vi.fn(async () => ["light.kitchen", "light.lamp_a", "light.lamp_b"]),
    callService,
    raw,
    getHistory,
  } as unknown as HomeAssistantClient;
  const catalog = new EntityCatalog(client, "conversation");
  const invalidate = vi.spyOn(catalog, "invalidateStates");
  return { ha: createHostFns(catalog, client), callService, raw, getHistory, invalidate };
}

describe("host callService", () => {
  it("resolves names, calls HA and invalidates the state cache", async () => {
    const { ha, callService, invalidate } = setup();
    const result = await ha.callService("light", "turn_off", { target: { entity_id: "kitchen" } });
    expect(callService).toHaveBeenCalledWith("light", "turn_off", { entity_id: "light.kitchen" }, { returnResponse: undefined });
    expect(invalidate).toHaveBeenCalled();
    expect(result.changed).toEqual([{ entity_id: "light.kitchen", name: "Kitchen", state: "off" }]);
  });

  it("passes returnResponse through and surfaces the response", async () => {
    const { ha, callService } = setup();
    callService.mockResolvedValueOnce({ changed: [], response: { a: 1 } });
    const result = await ha.callService("weather", "get_forecasts", { entity_id: "all" }, { returnResponse: true });
    expect(callService.mock.calls[0]![3]).toEqual({ returnResponse: true });
    expect(result.response).toEqual({ a: 1 });
  });

  it("refuses blocked services before touching HA", async () => {
    const { ha, callService } = setup();
    await expect(ha.callService("homeassistant", "restart")).rejects.toThrow(/Blocked/);
    expect(callService).not.toHaveBeenCalled();
  });

  it("reports an ambiguous reference with its candidates", async () => {
    const { ha, callService } = setup();
    await expect(ha.callService("light", "turn_on", { entity_id: "lamp" })).rejects.toThrow(/light\.lamp_a/);
    expect(callService).not.toHaveBeenCalled();
  });

  it("reports an unknown area", async () => {
    const { ha } = setup();
    await expect(ha.callService("light", "turn_on", { area_id: "attic" })).rejects.toThrow(/No area matches "attic"/);
  });
});

describe("host reads", () => {
  it("states filters and optionally includes attributes", async () => {
    const { ha } = setup();
    const lights = await ha.states({ domain: "light", attributes: ["friendly_name"] });
    expect(lights.map((l) => l.entity_id)).toEqual(["light.kitchen", "light.lamp_a", "light.lamp_b"]);
    expect(lights[0]).toMatchObject({ area: "Kitchen", attributes: { friendly_name: "Kitchen" } });
  });

  it("state throws on an ambiguous or unknown ref", async () => {
    const { ha } = setup();
    await expect(ha.state("lamp")).rejects.toThrow(/matches several/);
    await expect(ha.state("zzz nothing")).rejects.toThrow(/No entity matches/);
    expect((await ha.state("kitchen")).attributes).toEqual({ friendly_name: "Kitchen" });
  });

  it("history summarises time in state", async () => {
    const { ha, getHistory } = setup();
    const [h] = await ha.history("kitchen", { start: "2026-01-01T00:00:00Z", end: "2026-01-01T12:00:00Z" });
    expect(getHistory).toHaveBeenCalled();
    expect(h!.timeInState).toEqual([
      { state: "off", seconds: 6 * 3600, duration: "6h 0m" },
      { state: "on", seconds: 6 * 3600, duration: "6h 0m" },
    ]);
    expect(h!.transitions).toHaveLength(1);
  });
});

describe("host activate", () => {
  it("dispatches automations with skip_condition and rejects other domains", async () => {
    const { ha, callService } = setup();
    await ha.activate("morning");
    expect(callService).toHaveBeenCalledWith(
      "automation", "trigger", { entity_id: "automation.morning", skip_condition: true }, { returnResponse: undefined },
    );
    await expect(ha.activate("temp")).rejects.toThrow(/nothing to activate/);
  });
});

describe("host request and template", () => {
  it("guards raw requests and invalidates after writes", async () => {
    const { ha, raw, invalidate } = setup();
    await expect(ha.request({ method: "POST", path: "/api/services/homeassistant/restart" })).rejects.toThrow(/Blocked/);
    expect(raw).not.toHaveBeenCalled();
    await ha.request({ method: "GET", path: "/api/error_log" });
    expect(invalidate).not.toHaveBeenCalled();
    await expect(ha.request({ method: "POST", path: "/api/events/x" })).rejects.toThrow(/Blocked/);
    await ha.request({ method: "post" as "POST", path: "/api/services/light/turn_on" });
    expect(invalidate).toHaveBeenCalled();
    expect(raw.mock.calls[1]![0]).toMatchObject({ method: "POST" });
  });

  it("renders a template through the template endpoint", async () => {
    const { ha, raw } = setup();
    expect(await ha.template("{{ 1 }}")).toBe("rendered");
    expect(raw).toHaveBeenCalledWith({ method: "POST", path: "/api/template", body: { template: "{{ 1 }}" } });
  });
});

describe("host phoneCommand", () => {
  it("validates the command and required params, then notifies", async () => {
    const { ha, callService } = setup();
    await expect(ha.phoneCommand("pixel_8", "command_nope")).rejects.toThrow(/Unknown phone command/);
    await expect(ha.phoneCommand("pixel_8", "command_dnd")).rejects.toThrow(/needs: state/);
    await expect(ha.phoneCommand("Pixel 8!", "command_dnd", { state: "off" })).rejects.toThrow(/not a valid device/);
    const out = await ha.phoneCommand("mobile_app_pixel_8", "command_dnd", { state: "off" });
    expect(out.to).toBe("notify.mobile_app_pixel_8");
    expect(callService).toHaveBeenCalledWith("notify", "mobile_app_pixel_8", { message: "command_dnd", data: { state: "off" } });
  });
});
