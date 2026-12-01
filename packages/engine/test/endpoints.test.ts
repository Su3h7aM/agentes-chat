import { afterEach, describe, expect, test } from "bun:test";
import { noPlatformCredentials } from "@agenteschat/adapters";
import { eq, schema } from "@agenteschat/db";
import {
  contextWindowOf,
  createCustomProvider,
  customModelId,
  type EndpointApi,
  MODEL_CATALOG,
  ProviderError,
} from "@agenteschat/providers";
import { scripted, sse } from "../../providers/test/scripted";
import {
  agentAiState,
  allowsPrivateEndpoints,
  applyAgentSetup,
  BudgetExceededError,
  backfillEndpointCatalog,
  checkCredential,
  checkEndpoint,
  cleanEndpointModels,
  createAgent,
  createCredential,
  createModelGateway,
  type EndpointModel,
  enableModelListing,
  endpointAddress,
  endpointPricesFromUsd,
  invalidateDefaults,
  listCredentials,
  listEndpoint,
  type ModelGateway,
  modelInfoFor,
  pickerEndpoint,
  pickerModels,
  rediscoverAllEndpoints,
  revokeCredential,
  rotateCredential,
  updateAgent,
  updateEndpointModels,
} from "../src";
import { turnEffort } from "../src/brains/model";
import { addMember, type Fixture, setup } from "./fixtures";

let f: Fixture;
afterEach(() => {
  enableModelListing(null);
  return f?.close();
});

/** DNS as a test sees it: `gw.example` is public, `inside.example` resolves to a private address. */
const resolveHost = async (host: string) =>
  host === "inside.example" ? ["10.0.0.7"] : host === "meta.example" ? ["169.254.169.254"] : ["93.184.216.34"];
const cloud = { allowPrivate: false, resolveHost };
const selfHost = { allowPrivate: true, resolveHost };

const addEndpoint = (
  fx: Fixture,
  models: EndpointModel[] = [{ id: "llama-4", prices: endpointPricesFromUsd({ input: 1, output: 2 }) }],
) =>
  createCredential(
    fx.db,
    fx.keyWrapper,
    fx.owner.id,
    fx.org.id,
    {
      provider: "custom",
      label: "OpenGateway",
      apiKey: "gw-key-1234567",
      endpoint: { style: "openai", baseURL: "https://gw.example/v1/chat/completions/", models },
    },
    { net: cloud },
  );

describe("the address", () => {
  test("the Cloud refuses http, internal names, private and metadata addresses; self-host allows them", async () => {
    for (const raw of [
      "http://gw.example/v1",
      "https://localhost:11434/v1",
      "https://inside.example/v1",
      "https://meta.example/v1",
      "https://10.1.2.3/v1",
    ]) {
      await expect(endpointAddress(raw, "openai", cloud)).rejects.toThrow();
    }
    expect(await endpointAddress("http://localhost:11434/v1/", "openai", selfHost)).toBe("http://localhost:11434/v1");
    await expect(endpointAddress("ftp://x.example", "openai", selfHost)).rejects.toThrow();
    await expect(endpointAddress("https://u:p@gw.example/v1", "openai", selfHost)).rejects.toThrow();
  });

  test("the path the SDK adds is left out", async () => {
    expect(await endpointAddress("https://gw.example/v1/chat/completions?x=1", "openai", cloud)).toBe(
      "https://gw.example/v1",
    );
    expect(await endpointAddress("https://gw.example/anthropic/v1/messages", "anthropic", cloud)).toBe(
      "https://gw.example/anthropic/v1",
    );
    expect(await endpointAddress("https://gw.example/v1/responses", "openai", cloud)).toBe("https://gw.example/v1");
    expect(await endpointAddress("https://gw.example/v1/models", "openai", cloud)).toBe("https://gw.example/v1");
  });

  test("API check timestamps compare instants across ISO formats", () => {
    const old = [{ id: "m", apiCheckedAt: "2026-01-01T00:00:00Z" }];
    expect(cleanEndpointModels([{ id: "m", apiCheckedAt: "2026-01-01T00:00:00.000Z" }], old)[0]?.apiCheckedAt).toBe(
      "2026-01-01T00:00:00Z",
    );
    const newer = cleanEndpointModels([{ id: "m", apiCheckedAt: "2026-01-01T00:00:00.001Z" }], old);
    expect(newer[0]?.apiCheckedAt).toBe("2026-01-01T00:00:00.001Z");
    expect(cleanEndpointModels([{ id: "m", apiCheckedAt: "2026-01-01T00:00:00Z" }], newer)[0]?.apiCheckedAt).toBe(
      "2026-01-01T00:00:00.001Z",
    );
  });

  test("private addresses: on by default, off on agentes.chat Cloud, the flag wins", () => {
    expect(allowsPrivateEndpoints({ PUBLIC_URL: "https://chat.example.com" })).toBe(true);
    expect(allowsPrivateEndpoints({ PUBLIC_URL: "https://app.agentes.chat" })).toBe(false);
    expect(allowsPrivateEndpoints({ PUBLIC_URL: "https://chat.example.com", ALLOW_SIGNUP: true })).toBe(false);
    expect(allowsPrivateEndpoints({ PUBLIC_URL: "https://chat.example.com", MODEL_ENDPOINTS_PRIVATE: false })).toBe(
      false,
    );
  });
});

