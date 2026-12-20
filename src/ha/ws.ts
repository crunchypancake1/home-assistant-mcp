import { HaApiError } from "./errors";
import type { HaFetcher } from "./fetcher";

const DEFAULT_TIMEOUT_MS = 15_000;
const CONNECT_TIMEOUT_MS = 8_000;
const MAX_COLLECTED = 200;

interface Pending {
  resolve(value: unknown): void;
  reject(error: Error): void;
  timer: ReturnType<typeof setTimeout>;
}

export interface CommandOptions {
  timeoutMs?: number;
}

export interface CollectOptions {
  /** How long to listen for events after the subscription is confirmed. */
  seconds?: number;
  max?: number;
}

type Listener = (event: unknown) => void;

interface Socket {
  accept(): void;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: string, listener: Listener): void;
}

function wsError(message: string): HaApiError {
  return new HaApiError(0, "/api/websocket", message);
}

/** One authenticated Home Assistant WebSocket; commands are multiplexed by message id. */
export class HaSocket {
  private socket: Socket | null = null;
  private connecting: Promise<void> | null = null;
  private nextId = 1;
  private readonly pending = new Map<number, Pending>();
  private readonly subscribers = new Map<number, (event: unknown) => void>();
  private closed = false;

  constructor(
    private readonly origin: string,
    private readonly token: string,
    private readonly fetcher: HaFetcher,
  ) {}

  connect(): Promise<void> {
    this.connecting ??= this.open();
    return this.connecting;
  }

  private async open(): Promise<void> {
    const res = await this.fetcher.fetch(`${this.origin}/api/websocket`, { headers: { Upgrade: "websocket" } });
    const ws = (res as unknown as { webSocket?: Socket | null }).webSocket;
    if (!ws) throw new HaApiError(res.status, "/api/websocket", `WebSocket handshake refused (HTTP ${res.status})`);

    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(wsError(`timed out after ${CONNECT_TIMEOUT_MS}ms`)), CONNECT_TIMEOUT_MS);
      let authed = false;
      const settle = (fn: () => void) => {
        clearTimeout(timer);
        fn();
      };

      ws.addEventListener("message", (event) => {
        const data = (event as { data?: unknown }).data;
        if (typeof data !== "string") return;
        let msg: Record<string, unknown>;
        try {
          msg = JSON.parse(data) as Record<string, unknown>;
        } catch {
          return;
        }
        switch (msg["type"]) {
          case "auth_required":
            ws.send(JSON.stringify({ type: "auth", access_token: this.token }));
            return;
          case "auth_ok":
            authed = true;
            settle(resolve);
            return;
          case "auth_invalid":
            settle(() => reject(wsError("WebSocket auth rejected — HA_TOKEN is not valid for the WebSocket API")));
            return;
          default:
            if (authed) this.dispatch(msg);
        }
      });
      ws.addEventListener("error", () => {
        settle(() => reject(wsError("WebSocket error")));
        this.failAll("WebSocket error");
      });
      ws.addEventListener("close", () => {
        settle(() => reject(wsError("WebSocket closed before authentication finished")));
        this.failAll("WebSocket closed");
      });
      this.socket = ws;
      ws.accept();
    });
  }

  private dispatch(msg: Record<string, unknown>): void {
    const id = msg["id"];
    if (typeof id !== "number") return;
    if (msg["type"] === "event") {
      this.subscribers.get(id)?.(msg["event"]);
      return;
    }
    if (msg["type"] !== "result") return;
    const pending = this.pending.get(id);
    if (!pending) return;
    this.pending.delete(id);
    clearTimeout(pending.timer);
    if (msg["success"] === true) {
      pending.resolve(msg["result"]);
      return;
    }
    const err = msg["error"] as { message?: string; code?: string } | undefined;
    pending.reject(new HaApiError(0, "/api/websocket", err?.message ?? err?.code ?? "unknown error"));
  }

  private failAll(message: string): void {
    for (const [id, pending] of this.pending) {
      clearTimeout(pending.timer);
      pending.reject(wsError(message));
      this.pending.delete(id);
    }
  }

  private submit(type: string, payload: Record<string, unknown>, timeoutMs: number): { id: number; done: Promise<unknown> } {
    const id = this.nextId++;
    const done = new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(wsError(`${type} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
    });
    this.socket!.send(JSON.stringify({ ...payload, id, type }));
    return { id, done };
  }

  async command<T = unknown>(type: string, payload: Record<string, unknown> = {}, options: CommandOptions = {}): Promise<T> {
    if (this.closed) throw wsError("the WebSocket session is closed");
    await this.connect();
    const { done } = this.submit(type, payload, options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    try {
      return (await done) as T;
    } catch (err) {
      if (err instanceof HaApiError && err.status === 0 && !err.message.startsWith(type)) {
        throw new HaApiError(0, "/api/websocket", `${type} failed: ${err.message}`);
      }
      throw err;
    }
  }

  /** Subscribes with `type`, gathers event frames for a while, then unsubscribes. */
  async collect(type: string, payload: Record<string, unknown> = {}, options: CollectOptions = {}): Promise<unknown[]> {
    if (this.closed) throw wsError("the WebSocket session is closed");
    await this.connect();
    const seconds = options.seconds ?? 5;
    const max = Math.min(options.max ?? MAX_COLLECTED, MAX_COLLECTED);
    const events: unknown[] = [];
    let wake: () => void = () => {};
    const full = new Promise<void>((resolve) => (wake = resolve));

    const nextId = this.nextId;
    this.subscribers.set(nextId, (event) => {
      events.push(event);
      if (events.length >= max) wake();
    });
    const { id, done } = this.submit(type, payload, DEFAULT_TIMEOUT_MS);
    try {
      try {
        await done;
      } catch (err) {
        throw new HaApiError(0, "/api/websocket", `${type} failed: ${err instanceof Error ? err.message : String(err)}`);
      }
      await Promise.race([full, new Promise<void>((resolve) => setTimeout(resolve, seconds * 1000))]);
    } finally {
      this.subscribers.delete(id);
      if (!this.closed) {
        const unsubscribe = this.submit("unsubscribe_events", { subscription: id }, 5_000);
        unsubscribe.done.catch(() => {});
      }
    }
    return events;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.failAll("WebSocket closed");
    try {
      this.socket?.close(1000, "done");
    } catch {
      // Already closing; nothing to clean up.
    }
  }
}
