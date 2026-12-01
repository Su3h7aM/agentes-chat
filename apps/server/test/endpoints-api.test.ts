import { afterEach, expect, test } from "bun:test";
import { enableModelListing } from "@agenteschat/engine";
import { customModelId } from "@agenteschat/providers";
import { browser, createTestServer, joinByInvitation, seedOrg, signUp, type TestServer } from "./harness";

let t: TestServer;
afterEach(() => {
  enableModelListing(null);
  return t.close();
});

/** A gateway's model list, as `GET /v1/models` answers. */
const gatewayList = (async (url: string | URL | Request) =>
  String(url) === "https://gw.example/v1/models"
    ? Response.json({
        data: [
          {
            id: "llama-4",
            limit: { context: 1_000_000, output: 384_000 },
            capabilities: { reasoning: { effort: ["low", "high", "max"] } },
            api: { "chat-completions": { compatibility: { reasoning_field: "reasoning_content" } } },
          },
          { id: "qwen-3" },
        ],
      })
    : new Response("not found", { status: 404 })) as unknown as typeof fetch;

const resolveHost = async (host: string) => (host === "inside.example" ? ["10.0.0.7"] : ["93.184.216.34"]);

const endpoint = {
  style: "openai",
  baseURL: "https://gw.example/v1",
  models: [
    { id: "llama-4", prices: { input: 1, output: 2 }, overrides: { efforts: ["low", "high"] } },
    { id: "qwen-3" },
  ],
};