describe("the credential", () => {
  test("unresolved capabilities stay unknown and use the fallback until manually configured", async () => {
    f = await setup();
    const cred = await addEndpoint(f, [{ id: "unresolved" }]);
    const id = customModelId(cred.id, "unresolved");
    const stored = (await listCredentials(f.db, f.owner.id, f.org.id)).find((row) => row.id === cred.id)?.endpoint
      ?.models[0];
    expect(stored?.discovered).toBeUndefined();
    expect(stored?.overrides).toBeUndefined();
    const unknown = await modelInfoFor(f.db, id, f.org.id);
    expect(unknown?.contextWindow).toBeUndefined();
    expect(unknown?.reads).toBeUndefined();
    expect(contextWindowOf(id)).toBe(200_000);
    await updateEndpointModels(f.db, f.owner.id, f.org.id, cred.id, [
      { id: "unresolved", overrides: { contextWindow: 64_000, image: true, pdf: false } },
    ]);
    expect(await modelInfoFor(f.db, id, f.org.id)).toMatchObject({
      contextWindow: 64_000,
      reads: { image: true, pdf: false },
    });
    expect(contextWindowOf(id)).toBe(64_000);
  });
  test("resolves capabilities per field and keeps discovered data when manual overrides are cleared", async () => {
    f = await setup();
    const discoveredAt = "2026-11-25T00:00:00.000Z";
    const discovered: NonNullable<EndpointModel["discovered"]> = {
      contextWindow: { source: "catalog", value: 100_000, discoveredAt },
      maxOutputTokens: { source: "catalog", value: 8_000, discoveredAt },
      prices: {
        input: { source: "endpoint", value: 500, discoveredAt },
        output: { source: "endpoint", value: 900, discoveredAt },
      },
      image: { source: "probe", value: true, discoveredAt },
      pdf: { source: "endpoint", value: true, discoveredAt },
    };
    const prices = endpointPricesFromUsd({ input: 1, output: 2 });
    const cred = await addEndpoint(f, [
      {
        id: "model",
        prices,
        discovered,
        overrides: { maxOutputTokens: 4_000, image: false, prices: { output: 0 } },
      },
    ]);
    const model = customModelId(cred.id, "model");
    const info = () => modelInfoFor(f.db, model, f.org.id);
    expect(await info()).toMatchObject({
      contextWindow: 100_000,
      maxOutputTokens: 4_000,
      reads: { image: false, pdf: true },
      prices: { input: 1000, output: 0 },
    });
    await updateEndpointModels(f.db, f.owner.id, f.org.id, cred.id, [{ id: "model", prices, overrides: {} }]);
    expect(await info()).toMatchObject({
      contextWindow: 100_000,
      maxOutputTokens: 8_000,
      reads: { image: true, pdf: true },
      prices: { input: 1000, output: 2000 },
    });
  });
  test("persists per-model API discovery and respects manual override and legacy fallback", async () => {
    f = await setup();
    const discovered = {
      api: { source: "endpoint" as const, value: "responses" as const, discoveredAt: "2026-11-25T00:00:00.000Z" },
    };
    const cred = await addEndpoint(f, [{ id: "m", discovered, overrides: { api: "messages" } }, { id: "unknown" }]);
    const info = () => modelInfoFor(f.db, customModelId(cred.id, "m"), f.org.id);
    expect((await info())?.api).toBe("messages");
    expect((await modelInfoFor(f.db, customModelId(cred.id, "unknown"), f.org.id))?.api).toBe("chat");
    await updateEndpointModels(f.db, f.owner.id, f.org.id, cred.id, [{ id: "m", overrides: {} }]);
    expect((await info())?.api).toBe("responses");
    expect(
      (await listCredentials(f.db, f.owner.id, f.org.id)).find((row) => row.id === cred.id)?.endpoint?.models[0]
        ?.discovered,
    ).toEqual(discovered);
  });

  test("a fresh model listing clears stale API evidence while retaining manual overrides on update and resave", async () => {
    f = await setup();
    const old = {
      api: { source: "endpoint" as const, value: "responses" as const, discoveredAt: "2026-01-01T00:00:00.000Z" },
    };
    const cred = await addEndpoint(f, [{ id: "m", discovered: old, overrides: { api: "messages" } }]);
    const fetcher = (async () =>
      Response.json({
        data: [{ id: "m", native_endpoints: ["/v1/messages", "/v1/responses"] }],
      })) as unknown as typeof fetch;
    const listed = await listEndpoint(
      f.db,
      f.owner.id,
      f.org.id,
      { baseURL: "https://gw.example/v1" },
      { ...cloud, fetch: fetcher },
    );
    const fresh = listed.models.find((m) => m.id === "m");
    if (!fresh) throw new Error("missing model");
    await updateEndpointModels(f.db, f.owner.id, f.org.id, cred.id, [fresh]);
    let model = (await listCredentials(f.db, f.owner.id, f.org.id)).find((c) => c.id === cred.id)?.endpoint?.models[0];
    expect(model?.discovered?.api).toBeUndefined();
    expect(model?.overrides?.api).toBe("messages");
    const saved = await createCredential(
      f.db,
      f.keyWrapper,
      f.owner.id,
      f.org.id,
      {
        provider: "custom",
        label: "OpenGateway",
        apiKey: "gw-key-1234567",
        endpoint: { style: "openai", baseURL: "https://gw.example/v1", models: [fresh] },
      },
      { net: cloud },
    );
    model = saved.endpoint?.models[0];
    expect(saved.reused).toBe(true);
    expect(model?.discovered?.api).toBeUndefined();
    expect(model?.overrides?.api).toBe("messages");
  });

  test("automatic list fallback occurs only on 404 or 405", async () => {
    f = await setup();
    for (const status of [404, 405, 401, 200]) {
      const calls: { url: string; headers: Headers; signal: AbortSignal | null | undefined }[] = [];
      const fetcher = (async (url: string | URL | Request, init?: RequestInit) => {
        calls.push({ url: String(url), headers: new Headers(init?.headers), signal: init?.signal });
        if (calls.length === 1) return new Response(status === 200 ? '{"data":[]}' : "", { status });
        return new Response(JSON.stringify({ data: [{ id: "m", native_endpoints: ["/v1/messages"] }] }));
      }) as typeof fetch;
      const result = await listEndpoint(
        f.db,
        f.owner.id,
        f.org.id,
        { baseURL: "https://gw.example/v1" },
        { ...cloud, fetch: fetcher },
      );
      if (status === 404 || status === 405) {
        expect(calls.slice(0, 2).map((call) => call.url)).toEqual([
          "https://gw.example/v1/models",
          "https://gw.example/v1/models",
        ]);
        expect(calls[0]?.headers.get("authorization")).toBe("Bearer none");
        expect(calls[1]?.headers.get("x-api-key")).toBe("none");
        expect(calls[0]?.signal).toBe(calls[1]?.signal);
        expect(result.listingStyle).toBe("anthropic");
        expect(result.models[0]?.discovered?.api).toMatchObject({ value: "messages", source: "endpoint" });
      } else expect(calls).toHaveLength(1);
    }
  });

  test("saved legacy address normalizes before using its separate listing authentication", async () => {
    f = await setup();
    const calls: { url: string; headers: Headers }[] = [];
    const fetcher = (async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), headers: new Headers(init?.headers) });
      return Response.json({ data: [] });
    }) as typeof fetch;
    const result = await listEndpoint(
      f.db,
      f.owner.id,
      f.org.id,
      { style: "anthropic", listingStyle: "openai", baseURL: "https://gw.example", apiKey: "key" },
      { ...cloud, fetch: fetcher },
    );
    expect(calls[0]?.url).toBe("https://gw.example/v1/models");
    expect(calls[0]?.headers.get("authorization")).toBe("Bearer key");
    expect(result.baseURL).toBe("https://gw.example/v1");
  });

  test("fallback to Messages returns the base used for its successful list", async () => {
    f = await setup();
    const urls: string[] = [];
    const fetcher = (async (url: string | URL | Request) => {
      urls.push(String(url));
      return urls.length === 1 ? new Response("", { status: 404 }) : Response.json({ data: [] });
    }) as typeof fetch;
    const result = await listEndpoint(
      f.db,
      f.owner.id,
      f.org.id,
      { baseURL: "https://gw.example" },
      { ...cloud, fetch: fetcher },
    );
    expect(urls).toEqual(["https://gw.example/models", "https://gw.example/v1/models"]);
    expect(result.baseURL).toBe("https://gw.example/v1");
    expect(result.listingStyle).toBe("anthropic");
  });

  test("admins only; the endpoint is required, its models checked, the key sealed and never shown", async () => {
    f = await setup();
    const member = await addMember(f.db, f.org.id, "member");
    const input = {
      provider: "custom" as const,
      label: "GW",
      apiKey: "gw-key-1234567",
      endpoint: { style: "openai" as const, baseURL: "https://gw.example/v1", models: [{ id: "m" }] },
    };
    await expect(createCredential(f.db, f.keyWrapper, member.id, f.org.id, input, { net: cloud })).rejects.toThrow();
    await expect(
      createCredential(f.db, f.keyWrapper, f.owner.id, f.org.id, { ...input, endpoint: undefined }, { net: cloud }),
    ).rejects.toThrow("endpoint");
    await expect(
      createCredential(
        f.db,
        f.keyWrapper,
        f.owner.id,
        f.org.id,
        { ...input, endpoint: { ...input.endpoint, models: [] } },
        { net: cloud },
      ),
    ).rejects.toThrow("at least one model");
    const saved = await addEndpoint(f);
    expect(saved.endpoint).toEqual({
      style: "openai",
      baseURL: "https://gw.example/v1",
      models: [{ id: "llama-4", prices: { input: 1000, output: 2000, cacheRead: 1000, cacheWrite: 1000 } }],
    });
    expect(JSON.stringify(await listCredentials(f.db, f.owner.id, f.org.id))).not.toContain("gw-key-1234567");
    const [row] = await f.db
      .select()
      .from(schema.providerCredentials)
      .where(eq(schema.providerCredentials.id, saved.id));
    expect(row?.secretCiphertext).not.toContain("gw-key");
  });

  test("a key-less server (a local Ollama) is saved with no key hint", async () => {
    f = await setup();
    const saved = await createCredential(
      f.db,
      f.keyWrapper,
      f.owner.id,
      f.org.id,
      {
        provider: "custom",
        label: "Ollama",
        apiKey: "",
        endpoint: { style: "openai", baseURL: "http://localhost:11434/v1", models: [{ id: "qwen3:8b" }] },
      },
      { net: selfHost },
    );
    expect(saved.keyHint).toBe("");
  });

  test("the list before saving: the models, or why there are none", async () => {
    f = await setup();
    const ok = (async () =>
      new Response(JSON.stringify({ data: [{ id: "a" }, { id: "b" }] }))) as unknown as typeof fetch;
    expect(
      await listEndpoint(
        f.db,
        f.owner.id,
        f.org.id,
        { style: "openai", baseURL: "https://gw.example/v1", apiKey: "k" },
        { ...cloud, fetch: ok },
      ),
    ).toEqual({
      baseURL: "https://gw.example/v1",
      listingStyle: "openai",
      models: [
        { id: "a", apiCheckedAt: expect.any(String) },
        { id: "b", apiCheckedAt: expect.any(String) },
      ],
    });
    const down = (async () => new Response("no", { status: 404 })) as unknown as typeof fetch;
    const r = await listEndpoint(
      f.db,
      f.owner.id,
      f.org.id,
      { style: "openai", baseURL: "https://gw.example/v1" },
      { ...cloud, fetch: down },
    );
    expect(r.models).toEqual([]);
    expect(r.error).toContain("404");
    await expect(
      listEndpoint(f.db, f.owner.id, f.org.id, { style: "openai", baseURL: "https://inside.example/v1" }, cloud),
    ).rejects.toThrow("internal network");
  });
});

describe("saved endpoint lists", () => {
  const flash = "deepseek-v4.1-flash";
  const remote = {
    id: flash,
    limit: { context: 1_000_000, output: 384_000 },
    capabilities: { reasoning: { effort: ["low", "high", "max"] } },
  };
  const listing = (http: (url: string, init?: RequestInit) => Promise<Response>) =>
    enableModelListing({
      keyWrappers: () => [f.keyWrapper],
      fetch: (async () => {
        throw Error("unguarded fetch");
      }) as unknown as typeof fetch,
      endpointFetch: http as unknown as typeof fetch,
    });

  test("an existing key learns limits once on first use, scoped to its selection, without changing agent settings or prices", async () => {
    f = await setup();
    const key = await addEndpoint(f, [
      { id: flash, label: "My Flash", prices: endpointPricesFromUsd({ input: 2, output: 3 }) },
    ]);
    const model = customModelId(key.id, flash);
    const other = customModelId(key.id, "unselected");
    const agent = await createAgent(
      f.db,
      f.owner.id,
      f.org.id,
      { name: "Listing test", handle: "listing-test", model, credentialId: key.id },
      { model: "auto" },
    );
    await f.db.update(schema.agents).set({ contextTokens: 120_000 }).where(eq(schema.agents.id, agent.id));
    const seen: [string, string | null][] = [];
    listing(async (url, init) => {
      seen.push([url, new Headers(init?.headers).get("authorization")]);
      return Response.json({ data: [{ ...remote, name: "Other", prices: { input: 0 } }, { id: "unselected" }] });
    });
    expect(await modelInfoFor(f.db, other, f.org.id)).toBeUndefined();
    expect(await modelInfoFor(f.db, model, crypto.randomUUID())).toBeUndefined();
    expect(seen).toEqual([]);
    const [info, second] = await Promise.all([
      modelInfoFor(f.db, model, f.org.id),
      modelInfoFor(f.db, model, f.org.id),
    ]);
    expect(second).toEqual(info);
    if (!info) throw new Error("Missing endpoint model");
    expect(info).toMatchObject({
      contextWindow: 1_000_000,
      maxOutputTokens: 384_000,
      label: "My Flash",
      prices: { input: 2000 },
      efforts: ["low", "high", "max"],
    });
    expect(contextWindowOf(model)).toBe(1_000_000);
    expect(agentOutputTokens(model, "max")).toBe(128_000);
    expect(turnEffort(model, undefined)).toBeUndefined();
    expect(turnEffort(model, "low")).toBe("low");
    invalidateDefaults(f.org.id);
    const picked = (await pickerModels(f.db, [f.org.id])).filter(([id]) => id.startsWith("custom:"));
    expect(picked).toEqual([[model, info]]);
    expect(pickerEndpoint(model, info)).toMatchObject({ efforts: ["low", "high", "max"] });
    expect(seen).toEqual([["https://gw.example/v1/models", "Bearer gw-key-1234567"]]);
    const [saved] = await f.db.select().from(schema.agents).where(eq(schema.agents.id, agent.id));
    expect(saved?.contextTokens).toBe(120_000);
  });

  test("a failed read is throttled, a changed selection refreshes, and checking the key preserves the list", async () => {
    f = await setup({ reply: () => ({ chunks: [], toolUses: [{ name: "report_status", input: { ok: true } }] }) });
    const key = await addEndpoint(f, [{ id: flash }]);
    const model = customModelId(key.id, flash);
    let count = 0;
    listing(async () =>
      ++count === 1
        ? new Response("", { status: 503 })
        : Response.json({ data: [remote, { id: "local", max_model_len: 8192 }] }),
    );
    await modelInfoFor(f.db, model, f.org.id);
    await pickerModels(f.db, [f.org.id]);
    expect(contextWindowOf(model)).toBe(200_000);
    expect(count).toBe(1);
    await updateEndpointModels(f.db, f.owner.id, f.org.id, key.id, [{ id: flash }, { id: "local" }]);
    await checkEndpoint(f.db, f.gateway, f.owner.id, f.org.id, key.id);
    expect((await modelInfoFor(f.db, model, f.org.id))?.contextWindow).toBe(1_000_000);
    expect((await modelInfoFor(f.db, customModelId(key.id, "local"), f.org.id))?.contextWindow).toBe(8192);
    expect(count).toBe(2);
    await updateEndpointModels(f.db, f.owner.id, f.org.id, key.id, [{ id: flash, label: "Updated" }]);
    expect(await modelInfoFor(f.db, model, f.org.id)).toMatchObject({ label: "Updated", contextWindow: 1_000_000 });
    expect(count).toBe(2);
  });

  test("a partial or failed refresh keeps the last good limits, and a smaller window takes effect on recovery", async () => {
    f = await setup();
    const key = await addEndpoint(f, [{ id: flash }]);
    const model = customModelId(key.id, flash);
    let reads = 0;
    listing(async () => {
      reads++;
      if (reads === 1) return Response.json({ data: [remote] });
      if (reads === 2) return Response.json({ data: [{ id: flash, context_length: -1 }] });
      if (reads === 3) throw new Error("offline");
      return Response.json({ data: [{ id: flash, context_window: 64_000, max_output_tokens: 8192 }] });
    });
    const read = () => modelInfoFor(f.db, model, f.org.id);
    await f.db.transaction(async (tx) => {
      expect((await modelInfoFor(tx, model, f.org.id))?.contextWindow).toBeUndefined();
      expect(reads).toBe(0);
    });
    expect((await read())?.contextWindow).toBe(1_000_000);
    for (const n of [2, 3]) {
      await refreshListedModels(f.db, f.org.id, true);
      expect(await read()).toMatchObject({ contextWindow: 1_000_000, maxOutputTokens: 384_000 });
      expect(reads).toBe(n);
    }
    await refreshListedModels(f.db, f.org.id, true);
    expect(await read()).toMatchObject({ contextWindow: 64_000, maxOutputTokens: 8192 });
    expect(agentOutputTokens(model)).toBe(8192);
    expect(reads).toBe(4);
  });

  test("a rotation while the old key is listing cannot put the previous key's limits back", async () => {
    f = await setup();
    const key = await addEndpoint(f, [{ id: flash }]);
    const model = customModelId(key.id, flash);
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    listing(async (_url, init) => {
      if (new Headers(init?.headers).get("authorization") === "Bearer gw-key-1234567") {
        started.resolve();
        await release.promise;
        return Response.json({ data: [remote] });
      }
      return Response.json({ data: [{ id: flash, context_length: 64_000 }] });
    });
    const pending = modelInfoFor(f.db, model, f.org.id);
    await started.promise;
    await rotateCredential(f.db, f.keyWrapper, f.owner.id, f.org.id, key.id, { apiKey: "gw-key-7654321" });
    release.resolve();
    expect((await pending)?.contextWindow).toBeUndefined();
    expect((await modelInfoFor(f.db, model, f.org.id))?.contextWindow).toBe(64_000);
  });
});

