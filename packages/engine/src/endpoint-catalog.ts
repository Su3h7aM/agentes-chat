import { isDeepStrictEqual } from "node:util";
import { readCapped } from "@agenteschat/adapters";
import {
  type EndpointCatalogHint,
  type EndpointModelDiscovery,
  inputAttachmentCapabilities,
  type ListedEndpointModel,
  MODELS_DEV_URL,
  mergeEndpointDiscovery,
  modelFeedsOn,
  normalizeEndpointDiscovery,
  REASONING_EFFORTS,
  type ReasoningEffort,
} from "@agenteschat/providers";
import type { EndpointModel } from "./endpoints";

export type { EndpointCatalogHint } from "@agenteschat/providers";

/**
 * models.dev's public catalog (`https://models.dev/api.json`), read once a day and matched to a workspace endpoint's
 * models (ADR 0146): context window, prices, modalities and reasoning efforts the endpoint itself didn't name. Only
 * the endpoint's own address, an explicit upstream hint or a unique canonical id identifies a model: a generic gateway
 * never borrows a same-named model's price.
 */
type Capabilities = Pick<
  ListedEndpointModel,
  "contextWindow" | "maxOutputTokens" | "prices" | "image" | "pdf" | "efforts"
>;
type Provider = {
  key: string;
  api?: string;
  models: Map<string, Capabilities>;
  canonical: Map<string, Capabilities[]>;
};

const TTL = 24 * 60 * 60 * 1000;
const RETRY = 60_000;
const LIMIT = 16_000_000;