test("an endpoint: its list, saved with a test per model, its models in the pickers, admins only", async () => {
  t = await createTestServer({ http: gatewayList, resolveHost });
  enableModelListing({ keyWrappers: () => [t.adapters.keyWrapper], fetch: gatewayList, endpointFetch: gatewayList });
  const owner = browser(t);
  await signUp(owner, "owner@example.com");
  const { orgId } = await seedOrg(owner);
  const api = (path: string, init?: Parameters<typeof owner>[1]) =>
    owner(`/api/app/organizations/${orgId}${path}`, init);

  const listed = await api("/credentials/endpoint-models", {
    json: { style: "openai", baseURL: "https://gw.example/v1/", apiKey: "gw-key-1234567" },
  });
  expect(await listed.json()).toEqual({
    baseURL: "https://gw.example/v1",
    listingStyle: "openai",
    models: [
      {
        id: "llama-4",
        apiCheckedAt: expect.any(String),
        discovered: {
          contextWindow: { source: "endpoint", value: 32_000, discoveredAt: expect.any(String) },
          prices: { input: { source: "endpoint", value: 2, discoveredAt: expect.any(String) } },
        },
      },
      { id: "qwen-3", apiCheckedAt: expect.any(String) },
    ],
  });

  const created = await api("/credentials", {
    json: { provider: "custom", label: "OpenGateway", apiKey: "gw-key-1234567", endpoint },
  });
  expect(created.status).toBe(201);
  const key = (await created.json()) as {
    id: string;
    keyHint: string;
    endpoint: { models: { id: string; prices?: { input: number }; check?: string }[] };
    checks: { model: string; check: string }[];
  };
  expect(JSON.stringify(key)).not.toContain("gw-key-1234567");
  // The fake model answers in text: the endpoint works, without tools.
  expect(key.checks).toEqual([
    { model: "llama-4", check: "no_tools" },
    { model: "qwen-3", check: "no_tools" },
  ]);
  expect(key.endpoint.models[0]?.prices?.input).toBe(1);

  const rediscovered = await api("/credentials/endpoint-models", { json: { credentialId: key.id } });
  expect(rediscovered.status).toBe(200);
  expect(await rediscovered.json()).toMatchObject({ models: [{ id: "llama-4" }, { id: "qwen-3" }] });
  const probe = await api(`/credentials/${key.id}/probe`, { json: { models: ["qwen-3"] } });
  expect(probe.status).toBe(200);
  const probeResult = (await probe.json()) as { models: { id: string; discovered?: unknown }[] };
  expect(probeResult.models[1]).toMatchObject({ id: "qwen-3" });
  expect(probeResult.models[1]?.discovered).toBeUndefined();

  const models = (await (await owner("/api/app/models")).json()) as {
    models: { id: string; provider: string; endpoint?: { credentialId: string; name: string }; unpriced?: boolean }[];
  };
  const llama = models.models.find((m) => m.id === customModelId(key.id, "llama-4"));
  expect(llama).toMatchObject({
    provider: "custom",
    endpoint: { credentialId: key.id, name: "OpenGateway" },
    efforts: ["low", "high"],
  });
  expect(llama?.unpriced).toBeUndefined();
  expect(models.models.find((m) => m.id === customModelId(key.id, "qwen-3"))?.unpriced).toBe(true);
  const orgModels = (await (await api("/models")).json()) as { models: { id: string; available: boolean }[] };
  expect(orgModels.models.find((m) => m.id === customModelId(key.id, "llama-4"))).toMatchObject({
    contextWindow: 1_000_000,
    efforts: ["low", "high", "max"],
  });
  expect(orgModels.models.find((m) => m.id === customModelId(key.id, "qwen-3"))?.available).toBe(true);

  const overrides = {
    contextWindow: 64_000,
    image: false,
    pdf: true,
    efforts: ["medium", "xhigh"],
    prices: { input: 0, output: 0.125 },
  };
  const changed = await api(`/credentials/${key.id}/models`, {
    method: "PUT",
    json: { models: [{ id: "qwen-3", prices: { input: 0.5, output: 1 }, overrides }] },
  });
  expect(changed.status).toBe(200);
  expect(((await changed.json()) as { models: unknown[] }).models).toEqual([
    {
      id: "qwen-3",
      prices: { input: 0.5, output: 1, cacheRead: 0.5, cacheWrite: 0.5 },
      overrides,
      check: "no_tools",
    },
  ]);

  const invalidEfforts = await api(`/credentials/${key.id}/models`, {
    method: "PUT",
    json: { models: [{ id: "qwen-3", overrides: { efforts: [] } }] },
  });
  expect(invalidEfforts.status).toBe(400);
  const updatedModels = (await (await owner("/api/app/models")).json()) as {
    models: { id: string; efforts?: string[] }[];
  };
  expect(updatedModels.models.find((m) => m.id === customModelId(key.id, "qwen-3"))?.efforts).toEqual([
    "medium",
    "xhigh",
  ]);

  // A member neither lists, adds nor changes one.
  const member = await joinByInvitation(t, owner, orgId, "bia@example.com");
  const asMember = (path: string, init?: Parameters<typeof member>[1]) =>
    member(`/api/app/organizations/${orgId}${path}`, init);
  expect(
    (await asMember("/credentials/endpoint-models", { json: { style: "openai", baseURL: "https://gw.example/v1" } }))
      .status,
  ).toBe(403);
  expect(
    (await asMember("/credentials", { json: { provider: "custom", label: "x", apiKey: "", endpoint } })).status,
  ).toBe(403);
  expect((await asMember(`/credentials/${key.id}/models`, { method: "PUT", json: { models: [] } })).status).toBe(403);
});

test("on the Cloud's rules: http, internal and private addresses are refused", async () => {
  t = await createTestServer({ http: gatewayList, resolveHost, env: { MODEL_ENDPOINTS_PRIVATE: "false" } });
  const owner = browser(t);
  await signUp(owner, "owner@example.com");
  const { orgId } = await seedOrg(owner);
  for (const baseURL of [
    "http://gw.example/v1",
    "https://localhost:11434/v1",
    "https://inside.example/v1",
    "https://169.254.169.254/v1",
  ]) {
    const listed = await owner(`/api/app/organizations/${orgId}/credentials/endpoint-models`, {
      json: { style: "openai", baseURL },
    });
    expect(listed.status).toBe(400);
    const saved = await owner(`/api/app/organizations/${orgId}/credentials`, {
      json: { provider: "custom", label: "x", apiKey: "k-12345678", endpoint: { ...endpoint, baseURL } },
    });
    expect(saved.status).toBe(400);
  }
});