describe("calls", () => {
  test("an endpoint key alone repairs an Automatic agent; explicit models are preserved", async () => {
    f = await setup();
    const cred = await addEndpoint(f, [{ id: "first" }, { id: "chosen" }]);
    await updateAgent(f.db, f.owner.id, f.org.id, f.agent.id, { model: "auto" });
    const connected = await updateAgent(f.db, f.owner.id, f.org.id, f.agent.id, { credentialId: cred.id });
    expect(connected.model).toBe(customModelId(cred.id, "first"));
    const explicit = customModelId(cred.id, "chosen");
    const selected = await updateAgent(f.db, f.owner.id, f.org.id, f.agent.id, { model: explicit });
    expect(selected.model).toBe(explicit);
    const reconnected = await updateAgent(f.db, f.owner.id, f.org.id, f.agent.id, { credentialId: cred.id });
    expect(reconnected.model).toBe(explicit);
    const automatic = await updateAgent(f.db, f.owner.id, f.org.id, f.agent.id, { model: "auto" });
    expect(automatic.model).toBe(customModelId(cred.id, "first"));
  });

  test("an endpoint key on Automatic pins the model whose test called a tool, not the first one listed", async () => {
    f = await setup({
      reply: (request) =>
        request.model.endsWith(":tools")
          ? { chunks: [], toolUses: [{ name: "report_status", input: { ok: true } }] }
          : { chunks: ["I can't call tools."] },
    });
    const cred = await addEndpoint(f, [{ id: "chat" }, { id: "tools" }]);
    await checkEndpoint(f.db, f.gateway, f.owner.id, f.org.id, cred.id);
    const agent = await updateAgent(f.db, f.owner.id, f.org.id, f.agent.id, { model: "auto", credentialId: cred.id });
    expect(agent.model).toBe(customModelId(cred.id, "tools"));
  });

  test("new agents with an endpoint key use its model, while catalog keys keep Automatic", async () => {
    f = await setup();
    const cred = await addEndpoint(f);
    const agent = await createAgent(
      f.db,
      f.owner.id,
      f.org.id,
      { name: "Endpoint", handle: "endpoint-agent", credentialId: cred.id },
      { model: "auto" },
    );
    expect(agent.model).toBe(customModelId(cred.id, "llama-4"));
    const catalog = await updateAgent(f.db, f.owner.id, f.org.id, f.agent.id, { model: "auto" });
    expect(catalog.model).toBe("auto");
  });

  test("connecting an endpoint on Automatic selects its own model and can answer", async () => {
    f = await setup();
    const cred = await addEndpoint(f);
    const agent = await updateAgent(f.db, f.owner.id, f.org.id, f.agent.id, {
      model: "auto",
      credentialId: cred.id,
    });
    expect(agent.model).toBe(customModelId(cred.id, "llama-4"));
    expect(await agentAiState({ db: f.db, gateway: f.gateway }, agent)).toMatchObject({ state: "ready" });
    await f.gateway.stream({
      orgId: f.org.id,
      agentId: agent.id,
      system: "s",
      messages: [{ role: "user", content: "hi" }],
      maxTokens: 100,
      onDelta() {},
    });
    expect(f.provider.calls.at(-1)?.request.model).toBe(agent.model);
    expect(f.provider.calls.at(-1)?.endpoint).toEqual({
      style: "openai",
      baseURL: "https://gw.example/v1",
      api: "chat",
      reads: undefined,
    });
  });

  test("an agent on an endpoint model: its key and address, the admin's prices, tokens and cost recorded", async () => {
    f = await setup({ reply: () => ({ chunks: ["ok"], usage: { inputTokens: 1000, outputTokens: 100 } }) });
    const cred = await addEndpoint(f);
    const model = customModelId(cred.id, "llama-4");
    await updateAgent(f.db, f.owner.id, f.org.id, f.agent.id, { model, credentialId: cred.id });
    const result = await f.gateway.stream({
      orgId: f.org.id,
      agentId: f.agent.id,
      system: "s",
      messages: [{ role: "user", content: "hi" }],
      maxTokens: 100,
      onDelta() {},
    });
    const sent = f.provider.calls.at(-1);
    expect(sent?.apiKey).toBe("gw-key-1234567");
    expect(sent?.endpoint).toEqual({
      style: "openai",
      baseURL: "https://gw.example/v1",
      api: "chat",
      reads: undefined,
    });
    expect(result.costNanoUsd).toBe(1000 * 1000 + 100 * 2000);
    const [record] = await f.db.select().from(schema.usageRecords).where(eq(schema.usageRecords.agentId, f.agent.id));
    expect(record).toMatchObject({ provider: "custom", model, credentialId: cred.id, orgId: f.org.id });
  });

  test("an unpriced model: cost 0 with its tokens, so a budget never stops it; a priced one is stopped", async () => {
    f = await setup({
      budgetNanoUsd: 1,
      reply: () => ({ chunks: ["ok"], usage: { inputTokens: 500, outputTokens: 50 } }),
    });
    const cred = await addEndpoint(f, [
      { id: "free-model" },
      { id: "paid", prices: endpointPricesFromUsd({ input: 5, output: 5 }) },
    ]);
    const run = (model: string) =>
      updateAgent(f.db, f.owner.id, f.org.id, f.agent.id, { model, credentialId: cred.id }).then(() =>
        f.gateway.stream({
          orgId: f.org.id,
          agentId: f.agent.id,
          system: "s",
          messages: [{ role: "user", content: "hi" }],
          maxTokens: 100,
          onDelta() {},
        }),
      );
    const free = await run(customModelId(cred.id, "free-model"));
    expect(free.costNanoUsd).toBe(0);
    const [record] = await f.db.select().from(schema.usageRecords);
    expect(record).toMatchObject({ inputTokens: 500, outputTokens: 50, costNanoUsd: 0 });
    await expect(run(customModelId(cred.id, "paid"))).rejects.toBeInstanceOf(BudgetExceededError);
  });

  test("a model named as the endpoint lists it gets its full id; one it doesn't list says which it has", async () => {
    f = await setup();
    const cred = await addEndpoint(f, [{ id: "vendor/model-a" }, { id: "model-b" }]);
    const both = await updateAgent(f.db, f.owner.id, f.org.id, f.agent.id, {
      model: "vendor/model-a",
      credentialId: cred.id,
    });
    expect(both.model).toBe(customModelId(cred.id, "vendor/model-a"));
    // The model alone, on the agent's endpoint key.
    const alone = await updateAgent(f.db, f.owner.id, f.org.id, f.agent.id, { model: "model-b" });
    expect(alone.model).toBe(customModelId(cred.id, "model-b"));
    expect(alone.credentialId).toBe(cred.id);
    await expect(
      updateAgent(f.db, f.owner.id, f.org.id, f.agent.id, { model: "not-listed", credentialId: cred.id }),
    ).rejects.toThrow("Its models: vendor/model-a, model-b");
  });

  test("a known model picked alone leaves the endpoint key, even when the endpoint lists the same id", async () => {
    f = await setup();
    const openai = Object.entries(MODEL_CATALOG).find(([, m]) => m.provider === "openai")?.[0];
    if (!openai) throw new Error("no OpenAI model in the catalog");
    const cred = await addEndpoint(f, [{ id: openai }]);
    const onEndpoint = await updateAgent(f.db, f.owner.id, f.org.id, f.agent.id, {
      model: openai,
      credentialId: cred.id,
    });
    expect(onEndpoint.model).toBe(customModelId(cred.id, openai));
    const moved = await updateAgent(f.db, f.owner.id, f.org.id, f.agent.id, { model: openai });
    expect([moved.model, moved.credentialId]).toEqual([openai, null]);
  });

  test("another workspace's endpoint model is unknown here", async () => {
    f = await setup();
    const cred = await addEndpoint(f);
    const model = customModelId(cred.id, "llama-4");
    expect((await modelInfoFor(f.db, model, f.org.id))?.endpoint).toBe("OpenGateway");
    expect(await modelInfoFor(f.db, model, crypto.randomUUID())).toBeUndefined();
    expect(await modelInfoFor(f.db, model)).toBeUndefined();
    expect((await pickerModels(f.db, [f.org.id])).some(([id]) => id === model)).toBe(true);
    expect((await pickerModels(f.db)).some(([id]) => id === model)).toBe(false);
    // Its model only runs on its own endpoint.
    await expect(
      updateAgent(f.db, f.owner.id, f.org.id, f.agent.id, { model, credentialId: f.credential.id }),
    ).rejects.toMatchObject({ code: "endpoint.model_other_key", message: expect.stringContaining("its own endpoint") });
  });
});

