import { describe, expect, test } from "bun:test";
import type { TFunction } from "i18next";
import type { Credential, Model } from "../src/api/types";
import {
  checksInOrder,
  draftOfEndpoint,
  emptyEndpointDraft,
  endpointAddressLooksValid,
  endpointModelsOf,
  endpointReady,
  formatPrice,
  limitReadable,
  modelEfforts,
  modelSummary,
  modelsShown,
  modelUnpriced,
  parsePrice,
  pendingAttachments,
  setModelEfforts,
  withChecks,
  withEndpointAddress,
  withListedModels,
  withoutModel,
  withTypedModel,
} from "../src/lib/endpoints";
import { keyRuns, modelChoices, modelOnKey } from "../src/lib/providers";

describe("the endpoint form", () => {
  test("listing appends only new models unchecked and retains manual choices", () => {
    const draft = draftOfEndpoint("gateway", {
      style: "openai",
      baseURL: "https://example.com",
      models: [{ id: "old", overrides: { api: "responses" } }],
    });
    const result = withListedModels(draft, [{ id: "old" }, { id: "new" }]);
    expect(result.models.map(({ id, on }) => ({ id, on }))).toEqual([
      { id: "old", on: true },
      { id: "new", on: false },
    ]);
    expect(endpointModelsOf(result)).toEqual([{ id: "old", overrides: { api: "responses" } }]);
  });
  test("a model's line: invalid values alone, else what it takes and costs, a missing price in the price's place", () => {
    // A stand-in for the app's `t`: the key and its values, so the line's pieces and their order show.
    const t = ((key: string, o?: Record<string, string>) =>
      o ? `${key}(${Object.values(o).join("|")})` : key) as unknown as TFunction;
    const at = "2026-11-01T10:00:00.000Z";
    const found = (value: number) => ({ source: "endpoint" as const, value, discoveredAt: at });
    expect(modelSummary({ id: "a", on: true, manual: { input: "bad" } }, t, "en")).toBe("endpoint.modelInvalidValues");
    expect(modelSummary({ id: "a", on: true }, t, "en")).toBe("endpoint.modelMissingPrice");
    expect(modelSummary({ id: "a", on: false }, t, "en")).toBe("endpoint.summary.none");
    expect(modelSummary({ id: "a", on: false, manual: { api: "responses" } }, t, "en")).toBe("OpenAI Responses");
    // The usual API goes without saying; limits, prices (a free model's 0 and a cent's fraction whole) and files follow.
    expect(
      modelSummary(
        {
          id: "a",
          on: true,
          manual: { image: true, output: "0.075" },
          discovered: {
            api: { source: "endpoint", value: "chat", discoveredAt: at },
            contextWindow: found(1_000_000),
            prices: { input: found(0), output: found(9) },
            pdf: { source: "endpoint", value: true, discoveredAt: at },
          },
        },
        t,
        "en",
      ),
    ).toBe(
      "endpoint.summary.context(format.tokensMillions(1)) · endpoint.summary.prices($0|$0.075) · endpoint.capabilities.image, endpoint.capabilities.pdf",
    );
    // A file the endpoint says is unsupported is left out, and so is one nobody knows.
    expect(
      modelSummary(
        { id: "a", on: false, manual: { image: false }, discovered: { contextWindow: found(32_000) } },
        t,
        "en",
      ),
    ).toBe("endpoint.summary.context(format.tokensThousands(32))");
  });
  test("a price is shown whole: a cent's fraction and a tiny one never read as zero", () => {
    expect(formatPrice("en", 0)).toBe("0");
    expect(formatPrice("en", 0.075)).toBe("0.075");
    expect(formatPrice("en", 1234.5)).toBe("1,234.5");
    expect(formatPrice("en", 0.0000001)).toBe("0.0000001");
    expect(formatPrice("en", 0.00012345)).toBe("0.000123");
    expect(formatPrice("pt-BR", 0.5)).toBe("0,5");
  });
  test("a limit reads short under its field only when it is long", () => {
    const t = ((_: string, o?: { value: string }) => o?.value ?? "") as unknown as TFunction;
    expect(
      limitReadable({ id: "a", on: true, manual: { contextWindow: "1000000" } }, "contextWindow", t, "en"),
    ).toBeDefined();
    expect(
      limitReadable({ id: "a", on: true, manual: { contextWindow: "8000" } }, "contextWindow", t, "en"),
    ).toBeUndefined();
    expect(
      limitReadable({ id: "a", on: true, manual: { contextWindow: "12x" } }, "contextWindow", t, "en"),
    ).toBeUndefined();
  });
  test("editing a saved endpoint preserves its manual API", () => {
    const draft = draftOfEndpoint("gateway", {
      style: "openai",
      baseURL: "https://example.com/v1",
      models: [{ id: "m", overrides: { api: "responses" } }],
    });
    expect(endpointModelsOf(draft)).toEqual([{ id: "m", overrides: { api: "responses" } }]);
  });

  test("a fresh listing clears stale API metadata and keeps the manual API", () => {
    const draft = draftOfEndpoint("gateway", {
      style: "openai",
      baseURL: "https://example.com/v1",
      models: [
        {
          id: "m",
          overrides: { api: "messages" },
          discovered: { api: { source: "endpoint", value: "responses", discoveredAt: "2026-01-01T00:00:00.000Z" } },
        },
      ],
    });
    const refreshed = withListedModels(draft, [{ id: "m", apiCheckedAt: "2026-02-01T00:00:00.000Z" }]);
    expect(refreshed.models[0]?.discovered?.api).toBeUndefined();
    expect(endpointModelsOf(refreshed)?.[0]?.overrides?.api).toBe("messages");
    expect(endpointModelsOf(refreshed)?.[0]?.apiCheckedAt).toBe("2026-02-01T00:00:00.000Z");
  });

  test("changing address clears discovery while retaining manual choices", () => {
    const at = "2026-01-01T00:00:00Z";
    const draft = draftOfEndpoint("gateway", {
      style: "openai",
      listingStyle: "anthropic",
      baseURL: "https://a.example/v1",
      models: [
        {
          id: "m",
          apiCheckedAt: at,
          discovered: { api: { value: "messages", source: "endpoint", discoveredAt: at } },
          overrides: { api: "responses" },
        },
      ],
    });
    expect(withEndpointAddress(draft, draft.baseURL)).toBe(draft);
    const changed = withEndpointAddress(draft, "https://b.example/v1");
    expect(changed.listingStyle).toBeUndefined();
    expect(endpointModelsOf(changed)).toEqual([{ id: "m", overrides: { api: "responses" } }]);
    expect(withListedModels(changed, [{ id: "m", apiCheckedAt: at }]).models[0]?.apiCheckedAt).toBe(at);
  });

  test("equivalent timestamp formats do not replace a newer instant", () => {
    const draft = draftOfEndpoint("gateway", {
      style: "openai",
      baseURL: "https://a.example",
      models: [{ id: "m", apiCheckedAt: "2026-01-01T00:00:00Z" }],
    });
    expect(
      withListedModels(draft, [{ id: "m", apiCheckedAt: "2026-01-01T00:00:00.000Z" }]).models[0]?.apiCheckedAt,
    ).toBe("2026-01-01T00:00:00Z");
    const updated = withListedModels(draft, [{ id: "m", apiCheckedAt: "2026-01-01T00:00:00.001Z" }]);
    expect(updated.models[0]?.apiCheckedAt).toBe("2026-01-01T00:00:00.001Z");
    expect(withListedModels(updated, [{ id: "m", apiCheckedAt: "2026-01-01T00:00:00Z" }]).models[0]?.apiCheckedAt).toBe(
      "2026-01-01T00:00:00.001Z",
    );
  });

  test("a search shows the models ticked when it began first, whatever is typed, then the others that match", () => {
    const models = ["qwen-8b", "deepseek-v4", "qwen-32b", "kimi-k2"].map((id) => ({ id }));
    const pinned = new Set(["deepseek-v4"]);
    expect(modelsShown(models, " QWEN ", pinned).map((m) => m.id)).toEqual(["deepseek-v4", "qwen-8b", "qwen-32b"]);
    expect(modelsShown(models, "", pinned).map((m) => m.id)).toEqual(["deepseek-v4", "qwen-8b", "qwen-32b", "kimi-k2"]);
    expect(modelsShown(models, "zzz", new Set())).toEqual([]);
  });

  test("a save's tests go into the key's models, as the server keeps them", () => {
    const key: Pick<Credential, "id" | "endpoint"> = {
      id: "k",
      endpoint: { style: "openai", baseURL: "https://api.example.com/v1", models: [{ id: "a" }, { id: "b" }] },
    };
    const bare: Pick<Credential, "id" | "endpoint"> = { id: "k" };
    expect(withChecks(key, [{ model: "b", check: "ok" }]).endpoint?.models).toEqual([
      { id: "a" },
      { id: "b", check: "ok" },
    ]);
    expect(withChecks(bare, [{ model: "b", check: "ok" }])).toEqual({ id: "k" });
  });

  test("only a model typed by hand comes off, leaving the others as they were; the provider's stay listed", () => {
    const listed = withListedModels(emptyEndpointDraft(), [{ id: "a" }, { id: "b" }]);
    const d = withTypedModel(withTypedModel(listed, "c") ?? listed, "d") ?? listed;
    expect(d.models.map((m) => [m.id, m.typed === true])).toEqual([
      ["a", false],
      ["b", false],
      ["c", true],
      ["d", true],
    ]);
    expect(withoutModel(d, "c").models.map((m) => [m.id, m.on])).toEqual([
      ["a", false],
      ["b", false],
      ["d", true],
    ]);
    expect(withoutModel(d, "a")).toEqual(d);
    expect(d.models).toHaveLength(4);
  });

  test("a typed id the provider lists becomes the provider's, ticked as it was; a saved model is nobody's to remove", () => {
    let d = withTypedModel(emptyEndpointDraft(), "m") ?? emptyEndpointDraft();
    expect(d.models[0]).toEqual({ id: "m", on: true, typed: true });
    // Typing a listed id ticks it and leaves it the provider's.
    expect(withTypedModel(withListedModels(emptyEndpointDraft(), [{ id: "x" }]), "x")?.models).toEqual([
      { id: "x", on: true },
    ]);
    d = withListedModels(d, [{ id: "m", label: "M" }]);
    expect(d.models).toEqual([{ id: "m", label: "M", on: true }]);
    expect(withoutModel(d, "m").models).toHaveLength(1);
    const saved = draftOfEndpoint("GW", { style: "openai", baseURL: "https://gw.example/v1", models: [{ id: "s" }] });
    expect(saved.models[0]?.typed).toBeUndefined();
    // What the form saves never carries where a model came from.
    expect(endpointModelsOf(withTypedModel(saved, "t") ?? saved)?.some((m) => "typed" in m)).toBe(false);
  });

  test("listed models start off, typed ones on; a typed id that isn't one is refused", () => {
    let d = withListedModels({ ...emptyEndpointDraft(), name: "GW", baseURL: "https://gw.example/v1" }, [
      { id: "a" },
      { id: "b" },
    ]);
    expect(d.models.map((m) => [m.id, m.on])).toEqual([
      ["a", false],
      ["b", false],
    ]);
    expect(endpointReady(d)).toBe(false);
    expect(withTypedModel(d, "bad id")).toBeNull();
    d = withTypedModel(d, " b ") ?? d;
    d = withTypedModel(d, "c:7b") ?? d;
    expect(d.models.filter((m) => m.on).map((m) => m.id)).toEqual(["b", "c:7b"]);
    // Listing again keeps what was chosen.
    d = withListedModels(d, [{ id: "b" }, { id: "d" }]);
    expect(d.models.map((m) => m.id)).toEqual(["a", "b", "c:7b", "d"]);
    expect(endpointReady(d)).toBe(true);
  });

  test("manual prices can be partial, accept commas and keep zero", () => {
    expect(parsePrice("")).toBeUndefined();
    expect(parsePrice("0,5")).toBe(0.5);
    expect(parsePrice("-1")).toBeNull();
    expect(parsePrice("10001")).toBeNull();
    expect(
      endpointModelsOf({ models: [{ id: "a", on: true, manual: { input: "0", cacheRead: "0,5", image: false } }] }),
    ).toEqual([{ id: "a", overrides: { prices: { input: 0, cacheRead: 0.5 }, image: false } }]);
    expect(endpointModelsOf({ models: [{ id: "a", on: true, manual: { contextWindow: "1.5" } }] })).toBeNull();
    expect(endpointModelsOf({ models: [] })).toBeNull();
  });

  test("refresh and reset keep previous probes and migrate only the remaining legacy prices", () => {
    const discovered = { image: { discoveredAt: "2026-11-26T19:00:00Z", value: true, source: "probe" as const } };
    const draft = draftOfEndpoint("GW", {
      style: "openai",
      baseURL: "https://example.com",
      models: [{ id: "a", prices: { input: 1, output: 2 }, overrides: { image: false }, discovered }],
    });
    const [model] = withListedModels(draft, [
      {
        id: "a",
        discovered: { ...discovered, image: { value: false, source: "catalog", discoveredAt: "2026-11-26T19:00:00Z" } },
      },
    ]).models;
    expect(model?.discovered?.image).toEqual(discovered.image);
    if (!model) throw new Error("Missing model");
    expect(endpointModelsOf({ models: [{ ...model, manual: { ...model.manual, input: undefined } }] })).toEqual([
      { id: "a", discovered, overrides: { prices: { output: 2 }, image: false } },
    ]);
    expect(endpointModelsOf({ models: [{ ...model, manual: {} }] })).toEqual([{ id: "a", discovered, overrides: {} }]);
    expect(pendingAttachments({ id: "a", discovered, check: "ok" })).toEqual(["pdf"]);
    expect(pendingAttachments({ id: "a", check: "failed" })).toEqual([]);
  });

  test("an address worth sending; a saved endpoint back in the form; results in the form's order", () => {
    expect(endpointAddressLooksValid("http://localhost:11434/v1")).toBe(true);
    expect(endpointAddressLooksValid("gw.example")).toBe(false);
    const d = draftOfEndpoint("GW", {
      style: "anthropic",
      baseURL: "https://gw.example/anthropic",
      models: [{ id: "x", prices: { input: 1, output: 3 } }, { id: "y" }],
    });
    expect(d.models).toEqual([
      { id: "x", on: true, manual: { input: "1", output: "3" } },
      { id: "y", on: true, manual: {} },
    ]);
    expect(
      checksInOrder(d, [
        { model: "y", check: "failed", error: "nope" },
        { model: "x", check: "ok" },
      ]).map((c) => c.model),
    ).toEqual(["x", "y"]);
  });
});

