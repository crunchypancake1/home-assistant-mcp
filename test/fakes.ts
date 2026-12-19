import { vi } from "vitest";
import { EntityCatalog } from "../src/ha/catalog";
import type { HomeAssistantClient } from "../src/ha/api";
import type { HaFetcher } from "../src/ha/fetcher";
import { buildSession, type Session, type WsLike } from "../src/ha/session";
import { MemoryJournal } from "../src/journal";

/** Drives the Home Assistant WebSocket handshake against the client's listeners. */
export class FakeWebSocket {
  readonly sent: string[] = [];
  closed = false;
  private readonly listeners = new Map<string, ((event: unknown) => void)[]>();

  constructor(private readonly onCommand: (msg: Record<string, unknown>) => unknown) {}

  accept(): void {
    this.deliver({ type: "auth_required" });
  }

  addEventListener(type: string, fn: (event: unknown) => void): void {
    const bucket = this.listeners.get(type) ?? [];
    bucket.push(fn);
    this.listeners.set(type, bucket);
  }

  send(data: string): void {
    this.sent.push(data);
    const reply = this.onCommand(JSON.parse(data) as Record<string, unknown>);
    if (reply !== undefined) this.deliver(reply);
  }

  close(): void {
    this.closed = true;
  }

  emit(type: string, event: unknown): void {
    for (const fn of this.listeners.get(type) ?? []) fn(event);
  }

  deliver(payload: unknown): void {
    queueMicrotask(() => this.emit("message", { data: JSON.stringify(payload) }));
  }
}

export function fakeFetcher() {
  const fetch = vi.fn<HaFetcher["fetch"]>();
  return { fetcher: { fetch } satisfies HaFetcher, fetch };
}

export function mockSocket(fetch: ReturnType<typeof fakeFetcher>["fetch"], ws: FakeWebSocket) {
  return fetch.mockResolvedValueOnce({ status: 101, webSocket: ws } as unknown as Response);
}

const now = "2026-01-01T00:00:00+00:00";
export const st = (entity_id: string, state: string, attributes: Record<string, unknown> = {}) => ({
  entity_id, state, attributes, last_changed: now, last_updated: now,
});

export type WsHandler = (type: string, payload: Record<string, unknown>) => unknown;
export type RestHandler = (request: { method: string; path: string; body?: unknown; query?: Record<string, unknown> }) => unknown;

export interface StubOptions {
  states?: ReturnType<typeof st>[];
  ws?: WsHandler;
  rest?: RestHandler;
  entries?: unknown[];
  events?: unknown[];
}

/** A Session over stub HA transports; `ws` and `rest` handlers answer by command or path. */
export function stubSession(options: StubOptions = {}) {
  const wsCalls: { type: string; payload: Record<string, unknown> }[] = [];
  const restCalls: { method: string; path: string; body?: unknown; query?: Record<string, unknown> }[] = [];
  const wsHandler = options.ws ?? (() => ({}));
  const restHandler = options.rest ?? (() => ({}));
  const ws: WsLike = {
    command: vi.fn(async (type: string, payload: Record<string, unknown> = {}) => {
      wsCalls.push({ type, payload });
      const out = wsHandler(type, payload);
      if (out instanceof Error) throw out;
      return out as never;
    }),
    collect: vi.fn(async () => options.events ?? []),
    close: vi.fn(),
  };
  const callService = vi.fn(async (..._args: unknown[]) => ({ changed: [], response: undefined as unknown }));
  const client = {
    getStates: vi.fn(async () => options.states ?? []),
    getRegistry: vi.fn(async () => ({ areas: [], hidden: [] })),
    listExposedEntities: vi.fn(async () => []),
    getServices: vi.fn(async () => []),
    getConfig: vi.fn(async () => ({})),
    getConfigEntries: vi.fn(async () => options.entries ?? []),
    callService,
    raw: vi.fn(async (req: { method: string; path: string; body?: unknown; query?: Record<string, unknown> }) => {
      restCalls.push(req);
      const out = restHandler(req);
      if (out instanceof Error) throw out;
      return out;
    }),
  } as unknown as HomeAssistantClient;
  const catalog = new EntityCatalog(client, "conversation");
  const journal = new MemoryJournal();
  const session: Session = buildSession({ client, catalog, ws, journal });
  return { session, ws, wsCalls, restCalls, callService, journal, client };
}