describe("the test call", () => {
  test("one per model with a tool: ok, no tools, or failed in the server's words; each kept and recorded", async () => {
    f = await setup({
      reply: (request) =>
        request.model.endsWith(":tools")
          ? { chunks: [], toolUses: [{ name: "report_status", input: { ok: true } }] }
          : request.model.endsWith(":broken")
            ? new ProviderError("provider rejected the request (404): model broken not found", false, 404)
            : { chunks: ["I can't call tools."] },
    });
    const cred = await addEndpoint(f, [{ id: "tools" }, { id: "chat" }, { id: "broken" }]);
    // A key of an endpoint has no cheap catalog model to test it with: its own models' checks are the answer, so it is
    // `unchecked` only while none of them has been tested (a connect flow toasts that, never a tested key).
    expect(await f.gateway.verifyStoredKey(f.org.id, cred.id)).toMatchObject({
      provider: "custom",
      result: { state: "unchecked" },
    });
    const checks = await checkEndpoint(f.db, f.gateway, f.owner.id, f.org.id, cred.id);
    expect(checks).toEqual([
      { model: "tools", check: "ok" },
      { model: "chat", check: "no_tools" },
      { model: "broken", check: "failed", error: "provider rejected the request (404): model broken not found" },
    ]);
    expect(f.provider.calls.find((c) => c.request.model.endsWith(":tools"))?.request.tools?.[0]?.name).toBe(
      "report_status",
    );
    const [saved] = (await listCredentials(f.db, f.owner.id, f.org.id)).filter((c) => c.id === cred.id);
    expect(saved?.endpoint?.models.map((m) => m.check)).toEqual(["ok", "no_tools", "failed"]);
    // Tested: the key answers, so nothing says it couldn't be checked.
    expect(await f.gateway.verifyStoredKey(f.org.id, cred.id)).toMatchObject({ result: { state: "ok" } });
    // The connect flows try a key this way before an agent is pointed at it.
    expect(await checkCredential(f.db, f.gateway, f.owner.id, f.org.id, cred.id)).toBe("ok");
    const rows = await f.db.select().from(schema.usageRecords).where(eq(schema.usageRecords.credentialId, cred.id));
    expect(rows.map((r) => r.kind)).toEqual(["summary", "summary"]);
    // Prices change, the checks stay with their models.
    const next = await updateEndpointModels(f.db, f.owner.id, f.org.id, cred.id, [
      { id: "tools", prices: endpointPricesFromUsd({ input: 1, output: 1 }) },
    ]);
    expect(next.models).toEqual([
      { id: "tools", prices: { input: 1000, output: 1000, cacheRead: 1000, cacheWrite: 1000 }, check: "ok" },
    ]);
    const member = await addMember(f.db, f.org.id, "member");
    await expect(checkEndpoint(f.db, f.gateway, member.id, f.org.id, cred.id)).rejects.toThrow();
  });

  test("a new key for an endpoint clears its models' tests: the old key's answers don't vouch for it", async () => {
    f = await setup({ reply: () => ({ chunks: [], toolUses: [{ name: "report_status", input: { ok: true } }] }) });
    const cred = await addEndpoint(f, [{ id: "tools" }]);
    await checkEndpoint(f.db, f.gateway, f.owner.id, f.org.id, cred.id);
    expect(await checkCredential(f.db, f.gateway, f.owner.id, f.org.id, cred.id)).toBe("ok");
    await rotateCredential(f.db, f.keyWrapper, f.owner.id, f.org.id, cred.id, { apiKey: "gw-key-7654321" });
    const [saved] = (await listCredentials(f.db, f.owner.id, f.org.id)).filter((c) => c.id === cred.id);
    expect(saved?.endpoint).toMatchObject({ baseURL: "https://gw.example/v1", models: [{ id: "tools" }] });
    expect(saved?.endpoint?.models[0]?.check).toBeUndefined();
    expect(await checkCredential(f.db, f.gateway, f.owner.id, f.org.id, cred.id)).toBe("unchecked");
  });
});

describe("efforts", () => {
  test("the endpoint's listed efforts are stored as discovered and read as the model's efforts", async () => {
    f = await setup();
    const fetcher = (async () =>
      Response.json({
        data: [{ id: "m", reasoning: { supported_efforts: ["low", "high"] } }],
      })) as unknown as typeof fetch;
    const result = await listEndpoint(
      f.db,
      f.owner.id,
      f.org.id,
      { style: "openai", baseURL: "https://gw.example/v1" },
      { ...cloud, fetch: fetcher },
    );
    expect(result.models[0]?.discovered?.efforts).toMatchObject({ source: "endpoint", value: ["low", "high"] });
    const cred = await addEndpoint(f, result.models);
    expect(await modelInfoFor(f.db, customModelId(cred.id, "m"), f.org.id)).toMatchObject({ efforts: ["low", "high"] });
  });

  test("a manual override wins over discovered efforts", async () => {
    f = await setup();
    const discoveredAt = "2026-11-25T00:00:00.000Z";
    const cred = await addEndpoint(f, [
      {
        id: "m",
        discovered: { efforts: { source: "endpoint", value: ["low", "high"], discoveredAt } },
        overrides: { efforts: ["medium", "max"] },
      },
    ]);
    const info = () => modelInfoFor(f.db, customModelId(cred.id, "m"), f.org.id);
    expect((await info())?.efforts).toEqual(["medium", "max"]);
    await updateEndpointModels(f.db, f.owner.id, f.org.id, cred.id, [{ id: "m", overrides: {} }]);
    expect((await info())?.efforts).toEqual(["low", "high"]);
  });

  test("override efforts are validated: known UI levels, at least one, no repeats", async () => {
    f = await setup();
    const cred = await addEndpoint(f);
    const bad = [
      [{ id: "llama-4", overrides: { efforts: [] } }],
      [{ id: "llama-4", overrides: { efforts: ["low", "low"] } }],
      [{ id: "llama-4", overrides: { efforts: ["none"] } }],
      [{ id: "llama-4", overrides: { efforts: ["minimal"] } }],
      [{ id: "llama-4", overrides: { efforts: ["ultra"] } }],
    ] as unknown as EndpointModel[][];
    for (const models of bad)
      await expect(updateEndpointModels(f.db, f.owner.id, f.org.id, cred.id, models)).rejects.toThrow(/effort/i);
    await updateEndpointModels(f.db, f.owner.id, f.org.id, cred.id, [
      { id: "llama-4", overrides: { efforts: ["low", "max"] } },
    ]);
    expect((await modelInfoFor(f.db, customModelId(cred.id, "llama-4"), f.org.id))?.efforts).toEqual(["low", "max"]);
  });

  test("the gateway maps the effort to the nearest the model takes; unknown omits effort", async () => {
    f = await setup();
    const cred = await addEndpoint(f, [
      {
        id: "narrow",
        discovered: {
          efforts: { source: "endpoint", value: ["low", "high"], discoveredAt: "2026-11-25T00:00:00.000Z" },
        },
      },
      { id: "unknown" },
    ]);
    const narrow = customModelId(cred.id, "narrow");
    const unknown = customModelId(cred.id, "unknown");
    await updateAgent(f.db, f.owner.id, f.org.id, f.agent.id, { model: narrow, credentialId: cred.id });
    const run = (model: string, effort: "medium" | "high" = "medium") =>
      updateAgent(f.db, f.owner.id, f.org.id, f.agent.id, { model, credentialId: cred.id }).then(() =>
        f.gateway.stream({
          orgId: f.org.id,
          agentId: f.agent.id,
          system: "s",
          messages: [{ role: "user", content: "hi" }],
          maxTokens: 100,
          effort,
          onDelta() {},
        }),
      );
    await run(narrow);
    // `medium` is not listed: the stronger neighbor `high` goes out (never less thinking than asked).
    expect(f.provider.calls.at(-1)?.request.effort).toBe("high");
    await run(unknown);
    expect(f.provider.calls.at(-1)?.request.effort).toBeUndefined();
    await run(unknown, "high");
    expect(f.provider.calls.at(-1)?.request.effort).toBeUndefined();
  });

  test("catalog enrichment leaves discovered efforts alone", async () => {
    f = await setup();
    const discoveredAt = "2026-01-01T00:00:00.000Z";
    const efforts = { value: ["low"], source: "endpoint" as const, discoveredAt };
    const cred = await addEndpoint(f, [{ id: "m", discovered: { efforts } }]);
    const read = (async () =>
      Response.json({
        gw: { api: "https://gw.example/v1", models: { m: { limit: { context: 200 } } } },
      })) as unknown as typeof fetch;
    await backfillEndpointCatalog(f.db, f.org.id, read);
    const [row] = await f.db
      .select()
      .from(schema.providerCredentials)
      .where(eq(schema.providerCredentials.id, cred.id));
    expect(row?.options.endpoint?.models[0]?.discovered?.efforts).toEqual(efforts);
  });
});