describe("endpoint models in the pickers", () => {
  const cred = (id: string, provider = "custom"): Credential => ({
    id,
    provider,
    label: "GW",
    keyHint: "",
    createdAt: "2026-11-04T00:00:00Z",
    revokedAt: null,
  });
  const models: Model[] = [
    {
      id: "claude-sonnet-5-5",
      label: "Claude Sonnet 5.5",
      provider: "anthropic",
      inputUsdPerMTok: 2,
      outputUsdPerMTok: 10,
    },
    {
      id: "custom:c1:llama",
      label: "llama",
      provider: "custom",
      inputUsdPerMTok: 0,
      outputUsdPerMTok: 0,
      endpoint: { credentialId: "c1", name: "OpenGateway" },
      unpriced: true,
    },
    {
      id: "custom:c2:other",
      label: "other",
      provider: "custom",
      inputUsdPerMTok: 0,
      outputUsdPerMTok: 0,
      endpoint: { credentialId: "c2", name: "Elsewhere" },
    },
  ];

  test("under the endpoint's name, only this workspace's live endpoints", () => {
    const groups = modelChoices(models, [cred("c1"), cred("k", "anthropic")], false);
    expect(groups.map(([g]) => g)).toEqual(["anthropic", "OpenGateway"]);
    expect(groups[1]?.[1][0]?.available).toBe(true);
    expect(modelChoices(models, [{ ...cred("c1"), revokedAt: "2026-11-04T00:00:00Z" }], false).map(([g]) => g)).toEqual(
      ["anthropic"],
    );
  });

  test("a model a key lists before the catalog has it shows only in a workspace with that key", () => {
    const listed = {
      id: "claude-zephyr-6",
      label: "claude-zephyr-6",
      provider: "anthropic",
      inputUsdPerMTok: 10,
      outputUsdPerMTok: 50,
      estimated: true,
      listedBy: ["k"],
    };
    const ids = (keys: Parameters<typeof modelChoices>[1]) =>
      modelChoices([listed], keys, true).flatMap(([, list]) => list.map((c) => c.model.id));
    expect(ids([cred("k", "anthropic")])).toEqual(["claude-zephyr-6"]);
    expect(ids([cred("other", "anthropic")])).toEqual([]);
  });

  test("an endpoint's model runs on its own key only; the budget's note for an unpriced one", () => {
    expect(keyRuns(cred("c1"), "custom:c1:llama", models)).toBe(true);
    expect(keyRuns(cred("c1"), "auto", models)).toBe(false);
    expect(keyRuns(cred("k", "anthropic"), "auto", models)).toBe(true);
    expect(keyRuns(cred("c2"), "custom:c1:llama", models)).toBe(false);
    expect(modelUnpriced(models, "custom:c1:llama")).toBe(true);
    expect(modelUnpriced(models, "custom:c2:other")).toBe(false);
    expect(modelUnpriced(undefined, "custom:c1:llama")).toBe(false);
  });

  test("the model a key saves with: an endpoint's own, never Automático, keeping a pinned one it offers", () => {
    // Real credential ids: only these parse as `custom:<credential>:<model>`.
    const a = "0f8fad5b-d9cb-469f-a165-70867728950e";
    const b = "7c9e6679-7425-40de-944b-e07fc1f90ae7";
    const endpointKey = (id: string, own: { id: string; check?: "ok" | "no_tools" | "failed" }[]): Credential => ({
      ...cred(id),
      endpoint: { style: "openai", baseURL: "https://gw.example/v1", models: own },
    });
    const listed: Model[] = [
      ...models,
      { ...models[1], id: `custom:${a}:llama`, endpoint: { credentialId: a, name: "OpenGateway" } } as Model,
      { ...models[1], id: `custom:${b}:first`, endpoint: { credentialId: b, name: "Elsewhere" } } as Model,
      { ...models[1], id: `custom:${b}:llama`, endpoint: { credentialId: b, name: "Elsewhere" } } as Model,
    ];
    // A model that already runs on the key is left alone.
    expect(modelOnKey(cred(a), `custom:${a}:llama`, listed)).toEqual({});
    expect(modelOnKey(cred("k", "anthropic"), "auto", listed)).toEqual({});
    // Another line's model: Automático on a catalog key (it follows the key), the endpoint's own on an endpoint key.
    expect(modelOnKey(cred("k", "anthropic"), `custom:${a}:llama`, listed)).toEqual({ model: "auto" });
    expect(modelOnKey(endpointKey(b, [{ id: "other" }]), `custom:${a}:llama`, listed)).toEqual({
      model: `custom:${b}:other`,
    });
    // A pinned model this endpoint offers too stays, even when it isn't the one it would pick.
    expect(
      modelOnKey(endpointKey(b, [{ id: "first", check: "ok" }, { id: "llama" }]), `custom:${a}:llama`, listed),
    ).toEqual({ model: `custom:${b}:llama` });
    // The key without its endpoint: the models listed for it, the pinned one kept there too.
    expect(modelOnKey(cred(b), `custom:${a}:llama`, listed)).toEqual({ model: `custom:${b}:llama` });
    expect(modelOnKey(cred(b), "claude-sonnet-5-5", listed)).toEqual({ model: `custom:${b}:first` });
    // Nothing known of its models: Automático, which the server pins to one of the endpoint's.
    expect(modelOnKey(cred(b), "claude-sonnet-5-5", models)).toEqual({ model: "auto" });
    // Best last test first: ok, then never tested, then no tools, then failed.
    const pick = (own: { id: string; check?: "ok" | "no_tools" | "failed" }[]) =>
      modelOnKey(endpointKey(b, own), "auto", listed);
    expect(
      pick([
        { id: "slow", check: "failed" },
        { id: "good", check: "ok" },
      ]),
    ).toEqual({ model: `custom:${b}:good` });
    expect(pick([{ id: "slow", check: "failed" }, { id: "new" }])).toEqual({ model: `custom:${b}:new` });
    expect(
      pick([
        { id: "slow", check: "failed" },
        { id: "chat", check: "no_tools" },
      ]),
    ).toEqual({ model: `custom:${b}:chat` });
  });
});