test("legacy model writes retain newer per-field discovery and return converted prices", async () => {
  t = await createTestServer({ http: gatewayList, resolveHost });
  const owner = browser(t);
  await signUp(owner, "legacy@example.com");
  const { orgId } = await seedOrg(owner);
  const api = (path: string, init?: Parameters<typeof owner>[1]) =>
    owner(`/api/app/organizations/${orgId}${path}`, init);
  const date = "2026-01-01T00:00:00.000Z";
  const created = await api("/credentials", {
    json: {
      provider: "custom",
      label: "gateway",
      apiKey: "key",
      endpoint: {
        style: "openai",
        baseURL: "https://gw.example/v1",
        models: [
          {
            id: "m",
            discovered: {
              contextWindow: { value: 32000, source: "endpoint", discoveredAt: date },
              prices: {
                input: { value: 0, source: "endpoint", discoveredAt: date },
                output: { value: 1.5, source: "endpoint", discoveredAt: date },
              },
            },
          },
        ],
      },
    },
  });
  expect(created.status).toBe(201);
  const key = (await created.json()) as { id: string };
  const changed = await api(`/credentials/${key.id}/models`, {
    method: "PUT",
    json: {
      models: [
        {
          id: "m",
          discovered: {
            discoveredAt: "2026-02-01T00:00:00.000Z",
            limits: { source: "catalog", value: { contextWindow: 1000, maxOutputTokens: 2000 } },
            prices: { source: "catalog", value: { input: 5, cacheRead: 0.25 } },
            image: { source: "probe", value: false },
          },
        },
      ],
    },
  });
  expect(changed.status).toBe(200);
  const result = (await changed.json()) as { models: { discovered: unknown }[] };
  expect(result.models[0]?.discovered).toEqual({
    contextWindow: { value: 32000, source: "endpoint", discoveredAt: date },
    maxOutputTokens: { value: 2000, source: "catalog", discoveredAt: "2026-02-01T00:00:00.000Z" },
    prices: {
      input: { value: 0, source: "endpoint", discoveredAt: date },
      output: { value: 1.5, source: "endpoint", discoveredAt: date },
      cacheRead: { value: 0.25, source: "catalog", discoveredAt: "2026-02-01T00:00:00.000Z" },
    },
    image: { source: "probe", value: false, discoveredAt: "2026-02-01T00:00:00.000Z" },
  });
});

test("discovered prices round-trip nano units without rounding to whole dollars", async () => {
  t = await createTestServer({ http: gatewayList, resolveHost });
  const { modelIn, modelOut } = await import("../src/routes/app/credential-view");
  const discoveredAt = "2026-01-01T00:00:00.000Z";
  const stored = {
    id: "m",
    discovered: {
      prices: {
        input: { value: 1234567, source: "endpoint" as const, discoveredAt },
        output: { value: 1, source: "catalog" as const, discoveredAt },
      },
    },
  };
  expect(modelIn(modelOut(stored))).toEqual(stored);
});

test("model API schema preserves future model fields", async () => {
  t = await createTestServer({ http: gatewayList, resolveHost });
  const { EndpointModel } = await import("../src/routes/app/schemas");
  const { modelIn } = await import("../src/routes/app/credential-view");
  expect(modelIn(EndpointModel.parse({ id: "m", futureSetting: { enabled: true } })) as unknown).toEqual({
    id: "m",
    futureSetting: { enabled: true },
  });
});

