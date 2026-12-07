import { describe, it, expect, vi } from "vitest";
import { EntityCatalog } from "../src/ha/catalog";
import type { HomeAssistantClient } from "../src/ha/api";
import { buildSpec } from "../src/codemode/spec";
import { wrapSearchCode } from "../src/codemode/wrap";

function stubCatalog() {
  const now = "2026-01-01T00:00:00+00:00";
  const client = {
    getStates: vi.fn(async () => [
      { entity_id: "light.kitchen", state: "on", attributes: { friendly_name: "Kitchen", device_class: undefined }, last_changed: now, last_updated: now },
      { entity_id: "sensor.temp", state: "21", attributes: { friendly_name: "Temp", device_class: "temperature", unit_of_measurement: "°C" }, last_changed: now, last_updated: now },
    ]),
    getRegistry: vi.fn(async () => ({
      areas: [{ area_id: "kitchen", name: "Kitchen", floor: "Ground", entities: ["light.kitchen"] }],
      hidden: [],
    })),
    listExposedEntities: vi.fn(async () => ["light.kitchen"]),
    getServices: vi.fn(async () => [
      {
        domain: "light",
        services: {
          turn_on: {
            name: "Turn on",
            description: "Turn on a light",
            fields: { brightness_pct: { description: "Brightness", required: false, example: 50, selector: { number: {} } } },
            target: { entity: [{ domain: ["light"] }] },
          },
        },
      },
    ]),
    getConfig: vi.fn(async () => ({ time_zone: "Europe/Copenhagen", version: "2026.1.0", location_name: "Home" })),
  } as unknown as HomeAssistantClient;
  return new EntityCatalog(client, "conversation");
}

describe("buildSpec", () => {
  it("assembles services, entities, areas, config and exposure", async () => {
    const spec = await buildSpec(stubCatalog());

    expect(spec.services["light"]!["turn_on"]!.fields["brightness_pct"]).toEqual({
      description: "Brightness",
      required: false,
      example: 50,
      selector: { number: {} },
    });
    expect(spec.services["light"]!["turn_on"]!.target).toBeDefined();

    const light = spec.entities.find((e) => e.entity_id === "light.kitchen")!;
    expect(light).toMatchObject({ domain: "light", area: "Kitchen", floor: "Ground", exposed: true });
    const sensor = spec.entities.find((e) => e.entity_id === "sensor.temp")!;
    expect(sensor).toMatchObject({ exposed: false, device_class: "temperature", unit: "°C" });

    expect(spec.areas).toEqual([{ area_id: "kitchen", name: "Kitchen", floor: "Ground", total: 1, exposed: 1 }]);
    expect(spec.config.time_zone).toBe("Europe/Copenhagen");
    expect(spec.exposure.source).toBe("expose");
    expect(spec.docs["automations"]!.fns["save"]!.signature).toContain("save(");
    expect(Object.keys(spec.guides)).toContain("createAutomation");
    expect(spec.inventory.automations).toEqual([]);
    expect(spec.api.some((e) => e.path === "/api/error_log")).toBe(false);
    expect(spec.api.some((e) => e.path === "/api/template")).toBe(true);
  });
});

describe("wrapSearchCode", () => {
  it("embeds the spec with < escaped and runs the code", async () => {
    const spec = await buildSpec(stubCatalog());
    spec.entities[0]!.name = "</script>";
    const wrapped = wrapSearchCode("async () => spec.entities.length", spec);
    expect(wrapped).not.toContain("</script>");
    const run = new Function(`return (${wrapped})`)() as () => Promise<number>;
    expect(await run()).toBe(2);
  });
});
