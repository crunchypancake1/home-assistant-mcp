import { describe, it, expect } from "vitest";
import { NAMESPACES } from "../../src/codemode/api";
import { condenseLogEntries } from "../../src/codemode/api/logs";
import { revertChange } from "../../src/codemode/api/changes";
import { stubSession } from "../fakes";

const system = NAMESPACES["system"]!.fns;
const logs = NAMESPACES["logs"]!.fns;
const hacs = NAMESPACES["hacs"]!.fns;
const registry = NAMESPACES["registry"]!.fns;
const updates = NAMESPACES["updates"]!.fns;

describe("system.restart", () => {
  it("refuses when check_config reports errors", async () => {
    const s = stubSession({ rest: () => ({ result: "invalid", errors: "Bad YAML at line 3", warnings: null }) });
    await expect(system["restart"]!.run(s.session)).rejects.toThrow(/Bad YAML/);
    expect(s.client.callService).not.toHaveBeenCalled();
  });

  it("restarts after a valid check, bypassing the service guard", async () => {
    const s = stubSession({ rest: () => ({ result: "valid", errors: null, warnings: null }) });
    expect(await system["restart"]!.run(s.session)).toMatchObject({ restarting: true });
    expect(s.client.callService).toHaveBeenCalledWith("homeassistant", "restart");
  });
});

describe("logs", () => {
  const entries = [
    { name: "homeassistant.components.zha.core", message: ["Radio failed", "more"], level: "ERROR", source: ["components/zha/a.py", 10], timestamp: 5, count: 3, first_occurred: 1, exception: "" },
    { name: "custom_components.hacs", message: ["Rate limited"], level: "WARNING", source: ["custom_components/hacs/x.py", 2], timestamp: 6, count: 1, first_occurred: 6 },
  ];

  it("filters errors by integration, level and text", () => {
    expect(condenseLogEntries(entries, { integration: "zha" })).toHaveLength(1);
    expect(condenseLogEntries(entries, { integration: "hacs" })[0]).toMatchObject({ logger: "custom_components.hacs" });
    expect(condenseLogEntries(entries, { level: "warning" })).toHaveLength(1);
    expect(condenseLogEntries(entries, { search: "radio" })[0]).toMatchObject({ message: "Radio failed", count: 3 });
  });

  it("raw tails the supervisor log and greps lines", async () => {
    const s = stubSession({ rest: () => "a boom\nb ok\nc boom\n" });
    const out = (await logs["raw"]!.run(s.session, { source: "core", lines: 50, grep: "BOOM" })) as { lines: number; text: string };
    expect(s.restCalls[0]).toMatchObject({ path: "/api/hassio/core/logs", query: { lines: 50 } });
    expect(out).toMatchObject({ lines: 2, text: "a boom\nc boom" });
    await expect(logs["raw"]!.run(s.session, { source: "../../etc" })).rejects.toThrow(/Unknown log source/);
  });
});

describe("hacs", () => {
  const repos = [{ id: 7, full_name: "o/r", name: "r", category: "integration", installed: true, installed_version: "1.0.0", available_version: "1.2.0" }];

  it("download journals the installed version and revert re-downloads it", async () => {
    let version = "1.0.0";
    const s = stubSession({
      ws: (type, payload) => {
        if (type === "hacs/repositories/list") return [{ ...repos[0], installed_version: version }];
        if (type === "hacs/repository/download") version = String(payload["version"] ?? "1.2.0");
        return {};
      },
    });
    const out = (await hacs["download"]!.run(s.session, "o/r")) as { restartRequired: boolean; version: string };
    expect(out).toMatchObject({ restartRequired: true, version: "1.2.0" });
    await revertChange(s.session, 1);
    expect(s.wsCalls.filter((c) => c.type === "hacs/repository/download").at(-1)!.payload).toEqual({ repository: "7", version: "1.0.0" });
  });

  it("list filters by installed flag and search", async () => {
    const s = stubSession({ ws: () => repos });
    expect(await hacs["list"]!.run(s.session, { installed: false })).toEqual([]);
    expect(await hacs["list"]!.run(s.session, { search: "R" })).toHaveLength(1);
  });
});

describe("registry", () => {
  it("update journals prior values and revert restores them", async () => {
    const s = stubSession({
      ws: (type) => (type === "config/entity_registry/list" ? [{ entity_id: "light.a", name: "Old", area_id: "k" }] : {}),
    });
    await registry["update"]!.run(s.session, "entity", "light.a", { name: "New" });
    expect(s.wsCalls.find((c) => c.type === "config/entity_registry/update")!.payload).toEqual({ entity_id: "light.a", name: "New" });
    await revertChange(s.session, 1);
    expect(s.wsCalls.at(-1)).toMatchObject({ type: "config/entity_registry/update", payload: { entity_id: "light.a", name: "Old" } });
  });

  it("expose records the previous exposure and reverts per assistant", async () => {
    const s = stubSession({
      states: [{ entity_id: "light.a", state: "on", attributes: { friendly_name: "A" }, last_changed: "", last_updated: "" }],
      ws: (type) => (type === "homeassistant/expose_entity/list" ? { exposed_entities: { "light.a": { conversation: false } } } : {}),
    });
    await registry["expose"]!.run(s.session, "light.a");
    expect(s.wsCalls.find((c) => c.type === "homeassistant/expose_entity")!.payload).toMatchObject({ should_expose: true });
    await revertChange(s.session, 1);
    expect(s.wsCalls.at(-1)!.payload).toMatchObject({ should_expose: false, entity_ids: ["light.a"] });
  });

  it("refuses to create entity records", async () => {
    await expect(registry["create"]!.run(stubSession().session, "entity", { name: "x" })).rejects.toThrow(/integration/);
  });
});

describe("updates", () => {
  it("lists pending updates and refuses Core updates", async () => {
    const s = stubSession({
      states: [
        { entity_id: "update.hacs_update", state: "on", attributes: { title: "HACS", installed_version: "1", latest_version: "2" }, last_changed: "", last_updated: "" },
        { entity_id: "update.home_assistant_core_update", state: "on", attributes: {}, last_changed: "", last_updated: "" },
        { entity_id: "update.other", state: "off", attributes: {}, last_changed: "", last_updated: "" },
      ],
    });
    const list = (await updates["list"]!.run(s.session)) as { entity_id: string }[];
    expect(list.map((u) => u.entity_id)).toEqual(["update.hacs_update", "update.home_assistant_core_update"]);
    await expect(updates["install"]!.run(s.session, "update.home_assistant_core_update")).rejects.toThrow(/Blocked/);
    expect(s.client.callService).not.toHaveBeenCalled();
    await updates["install"]!.run(s.session, "update.hacs_update", { backup: true });
    expect(s.client.callService).toHaveBeenCalledWith("update", "install", { entity_id: "update.hacs_update", backup: true }, { returnResponse: undefined });
  });
});