test("an agent's endpoint model and key: long ids on every route, each refusal with its code", async () => {
  t = await createTestServer({ http: gatewayList, resolveHost });
  const owner = browser(t);
  await signUp(owner, "pairs@example.com");
  const { orgId, agentId, credentialId } = await seedOrg(owner);
  const api = (path: string, init?: Parameters<typeof owner>[1]) =>
    owner(`/api/app/organizations/${orgId}${path}`, init);
  // The longest id an endpoint takes: 200 characters, 244 with its prefix.
  const long = `vendor/${"m".repeat(193)}`;
  const addEndpoint = async (label: string, baseURL: string, models: { id: string }[]) => {
    const res = await api("/credentials", {
      json: { provider: "custom", label, apiKey: "gw-key-1234567", endpoint: { ...endpoint, baseURL, models } },
    });
    expect(res.status).toBe(201);
    return ((await res.json()) as { id: string }).id;
  };
  const gw = await addEndpoint("one", "https://gw.example/v1", [{ id: long }, { id: "short" }]);
  const other = await addEndpoint("two", "https://gw.example/two/v1", [{ id: "short" }]);
  const model = customModelId(gw, long);
  expect(model.length).toBe(244);

  const patched = await api(`/agents/${agentId}`, { method: "PATCH", json: { model } });
  expect(patched.status).toBe(200);
  const read = async () => {
    const { agents } = (await (await api("/agents")).json()) as {
      agents: { id: string; model: string; credentialId?: string | null }[];
    };
    return agents.find((a) => a.id === agentId);
  };
  expect((await read())?.model).toBe(model);
  const made = await api("/agents", { json: { name: "Long", handle: "long", model } });
  expect(made.status).toBe(201);
  expect(await made.json()).toMatchObject({ model });
  const setup = await api("/agent-setup", {
    json: { setup: { brain: "model", model, key: null }, agentIds: [agentId], preview: true },
  });
  expect(setup.status).toBe(200);
  expect(await setup.json()).toMatchObject({ results: [{ agentId, status: "same" }] });
  const tooLong = await api(`/agents/${agentId}`, { method: "PATCH", json: { model: `${model}m` } });
  expect(await tooLong.json()).toMatchObject({ error: { code: "invalid_request" } });
  // The brain route takes the id too; what it says of an API brain's model is the engine's, not the schema's.
  const brain = await api(`/agents/${agentId}/brain`, { method: "PUT", json: { brain: "model", model } });
  expect(await brain.text()).not.toContain("too_long");

  for (const [json, code] of [
    [{ model: customModelId(gw, "gone") }, "endpoint.model_removed"],
    [{ model, credentialId: other }, "endpoint.model_other_key"],
    [{ model: "claude-sonnet-5-5", credentialId: gw }, "agent.key_provider_mismatch"],
  ] as const) {
    const res = await api(`/agents/${agentId}`, { method: "PATCH", json });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: { code } });
  }
  expect((await read())?.model).toBe(model);
  // A key alone: the model follows it.
  const moved = await api(`/agents/${agentId}`, { method: "PATCH", json: { credentialId } });
  expect(await moved.json()).toMatchObject({ model: "auto" });
});

test("efforts: refused with their code, legacy discovery accepted, the same on both model lists", async () => {
  t = await createTestServer({ http: gatewayList, resolveHost });
  const owner = browser(t);
  await signUp(owner, "efforts@example.com");
  const { orgId } = await seedOrg(owner);
  const api = (path: string, init?: Parameters<typeof owner>[1]) =>
    owner(`/api/app/organizations/${orgId}${path}`, init);
  const discoveredAt = "2026-01-01T00:00:00.000Z";
  const created = await api("/credentials", {
    json: {
      provider: "custom",
      label: "gateway",
      apiKey: "key",
      endpoint: {
        style: "openai",
        baseURL: "https://gw.example/v1",
        models: [
          {
            id: "legacy",
            discovered: {
              discoveredAt,
              limits: { source: "endpoint", value: { contextWindow: 1000 } },
              efforts: { source: "endpoint", value: ["none", "MAX", "low", "low", "ultra"] },
            },
          },
          { id: "unknown" },
        ],
      },
    },
  });
  expect(created.status).toBe(201);
  const key = (await created.json()) as { id: string; endpoint: { models: { discovered?: unknown }[] } };
  expect(key.endpoint.models[0]?.discovered).toMatchObject({
    efforts: { source: "endpoint", value: ["none", "max", "low"], discoveredAt },
  });

  for (const efforts of [[], ["low", "low"], ["minimal"], ["ultra"]]) {
    const json = { models: [{ id: "unknown", overrides: { efforts } }] };
    const changed = await api(`/credentials/${key.id}/models`, { method: "PUT", json });
    expect(changed.status).toBe(400);
    expect(await changed.json()).toMatchObject({ error: { code: "endpoint.efforts" } });
    const saved = await api("/credentials", {
      json: { provider: "custom", label: "x", apiKey: "k", endpoint: { ...endpoint, models: json.models } },
    });
    expect(await saved.json()).toMatchObject({ error: { code: "endpoint.efforts" } });
  }

  const lists = await Promise.all(
    [owner("/api/app/models"), api("/models")].map(async (res) => {
      const { models } = (await (await res).json()) as { models: { id: string; efforts?: string[] }[] };
      return new Map(models.map((m) => [m.id, m.efforts]));
    }),
  );
  for (const list of lists) {
    // Only the levels the apps offer, weakest first.
    expect(list.get(customModelId(key.id, "legacy"))).toEqual(["low", "max"]);
    expect(list.has(customModelId(key.id, "unknown"))).toBe(true);
    expect(list.get(customModelId(key.id, "unknown"))).toBeUndefined();
    expect(list.get("claude-sonnet-5-5")).toEqual(["low", "medium", "high", "xhigh", "max"]);
  }
});