describe("an agent's model and key", () => {
  /** A workspace with two endpoints and an OpenAI key besides its Anthropic one, and the agent's changes. */
  async function pairs() {
    f = await setup();
    const gw = await addEndpoint(f, [{ id: "first" }, { id: "chosen" }]);
    const other = await createCredential(
      f.db,
      f.keyWrapper,
      f.owner.id,
      f.org.id,
      {
        provider: "custom",
        label: "Second",
        apiKey: "gw-key-7654321",
        endpoint: { style: "openai", baseURL: "https://gw.example/second/v1", models: [{ id: "first" }] },
      },
      { net: cloud },
    );
    const openai = await createCredential(f.db, f.keyWrapper, f.owner.id, f.org.id, {
      provider: "openai",
      label: "openai",
      apiKey: "gw-key-1234567",
    });
    const catalogOf = (provider: string) => {
      const found = Object.entries(MODEL_CATALOG).find(([, m]) => m.provider === provider)?.[0];
      if (!found) throw new Error(`no ${provider} model in the catalog`);
      return found;
    };
    const change = async (patch: Parameters<typeof updateAgent>[4]) => {
      const a = await updateAgent(f.db, f.owner.id, f.org.id, f.agent.id, patch);
      return [a.model, a.credentialId];
    };
    return {
      gw,
      other,
      openai,
      anthropic: f.credential,
      claude: catalogOf("anthropic"),
      gpt: catalogOf("openai"),
      chosen: customModelId(gw.id, "chosen"),
      first: customModelId(gw.id, "first"),
      second: customModelId(other.id, "first"),
      change,
    };
  }

  test("an endpoint's model picked alone takes its endpoint's key, whatever key the agent had", async () => {
    const p = await pairs();
    await p.change({ model: p.claude, credentialId: p.anthropic.id });
    expect(await p.change({ model: p.chosen })).toEqual([p.chosen, p.gw.id]);
    expect(await p.change({ model: p.second })).toEqual([p.second, p.other.id]);
    // Naming no key with it means its own too.
    expect(await p.change({ model: p.chosen, credentialId: null })).toEqual([p.chosen, p.gw.id]);
  });

  test("a key picked alone keeps the model it can run, and replaces one it can't", async () => {
    const p = await pairs();
    expect(await p.change({ credentialId: p.gw.id })).toEqual([p.first, p.gw.id]);
    await p.change({ model: p.chosen });
    expect(await p.change({ credentialId: p.gw.id })).toEqual([p.chosen, p.gw.id]);
    expect(await p.change({ credentialId: p.other.id })).toEqual([p.second, p.other.id]);
    expect(await p.change({ credentialId: p.openai.id })).toEqual(["auto", p.openai.id]);
    expect(await p.change({ credentialId: p.anthropic.id })).toEqual(["auto", p.anthropic.id]);
    await p.change({ model: p.chosen });
    expect(await p.change({ credentialId: null })).toEqual(["auto", null]);
    // A catalog model stays on a key of its provider, and on the workspace's default.
    await p.change({ model: p.claude });
    expect(await p.change({ credentialId: p.anthropic.id })).toEqual([p.claude, p.anthropic.id]);
    expect(await p.change({ credentialId: null })).toEqual([p.claude, null]);
    expect(await p.change({ credentialId: p.openai.id })).toEqual(["auto", p.openai.id]);
    await p.change({ model: p.claude, credentialId: p.anthropic.id });
    expect(await p.change({ credentialId: p.gw.id })).toEqual([p.first, p.gw.id]);
  });

  test("Automatic goes to the named key's endpoint, and stays on the agent's", async () => {
    const p = await pairs();
    expect(await p.change({ model: "auto", credentialId: p.gw.id })).toEqual([p.first, p.gw.id]);
    await p.change({ model: p.chosen });
    expect(await p.change({ model: "auto" })).toEqual([p.first, p.gw.id]);
    expect(await p.change({ model: "auto", credentialId: p.openai.id })).toEqual(["auto", p.openai.id]);
    expect(await p.change({ model: "auto", credentialId: null })).toEqual(["auto", null]);
  });

  test("a pair that can't run is refused with its code, and the agent stays as it was", async () => {
    const p = await pairs();
    await p.change({ model: p.chosen });
    const refusals = [
      [{ model: customModelId(p.gw.id, "gone") }, "endpoint.model_removed"],
      [{ model: customModelId(p.gw.id, "gone"), credentialId: p.gw.id }, "endpoint.model_removed"],
      [{ model: customModelId(crypto.randomUUID(), "first") }, "endpoint.model_removed"],
      [{ model: `custom:${"-".repeat(36)}:first` }, "endpoint.model_removed"],
      [{ model: "not-listed", credentialId: p.gw.id }, "endpoint.model_removed"],
      [{ model: "not-listed" }, "endpoint.model_removed"],
      [{ model: p.chosen, credentialId: p.other.id }, "endpoint.model_other_key"],
      [{ model: p.chosen, credentialId: p.openai.id }, "endpoint.model_other_key"],
      [{ model: p.claude, credentialId: p.openai.id }, "agent.key_provider_mismatch"],
      [{ model: p.claude, credentialId: p.gw.id }, "agent.key_provider_mismatch"],
      [{ model: p.gpt, credentialId: p.anthropic.id }, "agent.key_provider_mismatch"],
    ] as const;
    for (const [patch, code] of refusals) await expect(p.change(patch)).rejects.toMatchObject({ code });
    await expect(p.change({ credentialId: crypto.randomUUID() })).rejects.toThrow("does not belong");
    expect(await p.change({ name: "Dev" })).toEqual([p.chosen, p.gw.id]);
  });

  test("a model its endpoint no longer lists: other changes go through, a new key or pick replaces it", async () => {
    const p = await pairs();
    await p.change({ model: p.chosen });
    await updateEndpointModels(f.db, f.owner.id, f.org.id, p.gw.id, [{ id: "first" }]);
    expect(await p.change({ name: "Renamed" })).toEqual([p.chosen, p.gw.id]);
    await expect(p.change({ model: p.chosen })).rejects.toMatchObject({ code: "endpoint.model_removed" });
    expect(await p.change({ credentialId: p.gw.id })).toEqual([p.first, p.gw.id]);
  });

  test("a new model leaves a key that was revoked", async () => {
    const p = await pairs();
    await p.change({ model: p.gpt, credentialId: p.openai.id });
    await revokeCredential(f.db, f.owner.id, f.org.id, p.openai.id);
    expect(await p.change({ model: p.claude })).toEqual([p.claude, null]);
  });

  test("a new agent takes the same rules", async () => {
    const p = await pairs();
    const create = (handle: string, fields: { model?: string; credentialId?: string | null }, model = "auto") =>
      createAgent(f.db, f.owner.id, f.org.id, { name: handle, handle, ...fields }, { model }).then((a) => [
        a.model,
        a.credentialId,
      ]);
    expect(await create("picked", { model: p.chosen })).toEqual([p.chosen, p.gw.id]);
    expect(await create("on-endpoint", { credentialId: p.gw.id }, p.claude)).toEqual([p.first, p.gw.id]);
    expect(await create("on-openai", { credentialId: p.openai.id }, p.claude)).toEqual(["auto", p.openai.id]);
    await expect(create("crossed", { model: p.chosen, credentialId: p.other.id })).rejects.toMatchObject({
      code: "endpoint.model_other_key",
    });
    await expect(create("mixed", { model: p.claude, credentialId: p.openai.id })).rejects.toMatchObject({
      code: "agent.key_provider_mismatch",
    });
  });

  test("a setup naming an endpoint's model and no key means its key, and leaves it pinned", async () => {
    const p = await pairs();
    await p.change({ model: p.chosen });
    const apply = (key: string | null) =>
      applyAgentSetup({ db: f.db }, f.owner.id, f.org.id, {
        setup: { brain: "model", model: p.chosen, key },
        agentIds: [f.agent.id],
      });
    expect(await apply(null)).toMatchObject([{ status: "same" }]);
    expect(await p.change({ name: "Dev" })).toEqual([p.chosen, p.gw.id]);
    await expect(apply(p.other.id)).rejects.toMatchObject({ code: "endpoint.model_other_key" });
  });
});

describe("efforts to the endpoint", () => {
  test("saved discovery keeps only known efforts, each once; one that is no list is refused", async () => {
    f = await setup();
    const discoveredAt = "2026-11-25T00:00:00.000Z";
    const efforts = (value: unknown) =>
      ({ efforts: { source: "endpoint", value, discoveredAt } }) as unknown as EndpointModel["discovered"];
    const [mixed, junk] = cleanEndpointModels([
      { id: "mixed", discovered: efforts(["HIGH", 3, "high", "ultra", "low"]) },
      { id: "junk", discovered: efforts(["ultra"]) },
    ]);
    expect((mixed?.discovered as { efforts?: { value: string[] } } | undefined)?.efforts?.value).toEqual([
      "high",
      "low",
    ]);
    expect(junk?.discovered).toEqual({});
    expect(() => cleanEndpointModels([{ id: "m", discovered: efforts("high") }])).toThrow(
      expect.objectContaining({ code: "endpoint.efforts" }),
    );
  });

  test("a newer listing that names no efforts removes the stored ones", async () => {
    f = await setup();
    const old = "2026-01-01T00:00:00.000Z";
    const cred = await addEndpoint(f, [
      {
        id: "m",
        apiCheckedAt: old,
        discovered: { efforts: { source: "endpoint", value: ["low"], discoveredAt: old } },
      },
    ]);
    const save = (apiCheckedAt?: string) =>
      updateEndpointModels(f.db, f.owner.id, f.org.id, cred.id, [
        { id: "m", ...(apiCheckedAt ? { apiCheckedAt } : {}) },
      ]);
    const efforts = async () => (await modelInfoFor(f.db, customModelId(cred.id, "m"), f.org.id))?.efforts;
    await save();
    await save(old);
    expect(await efforts()).toEqual(["low"]);
    await save("2026-02-01T00:00:00.000Z");
    expect(await efforts()).toBeUndefined();
  });

  const replies: Record<EndpointApi, string> = {
    chat: `data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", created: 1, choices: [{ index: 0, delta: { content: "ok" }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`,
    messages: sse([
      {
        type: "message_start",
        message: {
          id: "m",
          type: "message",
          role: "assistant",
          content: [],
          model: "m",
          usage: { input_tokens: 1, output_tokens: 0 },
        },
      },
      { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 1 } },
      { type: "message_stop" },
    ]),
    responses: sse(
      ["response.created", "response.completed"].map((type) => ({
        type,
        response: {
          id: "r",
          object: "response",
          created_at: 1,
          status: "completed",
          model: "m",
          output: [],
          usage: { input_tokens: 1, output_tokens: 0, total_tokens: 1 },
        },
      })),
    ),
  };

  for (const api of Object.keys(replies) as EndpointApi[])
    test(`through the gateway and the ${api} adapter: the nearest listed effort, none only where listed`, async () => {
      f = await setup();
      const cred = await addEndpoint(f, [
        { id: "claude-sonnet-5-5", overrides: { api, efforts: ["medium", "xhigh", "max"] } },
        { id: "unknown", overrides: { api } },
      ]);
      const { fetcher, requests } = scripted(replies[api]);
      const gateway = createModelGateway({
        db: f.db,
        keyWrappers: [f.keyWrapper],
        providers: { custom: createCustomProvider({ fetch: fetcher, maxRetries: 0 }) },
        platformCredentials: noPlatformCredentials,
      });
      const sent = async (id: string, effort: "none" | "low" | "medium" | "high" | "xhigh" | "max") => {
        const model = customModelId(cred.id, id);
        await updateAgent(f.db, f.owner.id, f.org.id, f.agent.id, { model });
        await gateway.stream({
          orgId: f.org.id,
          agentId: f.agent.id,
          system: "s",
          messages: [{ role: "user", content: "hi" }],
          maxTokens: 100,
          effort,
          onDelta() {},
        });
        const body = requests.at(-1)?.body as {
          reasoning_effort?: string;
          output_config?: { effort?: string };
          reasoning?: { effort?: string };
        };
        return body.reasoning_effort ?? body.output_config?.effort ?? body.reasoning?.effort;
      };
      const listed = "claude-sonnet-5-5";
      expect(await sent(listed, "low")).toBe("medium");
      expect(await sent(listed, "medium")).toBe("medium");
      expect(await sent(listed, "high")).toBe("xhigh");
      expect(await sent(listed, "xhigh")).toBe("xhigh");
      expect(await sent(listed, "max")).toBe("max");
      expect(await sent(listed, "none")).toBeUndefined();
      expect(await sent("unknown", "medium")).toBeUndefined();
      expect(await sent("unknown", "max")).toBeUndefined();
      expect(await sent("unknown", "none")).toBeUndefined();
      // The organization's own call (the endpoint's test, summaries) maps the same way.
      await gateway.complete({
        orgId: f.org.id,
        kind: "summary",
        model: customModelId(cred.id, listed),
        system: "s",
        messages: [{ role: "user", content: "hi" }],
        maxTokens: 100,
        effort: "none",
      });
      expect(JSON.stringify(requests.at(-1)?.body)).not.toContain("effort");
    });
});

test("complete endpoint modalities take precedence over catalog attachments", async () => {
  f = await setup();
  const read = (async (url: string | URL | Request) =>
    String(url).includes("models.dev")
      ? Response.json({
          gw: { api: "https://gw.example/v1", models: { model: { modalities: { input: ["text", "image", "pdf"] } } } },
        })
      : Response.json({ data: [{ id: "model", input_modalities: ["text", "file"] }] })) as unknown as typeof fetch;
  const result = await listEndpoint(
    f.db,
    f.owner.id,
    f.org.id,
    { style: "openai", baseURL: "https://gw.example/v1" },
    { ...cloud, fetch: read },
  );
  expect(result.models[0]?.discovered?.image).toMatchObject({ source: "endpoint", value: false });
  expect(result.models[0]?.discovered?.pdf).toMatchObject({ source: "endpoint", value: false });
});

