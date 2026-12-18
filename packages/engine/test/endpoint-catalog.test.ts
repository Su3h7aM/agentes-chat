import { afterAll, beforeAll, expect, test } from "bun:test";
import { enableModelFeeds } from "@agenteschat/providers";
import { enrichListedModel, indexEndpointCatalog, loadEndpointCatalog } from "../src/endpoint-catalog";

// The server's switch (`MODEL_FEEDS`): these reads go to the fetch each test hands in.
const feeds = (async () => new Response("", { status: 404 })) as unknown as typeof fetch;
beforeAll(() => enableModelFeeds(feeds));
afterAll(() => enableModelFeeds(null));

const fixture = {
  alpha: {
    api: "https://alpha.example/v1",
    models: {
      m: {
        limit: { context: 128_000, output: 16_000 },
        cost: { input: 1.5, output: 2.5, cache_read: 0.25, cache_write: 0.5 },
        modalities: { input: ["text", "image"] },
        reasoning_options: [{ type: "effort", values: ["high", "low", "xhigh"] }],
      },
    },
  },
  beta: {
    api: "https://beta.example/v1",
    models: {
      shared: { limit: { context: 64_000 }, cost: { input: 7, output: 7 }, modalities: { input: ["text"] } },
    },
  },
};

test("the catalog fills missing limits, prices, modalities and efforts; the endpoint's own values win", () => {
  const catalog = indexEndpointCatalog(fixture);
  const filled = enrichListedModel({ id: "m" }, "https://alpha.example/v1/proxy", catalog);
  expect(filled).toEqual({
    id: "m",
    contextWindow: 128_000,
    maxOutputTokens: 16_000,
    prices: { input: 1.5, output: 2.5, cacheRead: 0.25, cacheWrite: 0.5 },
    image: true,
    pdf: false,
    efforts: ["low", "high", "xhigh"],
  });
  const own = enrichListedModel(
    { id: "m", contextWindow: 999, prices: { input: 5 }, image: false },
    "https://alpha.example/v1",
    catalog,
  );
  expect(own).toMatchObject({
    contextWindow: 999,
    maxOutputTokens: 999,
    efforts: ["low", "high", "xhigh"],
    prices: { input: 5, output: 2.5, cacheRead: 0.25, cacheWrite: 0.5 },
    image: false,
    pdf: false,
  });
});

test("an unidentified bare name never borrows another provider's metadata; an explicit hint identifies it", () => {
  const catalog = indexEndpointCatalog(fixture);
  const unknown = enrichListedModel({ id: "shared" }, "https://gateway.example/v1", catalog);
  expect(unknown).toEqual({ id: "shared" });
  const hinted = enrichListedModel({ id: "shared" }, "https://gateway.example/v1", catalog, { ownedBy: "beta" });
  expect(hinted).toMatchObject({ contextWindow: 64_000, prices: { input: 7, output: 7 }, image: false, pdf: false });
});

test("concurrent discoveries share one catalog download", async () => {
  let calls = 0;
  const read = (async () => {
    calls++;
    return Response.json(fixture);
  }) as unknown as typeof fetch;
  const [first, second] = await Promise.all([loadEndpointCatalog(read), loadEndpointCatalog(read)]);
  expect(first?.providers).toHaveLength(2);
  expect(second).toBe(first);
  expect(calls).toBe(1);
});

test("MODEL_FEEDS=off never reads models.dev", async () => {
  let reads = 0;
  enableModelFeeds(null);
  const read = (async () => {
    reads++;
    return Response.json(fixture);
  }) as unknown as typeof fetch;
  expect(await loadEndpointCatalog(read)).toBeUndefined();
  expect(reads).toBe(0);
  enableModelFeeds(feeds);
});
