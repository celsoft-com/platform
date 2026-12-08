// A plan's live mockup: the real pages, with every request answered from mock data.
// @ts-expect-error resolved by vite.mockup.config.ts to the JSON file the build was given
import mock from "mockup-data";

const { path, routes } = mock as { path: string; routes: Record<string, unknown> };

window.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url, location.href);
  const method = init?.method ?? "GET";
  const body = routes[`${method} ${url.pathname}`] ?? routes[url.pathname] ?? (method === "GET" ? { error: `No mock for ${url.pathname}.` } : { done: [] });
  return new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
};

history.replaceState(null, "", path);

await import("../src/client/main.ts");