test("automatic probes test catalog hints but skip authoritative and manual fields", () => {
  const discoveredAt = "2026-11-26T19:00:00Z";
  expect(
    pendingAttachments({
      id: "a",
      check: "ok",
      discovered: {
        image: { value: false, source: "catalog", discoveredAt },
        pdf: { value: true, source: "endpoint", discoveredAt },
      },
    }),
  ).toEqual(["image"]);
  expect(pendingAttachments({ id: "a", check: "ok", overrides: { image: false } })).toEqual(["pdf"]);
});

test("refresh merges every discovered field using source and date", () => {
  const old = "2026-01-01T00:00:00Z";
  const recent = "2026-02-01T00:00:00Z";
  const draft = {
    ...emptyEndpointDraft(),
    models: [
      {
        id: "a",
        on: true,
        discovered: {
          contextWindow: { value: 100, source: "endpoint" as const, discoveredAt: old },
          prices: { input: { value: 1, source: "catalog" as const, discoveredAt: old } },
          image: { value: true, source: "probe" as const, discoveredAt: old },
        },
      },
    ],
  };
  const updated = withListedModels(draft, [
    {
      id: "a",
      discovered: {
        contextWindow: { value: 200, source: "catalog", discoveredAt: recent },
        prices: {
          input: { value: 0, source: "catalog", discoveredAt: recent },
          output: { value: 3, source: "endpoint", discoveredAt: recent },
        },
        image: { value: false, source: "endpoint", discoveredAt: recent },
      },
    },
  ]);
  expect(updated.models[0]?.discovered).toEqual({
    contextWindow: { value: 100, source: "endpoint", discoveredAt: old },
    prices: {
      input: { value: 0, source: "catalog", discoveredAt: recent },
      output: { value: 3, source: "endpoint", discoveredAt: recent },
    },
    image: { value: false, source: "endpoint", discoveredAt: recent },
  });
});