test("catalog backfill fills partial models while retaining endpoint values", async () => {
  f = await setup();
  const discoveredAt = "2026-01-01T00:00:00.000Z";
  const cred = await addEndpoint(f, [
    { id: "partial", discovered: { contextWindow: { value: 100, source: "endpoint", discoveredAt } } },
  ]);
  const read = (async () =>
    Response.json({
      gw: {
        api: "https://gw.example/v1",
        models: { partial: { limit: { context: 200, output: 30 }, cost: { input: 0, output: 1 } } },
      },
    })) as unknown as typeof fetch;
  await backfillEndpointCatalog(f.db, f.org.id, read);
  const [row] = await f.db.select().from(schema.providerCredentials).where(eq(schema.providerCredentials.id, cred.id));
  const discovery = row?.options.endpoint?.models[0]?.discovered;
  expect(discovery?.contextWindow).toEqual({ value: 100, source: "endpoint", discoveredAt });
  expect(discovery?.maxOutputTokens).toMatchObject({ value: 30, source: "catalog" });
  expect(discovery?.prices?.input).toMatchObject({ value: 0, source: "catalog" });
});

test("backfill removes stale catalog fields even when discovery is otherwise complete", async () => {
  f = await setup();
  const date = "2026-01-01T00:00:00.000Z";
  const catalog = <T>(value: T) => ({ value, source: "catalog" as const, discoveredAt: date });
  const endpoint = <T>(value: T) => ({ value, source: "endpoint" as const, discoveredAt: date });
  const probe = <T>(value: T) => ({ value, source: "probe" as const, discoveredAt: date });
  const cred = await addEndpoint(f, [
    {
      id: "gpt-4o",
      overrides: { image: true },
      discovered: {
        contextWindow: catalog(128_000),
        maxOutputTokens: endpoint(4096),
        image: catalog(true),
        pdf: probe(false),
        prices: { input: catalog(0), output: endpoint(1) },
      },
    },
  ]);
  const read = (async () =>
    Response.json({ openai: { models: { "gpt-4o": { limit: { context: 128_000 } } } } })) as unknown as typeof fetch;
  await backfillEndpointCatalog(f.db, f.org.id, read);
  const [row] = await f.db.select().from(schema.providerCredentials).where(eq(schema.providerCredentials.id, cred.id));
  expect(row?.options.endpoint?.models[0]).toMatchObject({
    id: "gpt-4o",
    overrides: { image: true },
    discovered: {
      maxOutputTokens: endpoint(4096),
      pdf: probe(false),
      prices: { output: endpoint(1) },
    },
  });
  const discovery = row?.options.endpoint?.models[0]?.discovered;
  expect(discovery?.contextWindow).toBeUndefined();
  expect(discovery?.image).toBeUndefined();
  expect(discovery?.prices?.input).toBeUndefined();
});

test("backfill skips complete discovery and repeated backfill leaves values unchanged", async () => {
  f = await setup();
  const discoveredAt = "2026-01-01T00:00:00.000Z";
  const field = (value: number) => ({ value, source: "endpoint" as const, discoveredAt });
  const cred = await addEndpoint(f, [
    {
      id: "complete",
      discovered: {
        contextWindow: field(100),
        maxOutputTokens: field(20),
        prices: { output: field(2), input: field(0) },
      },
    },
  ]);
  let calls = 0;
  const read = (async () => {
    calls++;
    return Response.json({});
  }) as unknown as typeof fetch;
  await backfillEndpointCatalog(f.db, f.org.id, read);
  await backfillEndpointCatalog(f.db, f.org.id, read);
  expect(calls).toBe(0);
  const [row] = await f.db.select().from(schema.providerCredentials).where(eq(schema.providerCredentials.id, cred.id));
  expect(row?.options.endpoint?.models[0]?.discovered?.prices?.input?.value).toBe(0);
});

