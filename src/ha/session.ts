import { createHostFns } from "../codemode/host";
import { D1Journal, MemoryJournal, type Journal } from "../journal";
import type { HomeAssistantClient } from "./api";
import type { EntityCatalog } from "./catalog";
import { getContext, type HaEnv } from "./context";
import type { CollectOptions, CommandOptions } from "./ws";

export interface WsLike {
  command<T = unknown>(type: string, payload?: Record<string, unknown>, options?: CommandOptions): Promise<T>;
  collect(type: string, payload?: Record<string, unknown>, options?: CollectOptions): Promise<unknown[]>;
  close(): void;
}

export type CoreFns = ReturnType<typeof createHostFns>;

/** Everything one `execute` run can reach: HA over REST and WebSocket, the catalog, the undo journal. */
export interface Session {
  client: HomeAssistantClient;
  catalog: EntityCatalog;
  ws: WsLike;
  journal: Journal;
  core: CoreFns;
  close(): void;
}

export interface SessionEnv extends HaEnv {
  JOURNAL?: D1Database;
}

export function buildSession(parts: { client: HomeAssistantClient; catalog: EntityCatalog; ws: WsLike; journal: Journal }): Session {
  return { ...parts, core: createHostFns(parts.catalog, parts.client), close: () => parts.ws.close() };
}

export async function createSession(env: SessionEnv): Promise<Session> {
  const { client, catalog } = await getContext(env);
  const journal = env.JOURNAL ? new D1Journal(env.JOURNAL) : new MemoryJournal();
  return buildSession({ client, catalog, ws: client.socket(), journal });
}