function record(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function tokens(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 && value <= 10_000_000
    ? value
    : undefined;
}

function price(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 10_000
    ? Math.round(value * 1e6) / 1e6
    : undefined;
}

function apiPrefix(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  try {
    const url = new globalThis.URL(raw);
    if (url.protocol === "https:" || url.protocol === "http:") return url.origin + url.pathname.replace(/\/+$/, "");
  } catch {
    return undefined;
  }
}

function catalogEfforts(value: unknown): ReasoningEffort[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const entry = value.map(record).find((item) => item.type === "effort");
  const values = Array.isArray(entry?.values) ? entry.values : [];
  const levels = REASONING_EFFORTS.filter((level) => values.includes(level));
  return levels.length ? levels : undefined;
}

export function indexEndpointCatalog(body: unknown) {
  const providers: Provider[] = [];
  const providersByKey = new Map<string, Provider>();
  const bareCanonicals = new Map<string, Set<string>>();
  const canonicalEntries = new Map<string, Capabilities[]>();
  const add = <T>(index: Map<string, T[]>, id: string, entry: T) => {
    const entries = index.get(id);
    if (entries) entries.push(entry);
    else index.set(id, [entry]);
  };
  const addCanonicalKey = (alias: string, canonicalId: string) => {
    const set = bareCanonicals.get(alias);
    if (set) set.add(canonicalId);
    else bareCanonicals.set(alias, new Set([canonicalId]));
  };
  for (const [key, rawProvider] of Object.entries(record(body))) {
    const provider = record(rawProvider);
    const models = new Map<string, Capabilities>();
    const providerCanonical = new Map<string, Capabilities[]>();
    const entry: Provider = { key, api: apiPrefix(provider.api), models, canonical: providerCanonical };
    providers.push(entry);
    providersByKey.set(key, entry);
    for (const [id, rawModel] of Object.entries(record(provider.models))) {
      const model = record(rawModel);
      const input = record(model.modalities).input;
      const limits = record(model.limit);
      const cost = record(model.cost);
      const efforts = catalogEfforts(model.reasoning_options);
      const inputPrice = price(cost.input);
      const outputPrice = price(cost.output);
      const cacheRead = price(cost.cache_read);
      const cacheWrite = price(cost.cache_write);
      const prices = {
        ...(inputPrice === undefined ? {} : { input: inputPrice }),
        ...(outputPrice === undefined ? {} : { output: outputPrice }),
        ...(cacheRead === undefined ? {} : { cacheRead }),
        ...(cacheWrite === undefined ? {} : { cacheWrite }),
      };
      const caps: Capabilities = {
        ...(tokens(limits.context) === undefined ? {} : { contextWindow: tokens(limits.context) }),
        ...(tokens(limits.output) === undefined ? {} : { maxOutputTokens: tokens(limits.output) }),
        ...(Object.keys(prices).length ? { prices } : {}),
        ...(Array.isArray(input) && input.every((item) => typeof item === "string")
          ? inputAttachmentCapabilities(input)
          : {}),
        ...(efforts ? { efforts } : {}),
      };
      models.set(id, caps);
      if (typeof model.canonical_model_id === "string" && model.canonical_model_id.trim()) {
        const canonical = model.canonical_model_id.trim();
        add(providerCanonical, canonical, caps);
        add(canonicalEntries, canonical, caps);
        if (canonical.includes("/")) {
          const slash = id.lastIndexOf("/");
          addCanonicalKey(id, canonical);
          if (slash >= 0) addCanonicalKey(id.slice(slash + 1), canonical);
        }
      }
    }
  }
  return {
    providers: providers.sort((a, b) => (b.api?.length ?? 0) - (a.api?.length ?? 0)),
    providersByKey,
    bareCanonicals,
    canonicalEntries,
  };
}

type Catalog = ReturnType<typeof indexEndpointCatalog>;
const caches = new WeakMap<
  typeof fetch,
  { catalog?: Catalog; pending?: Promise<Catalog | undefined>; retryAt: number }
>();

/**
 * models.dev's catalog, fetched at most once a process (or a test's fetch function), cached a day and retried after a
 * minute. Never read with `MODEL_FEEDS=off`.
 */
export function loadEndpointCatalog(read: typeof fetch = fetch): Promise<Catalog | undefined> {
  if (!modelFeedsOn()) return Promise.resolve(undefined);
  const cache = caches.get(read) ?? { retryAt: 0 };
  caches.set(read, cache);
  if (!cache.pending && Date.now() >= cache.retryAt) {
    cache.pending = (async () => {
      try {
        const response = await read(MODELS_DEV_URL, { signal: AbortSignal.timeout(5_000), redirect: "error" });
        const bytes = response.ok ? await readCapped(response, LIMIT) : null;
        if (!bytes) throw new Error("Could not read models.dev");
        const catalog = indexEndpointCatalog(JSON.parse(new TextDecoder().decode(bytes)));
        if (!catalog.providers.some((provider) => provider.models.size)) throw new Error("Empty models.dev catalog");
        cache.catalog = catalog;
        cache.retryAt = Date.now() + TTL;
      } catch {
        cache.retryAt = Date.now() + RETRY;
      }
      return cache.catalog;
    })().finally(() => {
      cache.pending = undefined;
    });
  }
  return cache.catalog ? Promise.resolve(cache.catalog) : (cache.pending ?? Promise.resolve(undefined));
}

function lookupInProvider(provider: Provider, modelId: string, canonicalId?: string): Capabilities | undefined {
  const slash = modelId.indexOf("/");
  const bare = slash < 0 ? modelId : modelId.slice(slash + 1);
  const lookupId = slash < 0 || modelId.slice(0, slash) === provider.key ? bare : modelId;
  const exact = provider.models.get(modelId) ?? provider.models.get(lookupId);
  if (exact) return exact;
  if (canonicalId) {
    const byHint = provider.canonical.get(canonicalId);
    if (byHint?.length === 1) return byHint[0];
  }
  const aliases = provider.canonical.get(modelId) ?? provider.canonical.get(lookupId);
  return aliases?.length === 1 ? aliases[0] : undefined;
}

function resolveCanonical(catalog: Catalog, key: string): string | undefined {
  const canonicals = catalog.bareCanonicals.get(key);
  if (!canonicals || canonicals.size === 0) return undefined;
  if (canonicals.size === 1) return [...canonicals][0];
  const suffix = `/${key}`;
  const exactMatches = [...canonicals].filter((c) => c.endsWith(suffix));
  return exactMatches.length === 1 ? exactMatches[0] : undefined;
}

function lookupCatalogModel(
  modelId: string,
  baseURL: string,
  catalog: Catalog,
  hint?: EndpointCatalogHint,
): Capabilities | undefined {
  const base = apiPrefix(baseURL);
  const urlMatches = catalog.providers.filter(({ api }) => api && (api === base || base?.startsWith(`${api}/`)));
  const longest = urlMatches[0]?.api?.length;
  const urlProviders = urlMatches.filter((p) => p.api?.length === longest);
  if (urlProviders.length > 0) {
    return urlProviders.length === 1 && urlProviders[0]
      ? lookupInProvider(urlProviders[0], modelId, hint?.canonicalId)
      : undefined;
  }

  if (hint?.canonicalId?.includes("/")) {
    const slash = hint.canonicalId.indexOf("/");
    const prov = catalog.providersByKey.get(hint.canonicalId.slice(0, slash));
    const found = prov && lookupInProvider(prov, hint.canonicalId.slice(slash + 1), hint.canonicalId);
    if (found) return found;
  }
  let explicitSinglePrefixUnmatched = false;
  const firstSlash = modelId.indexOf("/");
  if (firstSlash > 0) {
    const firstProv = catalog.providersByKey.get(modelId.slice(0, firstSlash));
    if (firstProv) {
      const found = lookupInProvider(firstProv, modelId, hint?.canonicalId);
      if (found) return found;
      if (modelId.indexOf("/", firstSlash + 1) < 0) explicitSinglePrefixUnmatched = true;
    }
    const lastSlash = modelId.lastIndexOf("/");
    if (lastSlash > firstSlash) {
      const prefix = modelId.slice(0, lastSlash);
      const segSlash = prefix.lastIndexOf("/");
      const secondLast = segSlash < 0 ? prefix : prefix.slice(segSlash + 1);
      const suffixModel = modelId.slice(lastSlash + 1);
      const nestedProv = catalog.providersByKey.get(secondLast);
      if (nestedProv) {
        const found = lookupInProvider(nestedProv, suffixModel, hint?.canonicalId);
        if (found) return found;
      }
    }
  }
  if (hint?.ownedBy) {
    const ownedProv = catalog.providersByKey.get(hint.ownedBy);
    if (ownedProv) {
      const bare = modelId.includes("/") ? modelId.slice(modelId.lastIndexOf("/") + 1) : modelId;
      const found = lookupInProvider(ownedProv, modelId, hint?.canonicalId) ?? lookupInProvider(ownedProv, bare);
      if (found) return found;
    }
  }
  if (explicitSinglePrefixUnmatched) return undefined;

  const bare = modelId.includes("/") ? modelId.slice(modelId.lastIndexOf("/") + 1) : modelId;
  const canonical =
    (hint?.canonicalId && !hint.canonicalId.includes("/") ? resolveCanonical(catalog, hint.canonicalId) : undefined) ??
    resolveCanonical(catalog, modelId) ??
    (bare !== modelId ? resolveCanonical(catalog, bare) : undefined);
  if (!canonical) return undefined;
  const slash = canonical.indexOf("/");
  if (slash > 0) {
    const ownerProv = catalog.providersByKey.get(canonical.slice(0, slash));
    if (ownerProv) {
      const found = lookupInProvider(ownerProv, canonical.slice(slash + 1), canonical);
      if (found) return found;
    }
  }
  const entries = catalog.canonicalEntries.get(canonical);
  return entries?.length === 1 ? entries[0] : undefined;
}

/** Fills a listed model's missing fields from the catalog; fields the endpoint named always win. */
export function enrichListedModel(
  model: ListedEndpointModel,
  baseURL: string,
  catalog: Catalog,
  hint?: EndpointCatalogHint,
): ListedEndpointModel {
  const known = lookupCatalogModel(model.id, baseURL, catalog, hint ?? model.hint);
  if (!known) return model;
  const prices = {
    ...known.prices,
    ...model.prices,
  };
  const cleanPrices = Object.fromEntries(
    Object.entries(prices).filter(([, value]) => value !== undefined),
  ) as ListedEndpointModel["prices"];
  const contextWindow = model.contextWindow ?? known.contextWindow;
  const output = model.maxOutputTokens ?? known.maxOutputTokens;
  const maxOutputTokens = output === undefined ? undefined : Math.min(contextWindow ?? output, output);
  const image = model.image ?? known.image;
  const pdf = model.pdf ?? known.pdf;
  const efforts = model.efforts ?? known.efforts;
  return {
    ...model,
    ...(contextWindow === undefined ? {} : { contextWindow }),
    ...(maxOutputTokens === undefined ? {} : { maxOutputTokens }),
    ...(cleanPrices && Object.keys(cleanPrices).length ? { prices: cleanPrices } : {}),
    ...(image === undefined ? {} : { image }),
    ...(pdf === undefined ? {} : { pdf }),
    ...(efforts === undefined ? {} : { efforts }),
  };
}

function withoutCatalogDiscovery(value: EndpointModelDiscovery | undefined): EndpointModelDiscovery | undefined {
  if (!value) return undefined;
  const kept = Object.fromEntries(
    Object.entries(value).filter(([key, field]) => key !== "prices" && record(field).source !== "catalog"),
  ) as EndpointModelDiscovery;
  if (value.prices) {
    const prices = Object.fromEntries(
      Object.entries(value.prices).filter(([, field]) => record(field).source !== "catalog"),
    );
    if (Object.keys(prices).length) kept.prices = prices;
  }
  return Object.keys(kept).length ? kept : undefined;
}

/** Fills stored discovery from the catalog (nano-USD prices), keeping endpoint and probe values. */
export function enrichEndpointModel(
  model: EndpointModel,
  baseURL: string,
  catalog: Catalog,
  hint?: EndpointCatalogHint,
): EndpointModel {
  const known = lookupCatalogModel(model.id, baseURL, catalog, hint);
  const normalized = normalizeEndpointDiscovery(model.discovered);
  const existing = withoutCatalogDiscovery(normalized);
  const now = new Date().toISOString();
  const discovered: EndpointModelDiscovery = {};
  for (const key of ["contextWindow", "maxOutputTokens", "image", "pdf", "efforts"] as const) {
    const value = known?.[key];
    if (value !== undefined && !existing?.[key]) {
      const prior = normalized?.[key];
      const field =
        prior?.source === "catalog" && isDeepStrictEqual(prior.value, value)
          ? prior
          : { value, source: "catalog" as const, discoveredAt: now };
      Object.assign(discovered, { [key]: field });
    }
  }
  for (const key of ["input", "output", "cacheRead", "cacheWrite"] as const) {
    const usd = known?.prices?.[key];
    if (usd !== undefined && !existing?.prices?.[key]) {
      discovered.prices ??= {};
      const value = Math.round(usd * 1000);
      const prior = normalized?.prices?.[key];
      discovered.prices[key] =
        prior?.source === "catalog" && prior.value === value ? prior : { value, source: "catalog", discoveredAt: now };
    }
  }
  const merged = mergeEndpointDiscovery(existing, discovered);
  if (!merged || !Object.keys(merged).length) {
    if (!model.discovered) return model;
    const { discovered: _discarded, ...withoutDiscovery } = model;
    return withoutDiscovery;
  }
  return isDeepStrictEqual(merged, model.discovered) ? model : { ...model, discovered: merged };
}
