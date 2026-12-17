import { loadConfig, type Config } from "../src/config";
import { createApp } from "../src/app";
import type { Deps } from "../src/deps";
import { RateLimiter } from "../src/http/security";
import { MemoryStore } from "../src/store/memory";

export const ORIGIN = "https://app.nullpools.test";

export interface Harness {
  deps: Deps;
  app: ReturnType<typeof createApp>;
  store: MemoryStore;
  clock: { ms: number };
  calls: Array<{ url: string; init?: RequestInit }>;
  respond: (handler: (url: string, init?: RequestInit) => Response | Promise<Response>) => void;
}

export function harness(env: Record<string, string> = {}): Harness {
  const config: Config = loadConfig({
    NODE_ENV: "test",
    ALLOWED_ORIGINS: ORIGIN,
    ...env,
  });
  const store = new MemoryStore();
  const clock = { ms: 1_800_000_000_000 };
  const calls: Harness["calls"] = [];
  let handler: (url: string, init?: RequestInit) => Response | Promise<Response> = () => new Response("not mocked", { status: 500 });
  const fetchMock = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, ...(init ? { init } : {}) });
    return await handler(url, init);
  }) as typeof fetch;
  const deps: Deps = { config, store, limiter: new RateLimiter(() => clock.ms), fetch: fetchMock, now: () => clock.ms };
  return { deps, app: createApp(deps), store, clock, calls, respond: (h) => (handler = h) };
}

export const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

export function post(h: Harness, path: string, body: unknown, headers: Record<string, string> = {}) {
  return h.app.request(path, {
    method: "POST",
    headers: { "content-type": "application/json", origin: ORIGIN, ...headers },
    body: JSON.stringify(body),
  });
}
