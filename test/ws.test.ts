import { describe, it, expect, vi, beforeEach } from "vitest";
import { HaSocket } from "../src/ha/ws";
import { FakeWebSocket, fakeFetcher, mockSocket } from "./fakes";

const auth = (msg: Record<string, unknown>) => (msg["type"] === "auth" ? { type: "auth_ok" } : undefined);

describe("HaSocket", () => {
  let http: ReturnType<typeof fakeFetcher>;

  beforeEach(() => {
    http = fakeFetcher();
  });

  it("multiplexes concurrent commands by id over one connection", async () => {
    const replies: Record<number, unknown> = {};
    const ws = new FakeWebSocket((msg) => {
      if (msg["type"] === "auth") return { type: "auth_ok" };
      replies[msg["id"] as number] = msg["type"];
      return undefined;
    });
    const spy = mockSocket(http.fetch, ws);
    const socket = new HaSocket("https://ha.example.com", "tok", http.fetcher);
    const a = socket.command("one");
    const b = socket.command("two");
    await vi.waitFor(() => expect(Object.keys(replies)).toHaveLength(2));
    ws.deliver({ id: 2, type: "result", success: true, result: "B" });
    ws.deliver({ id: 1, type: "result", success: true, result: "A" });
    expect(await a).toBe("A");
    expect(await b).toBe("B");
    expect(spy).toHaveBeenCalledTimes(1);
    expect(JSON.parse(ws.sent[0]!)).toEqual({ type: "auth", access_token: "tok" });
    socket.close();
    expect(ws.closed).toBe(true);
    await expect(socket.command("three")).rejects.toThrow(/closed/);
  });

  it("rejects when auth is refused", async () => {
    mockSocket(http.fetch, new FakeWebSocket(() => ({ type: "auth_invalid" })));
    await expect(new HaSocket("https://ha.example.com", "bad", http.fetcher).command("x")).rejects.toThrow(/auth rejected/);
  });

  it("surfaces command errors with the command name", async () => {
    mockSocket(http.fetch, new FakeWebSocket((m) => auth(m) ?? { id: m["id"], type: "result", success: false, error: { message: "nope" } }));
    await expect(new HaSocket("https://ha.example.com", "t", http.fetcher).command("thing/do")).rejects.toThrow(/thing\/do failed: nope/);
  });

  it("times out a command that never answers", async () => {
    mockSocket(http.fetch, new FakeWebSocket((m) => auth(m)));
    await expect(new HaSocket("https://ha.example.com", "t", http.fetcher).command("slow", {}, { timeoutMs: 20 })).rejects.toThrow(/timed out/);
  });

  it("collects events then unsubscribes", async () => {
    const ws = new FakeWebSocket((m) => {
      if (m["type"] === "auth") return { type: "auth_ok" };
      if (m["type"] === "subscribe_trigger") {
        queueMicrotask(() => {
          ws.deliver({ id: m["id"], type: "event", event: { n: 1 } });
          ws.deliver({ id: m["id"], type: "event", event: { n: 2 } });
        });
        return { id: m["id"], type: "result", success: true, result: null };
      }
      return { id: m["id"], type: "result", success: true, result: null };
    });
    mockSocket(http.fetch, ws);
    const socket = new HaSocket("https://ha.example.com", "t", http.fetcher);
    const events = await socket.collect("subscribe_trigger", { trigger: {} }, { seconds: 0.05 });
    expect(events).toEqual([{ n: 1 }, { n: 2 }]);
    const sent = ws.sent.map((s) => JSON.parse(s) as Record<string, unknown>);
    expect(sent.at(-1)).toMatchObject({ type: "unsubscribe_events", subscription: 1 });
  });
});
