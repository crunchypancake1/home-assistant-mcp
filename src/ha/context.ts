import { HomeAssistantClient } from "./api";
import { EntityCatalog } from "./catalog";
import { globalFetcher, type HaFetcher } from "./fetcher";

export const DEFAULT_ASSISTANT = "conversation";

export interface HaContext {
  client: HomeAssistantClient;
  catalog: EntityCatalog;
}

export interface HaEnv {
  HA_URL: string;
  HA_TOKEN: { get(): Promise<string> };
  HA_ASSISTANT?: string;
}

// One catalog per isolate, so its caches span requests.
let current: { key: string; context: HaContext } | null = null;

export async function getContext(env: HaEnv): Promise<HaContext> {
  const token = await env.HA_TOKEN.get();
  const assistant = env.HA_ASSISTANT?.trim() || DEFAULT_ASSISTANT;
  const fetcher: HaFetcher = globalFetcher;
  const key = `${env.HA_URL}\n${assistant}\n${token}`;
  if (current?.key === key) return current.context;
  const client = new HomeAssistantClient(env.HA_URL, token, fetcher);
  const context = { client, catalog: new EntityCatalog(client, assistant) };
  current = { key, context };
  return context;
}