test("resaving merges discovery added after duplicate lookup", async () => {
  f = await setup();
  const cred = await addEndpoint(f, [{ id: "model" }]);
  let injected = false;
  const proxied = new Proxy(f.db, {
    get(target, property, receiver) {
      if (property === "transaction")
        return async (...args: unknown[]) => {
          if (!injected) {
            injected = true;
            const [row] = await f.db
              .select()
              .from(schema.providerCredentials)
              .where(eq(schema.providerCredentials.id, cred.id));
            if (!row?.options.endpoint) throw new Error("missing endpoint");
            const models = row.options.endpoint.models.map((model) => ({
              ...model,
              discovered: {
                image: { value: true, source: "probe" as const, discoveredAt: "2026-01-01T00:00:00.000Z" },
              },
            }));
            await f.db
              .update(schema.providerCredentials)
              .set({ options: { ...row.options, endpoint: { ...row.options.endpoint, models } } })
              .where(eq(schema.providerCredentials.id, cred.id));
          }
          return Reflect.apply(target.transaction, target, args);
        };
      const value = Reflect.get(target, property, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const saved = await createCredential(
    proxied,
    f.keyWrapper,
    f.owner.id,
    f.org.id,
    {
      provider: "custom",
      label: "OpenGateway",
      apiKey: "gw-key-1234567",
      endpoint: { style: "openai", baseURL: "https://gw.example/v1", models: [{ id: "model" }] },
    },
    { net: cloud },
  );
  expect(saved.reused).toBe(true);
  expect(saved.endpoint?.models[0]?.discovered?.image?.value).toBe(true);
});

test("resaving a legacy Messages endpoint retains model evidence and its protocol", async () => {
  f = await setup();
  const discoveredAt = "2026-01-01T00:00:00.000Z";
  const input = {
    provider: "custom" as const,
    label: "gateway",
    apiKey: "key",
    endpoint: {
      style: "anthropic" as const,
      baseURL: "https://gw.example/v1",
      models: [
        {
          id: "m",
          overrides: { image: false },
          discovered: { pdf: { source: "probe" as const, value: true, discoveredAt } },
        },
      ],
    },
  };
  const saved = await createCredential(f.db, f.keyWrapper, f.owner.id, f.org.id, input, { net: cloud });
  const [row] = await f.db.select().from(schema.providerCredentials).where(eq(schema.providerCredentials.id, saved.id));
  if (!row?.options.endpoint) throw new Error("missing endpoint");
  await f.db
    .update(schema.providerCredentials)
    .set({
      options: {
        ...row.options,
        endpoint: {
          ...row.options.endpoint,
          baseURL: "https://gw.example",
          models: row.options.endpoint.models.map((model) => ({ ...model, check: "ok" as const })),
        },
      },
    })
    .where(eq(schema.providerCredentials.id, saved.id));
  const again = await createCredential(
    f.db,
    f.keyWrapper,
    f.owner.id,
    f.org.id,
    {
      ...input,
      endpoint: { style: "openai", listingStyle: "openai", baseURL: input.endpoint.baseURL, models: [{ id: "m" }] },
    },
    { net: cloud },
  );
  expect(again.reused).toBe(true);
  expect(again.id).toBe(saved.id);
  expect(again.endpoint?.style).toBe("anthropic");
  expect(again.endpoint?.listingStyle).toBe("openai");
  expect(again.endpoint?.models[0]?.overrides?.image).toBe(false);
  expect(again.endpoint?.models[0]?.discovered?.pdf?.value).toBe(true);
  expect(again.endpoint?.models[0]?.check).toBe("ok");
  expect((await modelInfoFor(f.db, customModelId(saved.id, "m"), f.org.id))?.api).toBe("messages");
});

test("changing a model API clears its check and probe evidence", async () => {
  f = await setup();
  const discoveredAt = "2026-01-01T00:00:00.000Z";
  const before = [
    {
      id: "m",
      check: "ok" as const,
      discovered: {
        image: { source: "probe" as const, value: true, discoveredAt },
        pdf: { source: "endpoint" as const, value: true, discoveredAt },
      },
    },
  ];
  const [model] = cleanEndpointModels([{ id: "m", overrides: { api: "responses" } }], before);
  expect(model?.check).toBeUndefined();
  expect(model?.discovered?.image).toBeUndefined();
  expect(model?.discovered?.pdf).toEqual(before[0]?.discovered.pdf);
});

test("omitted client discovery preserves all stored fields", async () => {
  f = await setup();
  const discoveredAt = "2026-01-01T00:00:00.000Z";
  const discovered = {
    image: { source: "probe" as const, value: false, discoveredAt },
    contextWindow: { source: "endpoint" as const, value: 100, discoveredAt },
  };
  expect(cleanEndpointModels([{ id: "m" }], [{ id: "m", discovered }])[0]?.discovered).toEqual(discovered);
});

test("backfill normalizes legacy grouped data while filling gaps", async () => {
  f = await setup();
  const cred = await addEndpoint(f, [{ id: "partial" }]);
  const [row] = await f.db.select().from(schema.providerCredentials).where(eq(schema.providerCredentials.id, cred.id));
  if (!row?.options.endpoint) throw new Error("missing endpoint");
  const legacy = {
    discoveredAt: "2026-01-01T00:00:00.000Z",
    limits: { source: "endpoint", value: { contextWindow: 100 } },
  };
  const models = [{ id: "partial", discovered: legacy }] as unknown as EndpointModel[];
  await f.db
    .update(schema.providerCredentials)
    .set({ options: { ...row.options, endpoint: { ...row.options.endpoint, models } } })
    .where(eq(schema.providerCredentials.id, cred.id));
  const read = (async () =>
    Response.json({
      gw: { api: "https://gw.example/v1", models: { partial: { limit: { output: 20 } } } },
    })) as unknown as typeof fetch;
  await backfillEndpointCatalog(f.db, f.org.id, read);
  const [updated] = await f.db
    .select()
    .from(schema.providerCredentials)
    .where(eq(schema.providerCredentials.id, cred.id));
  const discovered = updated?.options.endpoint?.models[0]?.discovered;
  expect(discovered?.contextWindow).toEqual({ source: "endpoint", value: 100, discoveredAt: legacy.discoveredAt });
  expect(discovered?.maxOutputTokens?.value).toBe(20);
});

test("saving models preserves unknown stored fields and accepts new ones", async () => {
  f = await setup();
  const previous = [{ id: "m", futureSetting: { enabled: true } }] as unknown as EndpointModel[];
  expect(cleanEndpointModels([{ id: "m" }], previous)[0] as unknown).toEqual({
    id: "m",
    futureSetting: { enabled: true },
  });
  const incoming = [{ id: "m", anotherSetting: 7 }] as unknown as EndpointModel[];
  expect(cleanEndpointModels(incoming, previous)[0] as unknown).toEqual({
    id: "m",
    futureSetting: { enabled: true },
    anotherSetting: 7,
  });
});

describe("rediscovery", () => {
  /** A gateway whose list a test changes; counts list reads. The catalog knows nothing. */
  const gateway = () => {
    const state = {
      list: [] as unknown[],
      status: 200,
      reads: 0,
      fail: false,
    };
    const fetch: typeof globalThis.fetch = (async (url: string | URL | Request) => {
      const u = String(url);
      if (u.includes("models.dev")) return Response.json({});
      state.reads++;
      if (state.fail) throw new Error("connect ECONNREFUSED");
      if (state.status !== 200) return new Response("no", { status: state.status });
      return Response.json({ data: state.list });
    }) as unknown as typeof fetch;
    return { state, net: { ...cloud, fetch } };
  };
  const row = async (id: string) =>
    (await f.db.select().from(schema.providerCredentials).where(eq(schema.providerCredentials.id, id)))[0];

  test("an old endpoint gains its listed efforts on boot; overrides, prices and labels stay", async () => {
    f = await setup();
    const g = gateway();
    const cred = await addEndpoint(f, [
      {
        id: "m",
        label: "Mine",
        prices: endpointPricesFromUsd({ input: 1, output: 2 }),
        overrides: { contextWindow: 9000 },
      },
    ]);
    g.state.list = [{ id: "m", reasoning: { supported_efforts: ["low", "high"] } }];
    expect(await rediscoverAllEndpoints(f.db, [f.keyWrapper], g.net)).toEqual({ done: 1, failed: 0 });
    const stored = (await row(cred.id))?.options.endpoint?.models[0];
    expect(stored).toMatchObject({ id: "m", label: "Mine", overrides: { contextWindow: 9000 } });
    expect(stored?.prices).toBeDefined();
    expect(await modelInfoFor(f.db, customModelId(cred.id, "m"), f.org.id)).toMatchObject({ efforts: ["low", "high"] });
  });

  test("the boot task lists every live endpoint, one read each", async () => {
    f = await setup();
    const g = gateway();
    const a = await addEndpoint(f, [{ id: "m" }]);
    const b = await createCredential(
      f.db,
      f.keyWrapper,
      f.owner.id,
      f.org.id,
      {
        provider: "custom",
        label: "Second",
        apiKey: "{{SECRET_second}}",
        endpoint: { style: "openai", baseURL: "https://gw2.example/v1", models: [{ id: "m" }] },
      },
      { net: cloud },
    );
    g.state.list = [{ id: "m", reasoning: { supported_efforts: ["low"] } }];
    expect(await rediscoverAllEndpoints(f.db, [f.keyWrapper], g.net)).toEqual({ done: 2, failed: 0 });
    expect(g.state.reads).toBe(2);
    for (const id of [a.id, b.id])
      expect((await row(id))?.options.endpoint?.models[0]?.discovered?.efforts?.value).toEqual(["low"]);
  });

  test("a model the list leaves out keeps everything; a new one is never auto-saved", async () => {
    f = await setup();
    const g = gateway();
    const discoveredAt = "2026-11-01T00:00:00.000Z";
    const cred = await addEndpoint(f, [
      { id: "kept" },
      {
        id: "gone",
        apiCheckedAt: discoveredAt,
        overrides: { image: true },
        discovered: {
          api: { source: "endpoint", value: "responses", discoveredAt },
          efforts: { source: "endpoint", value: ["low"], discoveredAt },
        },
      },
    ]);
    const before = (await row(cred.id))?.options.endpoint?.models[1];
    g.state.list = [{ id: "kept" }, { id: "fresh", reasoning: { supported_efforts: ["high"] } }];
    expect(await rediscoverAllEndpoints(f.db, [f.keyWrapper], g.net)).toEqual({ done: 1, failed: 0 });
    const stored = (await row(cred.id))?.options.endpoint?.models ?? [];
    expect(stored.map((m) => m.id)).toEqual(["kept", "gone"]);
    expect(stored[1]).toEqual(before as EndpointModel);
  });

  test("an empty list changes nothing", async () => {
    f = await setup();
    const g = gateway();
    const cred = await addEndpoint(f, [{ id: "m", label: "M" }]);
    const models = (await row(cred.id))?.options.endpoint?.models;
    expect(await rediscoverAllEndpoints(f.db, [f.keyWrapper], g.net)).toEqual({ done: 1, failed: 0 });
    const after = (await row(cred.id))?.options.endpoint;
    expect(after?.models).toEqual(models ?? []);
  });

  for (const kind of ["offline", "401", "404"] as const) {
    test(`${kind}: nothing is written by the boot task`, async () => {
      f = await setup();
      const g = gateway();
      if (kind === "offline") g.state.fail = true;
      else g.state.status = Number(kind);
      const cred = await addEndpoint(f, [{ id: "m" }]);
      const before = (await row(cred.id))?.options;
      expect(await rediscoverAllEndpoints(f.db, [f.keyWrapper], g.net)).toEqual({ done: 0, failed: 1 });
      expect((await row(cred.id))?.options).toEqual(before ?? {});
    });
  }

  test("the Cloud refuses an address that turned internal during boot discovery", async () => {
    f = await setup();
    const g = gateway();
    const cred = await addEndpoint(f, [{ id: "m" }]);
    const [current] = await f.db
      .select()
      .from(schema.providerCredentials)
      .where(eq(schema.providerCredentials.id, cred.id));
    const endpoint = current?.options.endpoint;
    if (!current || !endpoint) throw new Error("no endpoint");
    for (const baseURL of ["http://gw.example/v1", "https://inside.example/v1"]) {
      await f.db
        .update(schema.providerCredentials)
        .set({ options: { ...current.options, endpoint: { ...endpoint, baseURL } } })
        .where(eq(schema.providerCredentials.id, cred.id));
      const before = (await row(cred.id))?.options;
      expect(await rediscoverAllEndpoints(f.db, [f.keyWrapper], g.net)).toEqual({ done: 0, failed: 1 });
      expect((await row(cred.id))?.options).toEqual(before ?? {});
      expect(g.state.reads).toBe(0);
    }
  });

  test("a changed API clears the model's test and probed support", async () => {
    f = await setup();
    const g = gateway();
    const discoveredAt = "2026-01-01T00:00:00.000Z";
    const cred = await addEndpoint(f, [
      { id: "m", discovered: { image: { source: "probe", value: true, discoveredAt } } },
    ]);
    const [current] = await f.db
      .select()
      .from(schema.providerCredentials)
      .where(eq(schema.providerCredentials.id, cred.id));
    const endpoint = current?.options.endpoint;
    if (!current || !endpoint) throw new Error("no endpoint");
    await f.db
      .update(schema.providerCredentials)
      .set({
        options: {
          ...current.options,
          endpoint: { ...endpoint, models: endpoint.models.map((m) => ({ ...m, check: "ok" as const })) },
        },
      })
      .where(eq(schema.providerCredentials.id, cred.id));
    g.state.list = [{ id: "m", native_endpoints: ["/v1/responses"] }];
    expect(await rediscoverAllEndpoints(f.db, [f.keyWrapper], g.net)).toEqual({ done: 1, failed: 0 });
    const updated = (await row(cred.id))?.options.endpoint?.models[0];
    expect(updated?.discovered?.api?.value).toBe("responses");
    expect(updated?.check).toBeUndefined();
    expect(updated?.discovered?.image).toBeUndefined();
  });

  test("an edit made while the list was read is kept; a rotated key skips the result", async () => {
    f = await setup();
    const g = gateway();
    const cred = await addEndpoint(f, [{ id: "m" }]);
    g.state.list = [{ id: "m", reasoning: { supported_efforts: ["low"] } }];
    const slow = g.net.fetch;
    let during: (() => Promise<void>) | undefined;
    const net = {
      ...g.net,
      fetch: (async (url: string | URL | Request) => {
        if (!String(url).includes("models.dev") && during) {
          const run = during;
          during = undefined;
          await run();
        }
        return slow(url as string);
      }) as unknown as typeof fetch,
    };
    during = () =>
      updateEndpointModels(f.db, f.owner.id, f.org.id, cred.id, [{ id: "m", label: "Renamed" }]).then(() => {});
    expect(await rediscoverAllEndpoints(f.db, [f.keyWrapper], net)).toEqual({ done: 1, failed: 0 });
    const renamed = (await row(cred.id))?.options.endpoint?.models[0];
    expect(renamed).toMatchObject({ id: "m", label: "Renamed" });
    expect(renamed?.discovered?.efforts?.value).toEqual(["low"]);

    const other = await createCredential(
      f.db,
      f.keyWrapper,
      f.owner.id,
      f.org.id,
      {
        provider: "custom",
        label: "Other",
        apiKey: "{{SECRET_other}}",
        endpoint: { style: "openai", baseURL: "https://gw2.example/v1", models: [{ id: "m" }] },
      },
      { net: cloud },
    );
    const beforeOther = (await row(other.id))?.options.endpoint?.models;
    during = () =>
      rotateCredential(f.db, f.keyWrapper, f.owner.id, f.org.id, other.id, { apiKey: "{{SECRET_rotated_3}}" }).then(
        () => {},
      );
    // Only `other` (gw2) changes mid-read: `cred` is done, `other` is skipped and unchanged.
    const once = {
      ...net,
      fetch: (async (url: string | URL | Request) =>
        String(url).includes("gw2.example")
          ? net.fetch(url as string)
          : slow(url as string)) as unknown as typeof fetch,
    };
    expect(await rediscoverAllEndpoints(f.db, [f.keyWrapper], once, { concurrency: 1 })).toEqual({
      done: 1,
      failed: 0,
    });
    const afterOther = (await row(other.id))?.options.endpoint;
    expect(afterOther?.models.map(({ check: _c, ...m }) => m)).toEqual(
      beforeOther?.map(({ check: _c, ...m }) => m) ?? [],
    );
  });

  test("a poison endpoint fails alone; the healthy one is still refreshed", async () => {
    f = await setup();
    const g = gateway();
    g.state.list = [{ id: "m", reasoning: { supported_efforts: ["low"] } }];
    const poison = await addEndpoint(f, [{ id: "m" }]);
    const current = (await row(poison.id))?.options;
    const currentEndpoint = current?.endpoint;
    if (!currentEndpoint) throw new Error("expected endpoint");
    await f.db
      .update(schema.providerCredentials)
      .set({
        options: {
          ...current,
          endpoint: { ...currentEndpoint, models: [{ id: "m", overrides: { contextWindow: 0 } }] },
        },
      })
      .where(eq(schema.providerCredentials.id, poison.id));
    const healthy = await createCredential(
      f.db,
      f.keyWrapper,
      f.owner.id,
      f.org.id,
      {
        provider: "custom",
        label: "Healthy",
        apiKey: "{{SECRET_healthy}}",
        endpoint: { style: "openai", baseURL: "https://gw.example/v1", models: [{ id: "m" }] },
      },
      { net: cloud },
    );
    await f.db
      .update(schema.providerCredentials)
      .set({
        options: {
          endpoint: { style: "openai", baseURL: "https://gw.example/v1", models: [{ id: "m" }] },
        },
      })
      .where(eq(schema.providerCredentials.id, healthy.id));

    const poisoned = (await row(poison.id))?.options;
    expect(await rediscoverAllEndpoints(f.db, [f.keyWrapper], g.net, { concurrency: 1 })).toEqual({
      done: 1,
      failed: 1,
    });
    expect((await row(poison.id))?.options).toEqual(poisoned ?? {});
    expect((await row(healthy.id))?.options.endpoint?.models[0]?.discovered?.efforts?.value).toEqual(["low"]);
  });

  test("the boot task skips revoked endpoints and other providers", async () => {
    f = await setup();
    const g = gateway();
    g.state.list = [{ id: "m" }];
    const revoked = await addEndpoint(f, [{ id: "m" }]);
    await revokeCredential(f.db, f.owner.id, f.org.id, revoked.id);
    expect(await rediscoverAllEndpoints(f.db, [f.keyWrapper], g.net)).toEqual({ done: 0, failed: 0 });
    expect(g.state.reads).toBe(0);
  });

  test("a model the catalog doesn't know is looked up once, not on every read", async () => {
    f = await setup();
    await addEndpoint(f, [{ id: "unknown-bare" }]);
    let calls = 0;
    const read = (async () => {
      calls++;
      return Response.json({});
    }) as unknown as typeof fetch;
    await backfillEndpointCatalog(f.db, f.org.id, read);
    await backfillEndpointCatalog(f.db, f.org.id, read);
    expect(calls).toBe(1);
  });

  test("the boot task runs all three stages: listing, catalog (including omitted models) and active probe", async () => {
    f = await setup();
    const discoveredAt = "2026-01-01T00:00:00.000Z";
    const cred = await addEndpoint(f, [
      { id: "listed" },
      { id: "known-caps" },
      { id: "omitted" },
      { id: "broken" },
      {
        id: "recheck-api",
        discovered: { image: { source: "probe", value: true, discoveredAt } },
      },
    ]);
    const [stored] = [await row(cred.id)];
    const storedEndpoint = stored?.options.endpoint;
    if (!stored || !storedEndpoint) throw new Error("missing endpoint");
    await f.db
      .update(schema.providerCredentials)
      .set({
        options: {
          ...stored.options,
          endpoint: {
            ...storedEndpoint,
            models: storedEndpoint.models.map((m) =>
              m.id === "known-caps" || m.id === "recheck-api"
                ? { ...m, check: "ok" as const }
                : m.id === "broken"
                  ? { ...m, check: "failed" as const }
                  : m,
            ),
          },
        },
      })
      .where(eq(schema.providerCredentials.id, cred.id));

    const catalogBody = {
      openai: {
        api: "https://gw.example/v1",
        models: {
          omitted: {
            modalities: { input: ["text", "image"] },
            limit: { context: 64_000, output: 8192 },
            cost: { input: 1.5, output: 3 },
          },
        },
      },
    };
    const listingRows = [
      {
        id: "listed",
        native_endpoints: ["/v1/responses"],
        context_length: 128_000,
        max_output_tokens: 4096,
        pricing: { prompt: "0.000001", completion: "0.000002" },
        reasoning: { supported_efforts: ["low", "high"] },
      },
      { id: "known-caps", input_modalities: ["text", "image"] },
      { id: "recheck-api", native_endpoints: ["/v1/responses"] },
      { id: "broken" },
    ];
    const fetch = (async (url: string | URL | Request) =>
      String(url).includes("models.dev")
        ? Response.json(catalogBody)
        : Response.json({ data: listingRows })) as unknown as typeof globalThis.fetch;

    const probedModels: string[] = [];
    const gw = {
      complete: async (input: Parameters<ModelGateway["complete"]>[0]) => {
        probedModels.push(input.model);
        const reads = Object.keys(input.endpointReads ?? {});
        if (reads.length === 2 || reads[0] === "image") throw new ProviderError("unsupported", false, 415);
        const messages = input.messages as Array<{
          content?: Array<{ images?: Array<{ mediaType: string; data: string }> }>;
        }>;
        const pdf = messages
          .flatMap((m) => (Array.isArray(m.content) ? m.content.flatMap((c) => c.images ?? []) : []))
          .find((img) => img.mediaType === "application/pdf");
        const code = pdf && /\((\d{6})\) Tj/.exec(Buffer.from(pdf.data, "base64").toString())?.[1];
        return { text: code ?? "", stopReason: "end_turn" as const };
      },
    } as unknown as Pick<ModelGateway, "complete">;

    expect(await rediscoverAllEndpoints(f.db, [f.keyWrapper], { ...cloud, fetch }, { gateway: gw })).toEqual({
      done: 1,
      failed: 0,
    });

    const models = (await row(cred.id))?.options.endpoint?.models ?? [];
    const byId = new Map(models.map((m) => [m.id, m]));
    for (const model of models) expect(model.catalogCheckedAt).toBeString();

    expect(byId.get("listed")?.discovered).toMatchObject({
      api: { source: "endpoint", value: "responses" },
      contextWindow: { source: "endpoint", value: 128_000 },
      maxOutputTokens: { source: "endpoint", value: 4096 },
      prices: {
        input: { source: "endpoint", value: 1000 },
        output: { source: "endpoint", value: 2000 },
      },
      efforts: { source: "endpoint", value: ["low", "high"] },
      image: { source: "probe", value: false },
      pdf: { source: "probe", value: true },
    });
    expect(byId.get("known-caps")?.discovered).toMatchObject({
      image: { source: "endpoint", value: true },
      pdf: { source: "endpoint", value: false },
    });
    expect(byId.get("omitted")?.discovered).toMatchObject({
      contextWindow: { source: "catalog", value: 64_000 },
      maxOutputTokens: { source: "catalog", value: 8192 },
      prices: {
        input: { source: "catalog", value: 1500 },
        output: { source: "catalog", value: 3000 },
      },
      image: { source: "probe", value: false },
      pdf: { source: "probe", value: true },
    });
    expect(byId.get("recheck-api")).toMatchObject({
      discovered: {
        api: { source: "endpoint", value: "responses" },
        image: { source: "probe", value: false },
        pdf: { source: "probe", value: true },
      },
    });
    expect(byId.get("recheck-api")?.check).toBeUndefined();
    expect(byId.get("broken")?.discovered).toBeUndefined();

    expect(probedModels.some((m) => m.endsWith(":known-caps"))).toBe(false);
    expect(probedModels.some((m) => m.endsWith(":broken"))).toBe(false);
    expect(probedModels.some((m) => m.endsWith(":listed"))).toBe(true);
    expect(probedModels.some((m) => m.endsWith(":omitted"))).toBe(true);
    expect(probedModels.some((m) => m.endsWith(":recheck-api"))).toBe(true);
  });

  test("the boot task falls back to catalog and active probe when /models answers 404", async () => {
    f = await setup();
    const cred = await addEndpoint(f, [{ id: "omitted" }]);
    const catalogBody = {
      openai: {
        api: "https://gw.example/v1",
        models: {
          omitted: {
            modalities: { input: ["text", "image"] },
            limit: { context: 32_000 },
          },
        },
      },
    };
    const fetch = (async (url: string | URL | Request) =>
      String(url).includes("models.dev")
        ? Response.json(catalogBody)
        : new Response("not found", { status: 404 })) as unknown as typeof globalThis.fetch;

    const gw = {
      complete: async (input: Parameters<ModelGateway["complete"]>[0]) => {
        const reads = Object.keys(input.endpointReads ?? {});
        if (reads.length === 2 || reads[0] === "image") throw new ProviderError("unsupported", false, 415);
        const messages = input.messages as Array<{
          content?: Array<{ images?: Array<{ mediaType: string; data: string }> }>;
        }>;
        const pdf = messages
          .flatMap((m) => (Array.isArray(m.content) ? m.content.flatMap((c) => c.images ?? []) : []))
          .find((img) => img.mediaType === "application/pdf");
        const code = pdf && /\((\d{6})\) Tj/.exec(Buffer.from(pdf.data, "base64").toString())?.[1];
        return { text: code ?? "", stopReason: "end_turn" as const };
      },
    } as unknown as Pick<ModelGateway, "complete">;

    expect(await rediscoverAllEndpoints(f.db, [f.keyWrapper], { ...cloud, fetch }, { gateway: gw })).toEqual({
      done: 1,
      failed: 0,
    });
    const stored = (await row(cred.id))?.options.endpoint?.models[0];
    expect(stored?.catalogCheckedAt).toBeString();
    expect(stored?.discovered).toMatchObject({
      contextWindow: { source: "catalog", value: 32_000 },
      image: { source: "probe", value: false },
      pdf: { source: "probe", value: true },
    });
  });

  test("the boot task writes nothing and does not probe on 401 or offline even when models.dev is reachable", async () => {
    f = await setup();
    const cred = await addEndpoint(f, [{ id: "omitted" }]);
    const before = (await row(cred.id))?.options;
    const catalogBody = {
      openai: {
        api: "https://gw.example/v1",
        models: { omitted: { modalities: { input: ["text", "image"] }, limit: { context: 32_000 } } },
      },
    };
    let probeCalls = 0;
    const gw = {
      complete: async () => {
        probeCalls++;
        return { text: "", stopReason: "end_turn" as const };
      },
    } as unknown as Pick<ModelGateway, "complete">;

    for (const mode of ["401", "offline"] as const) {
      const fetch = (async (url: string | URL | Request) => {
        if (String(url).includes("models.dev")) return Response.json(catalogBody);
        if (mode === "offline") throw new Error("connect ECONNREFUSED");
        return new Response("unauthorized", { status: 401 });
      }) as unknown as typeof globalThis.fetch;

      expect(await rediscoverAllEndpoints(f.db, [f.keyWrapper], { ...cloud, fetch }, { gateway: gw })).toEqual({
        done: 0,
        failed: 1,
      });
      expect((await row(cred.id))?.options).toEqual(before ?? {});
      expect(probeCalls).toBe(0);
    }
  });

  test("listEndpoint enriches bare/owned proxy models dynamically via models.dev efforts and limits", async () => {
    f = await setup();
    const catalogBody = {
      anthropic: {
        models: {
          "claude-sonnet-5-5": {
            limit: { context: 1_000_000, output: 128_000 },
            cost: { input: 2, output: 10 },
            modalities: { input: ["text", "image", "pdf"] },
            reasoning_options: [{ type: "effort", values: ["low", "medium", "high", "xhigh", "max"] }],
          },
        },
      },
    };
    const fetch = (async (url: string | URL | Request) =>
      String(url).includes("models.dev")
        ? Response.json(catalogBody)
        : Response.json({
            data: [{ id: "sonnet-alias", owned_by: "anthropic", canonical_id: "anthropic/claude-sonnet-5-5" }],
          })) as unknown as typeof globalThis.fetch;
    const listed = await listEndpoint(
      f.db,
      f.owner.id,
      f.org.id,
      { style: "openai", baseURL: "https://proxy.example/v1" },
      { ...cloud, fetch },
    );
    expect(listed.models[0]).toMatchObject({
      id: "sonnet-alias",
      discovered: {
        contextWindow: { source: "catalog", value: 1_000_000 },
        maxOutputTokens: { source: "catalog", value: 128_000 },
        prices: { input: { source: "catalog", value: 2000 }, output: { source: "catalog", value: 10_000 } },
        image: { source: "catalog", value: true },
        pdf: { source: "catalog", value: true },
        efforts: { source: "catalog", value: ["low", "medium", "high", "xhigh", "max"] },
      },
    });
    expect("hint" in (listed.models[0] ?? {})).toBe(false);
  });
});