test("forced retest includes only fields the server can probe", () => {
  const date = "2026-01-01T00:00:00Z";
  const model = {
    id: "m",
    check: "ok" as const,
    overrides: { image: false },
    discovered: { pdf: { value: true, source: "endpoint" as const, discoveredAt: date } },
  };
  expect(pendingAttachments(model, true)).toEqual([]);
  expect(
    pendingAttachments(
      { ...model, overrides: {}, discovered: { pdf: { value: true, source: "probe", discoveredAt: date } } },
      true,
    ),
  ).toEqual(["image", "pdf"]);
});

test("endpoint effort choices round trip and fall back to discovered levels", () => {
  const discovered = {
    efforts: { value: ["max", "unknown", "low"], source: "endpoint" as const, discoveredAt: "2026-01-01T00:00:00Z" },
  };
  const base = { id: "m", on: true, discovered };
  expect(modelEfforts(base)).toEqual(["low", "max"]);
  expect(modelEfforts({ id: "m", on: true })).toBeUndefined();
  const chosen = setModelEfforts(base, ["max", "medium", "max"]);
  expect(modelEfforts(chosen)).toEqual(["medium", "max"]);
  const models = endpointModelsOf({ models: [chosen] });
  expect(models?.[0]?.overrides?.efforts).toEqual(["medium", "max"]);
  const restored = draftOfEndpoint("gateway", {
    style: "openai",
    baseURL: "https://gw.example/v1",
    models: models ?? [],
  });
  const restoredModel = restored.models[0];
  expect(restoredModel ? modelEfforts(restoredModel) : undefined).toEqual(["medium", "max"]);
  if (!restoredModel) throw new Error("missing restored model");
  const cleared = setModelEfforts(restoredModel, []);
  expect(modelEfforts(cleared)).toEqual(["low", "max"]);
  expect(endpointModelsOf({ models: [cleared] })?.[0]?.overrides?.efforts).toBeUndefined();
  expect(endpointModelsOf({ models: [{ ...base, manual: { efforts: [] } }] })?.[0]?.overrides?.efforts).toBeUndefined();
});

test("unsupported discovered efforts and empty overrides remain unknown", () => {
  const discovered = {
    efforts: { value: ["minimal"], source: "endpoint" as const, discoveredAt: "2026-01-01T00:00:00Z" },
  };
  expect(modelEfforts({ id: "m", on: true, discovered })).toBeUndefined();
  const draft = draftOfEndpoint("gateway", {
    style: "openai",
    baseURL: "https://example.com",
    models: [{ id: "m", discovered, overrides: { efforts: [] } }],
  });
  expect(draft.models[0]?.manual?.efforts).toBeUndefined();
  const model = draft.models[0];
  expect(model ? modelEfforts(model) : undefined).toBeUndefined();
});