test("endpoint-models extracts dynamic multi-schema capabilities including efforts, pricing, and modalities", async () => {
  const http = (async (url: string | URL | Request) => {
    if (String(url).includes("models.dev")) return Response.json({});
    return Response.json({
      data: [
        {
          id: "claude-opus-5-5",
          display_name: "Claude Opus 5.5",
          max_input_tokens: 200_000,
          max_tokens: 64_000,
          capabilities: {
            image_input: { supported: true },
            pdf_input: { supported: true },
            effort: {
              supported: true,
              low: { supported: true },
              medium: { supported: true },
              high: { supported: true },
              max: { supported: true },
            },
          },
        },
        {
          id: "glm-5.3",
          recommended_api: "chat-completions",
          limit: { context: 1_000_000, output: 131_072 },
          cost: { text: { input: { price: 1.4, cache: { read: 0.26 } }, output: { price: 4.4 } } },
          modalities: { input: ["text", "image/jpeg", "application/pdf"] },
          capabilities: { reasoning: { supported: true, effort: ["low", "high", "max"] } },
        },
      ],
    });
  }) as unknown as typeof fetch;
  t = await createTestServer({ http, resolveHost, env: { ALLOW_SIGNUP: "true" } });
  const owner = browser(t);
  await signUp(owner, "dynamic-models@example.com");
  const { orgId } = await seedOrg(owner);
  const res = await owner(`/api/app/organizations/${orgId}/credentials/endpoint-models`, {
    json: { style: "openai", baseURL: "https://custom-proxy.example/v1", apiKey: "k" },
  });
  expect(res.status).toBe(200);
  const body = (await res.json()) as {
    models: { id: string; label?: string; discovered?: Record<string, unknown> }[];
  };
  expect(body.models[0]).toMatchObject({
    id: "claude-opus-5-5",
    label: "Claude Opus 5.5",
    discovered: {
      contextWindow: { source: "endpoint", value: 200_000 },
      maxOutputTokens: { source: "endpoint", value: 64_000 },
      image: { source: "endpoint", value: true },
      pdf: { source: "endpoint", value: true },
      efforts: { source: "endpoint", value: ["low", "medium", "high", "max"] },
    },
  });
  expect(body.models[1]).toMatchObject({
    id: "glm-5.3",
    discovered: {
      api: { source: "endpoint", value: "chat" },
      contextWindow: { source: "endpoint", value: 1_000_000 },
      maxOutputTokens: { source: "endpoint", value: 131_072 },
      prices: {
        input: { source: "endpoint", value: 1.4 },
        output: { source: "endpoint", value: 4.4 },
        cacheRead: { source: "endpoint", value: 0.26 },
      },
      image: { source: "endpoint", value: true },
      pdf: { source: "endpoint", value: true },
      efforts: { source: "endpoint", value: ["low", "high", "max"] },
    },
  });
});
