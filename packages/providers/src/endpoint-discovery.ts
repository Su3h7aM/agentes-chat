import { listedEffortTokens } from "./effort";
import type { EndpointApi } from "./types";

export type DiscoverySource = "endpoint" | "probe" | "catalog";
export type Discovered<T> = { value: T; source: DiscoverySource; discoveredAt: string };
export type DiscoveryPrice = "input" | "output" | "cacheRead" | "cacheWrite";
export interface EndpointModelDiscovery {
  contextWindow?: Discovered<number>;
  maxOutputTokens?: Discovered<number>;
  prices?: Partial<Record<DiscoveryPrice, Discovered<number>>>;
  image?: Discovered<boolean>;
  pdf?: Discovered<boolean>;
  efforts?: Discovered<string[]>;
  api?: Discovered<EndpointApi>;
}
export function shouldProbeAttachment(
  discovered: { source: DiscoverySource } | undefined,
  manual: boolean | undefined,
  force = false,
): boolean {
  return (
    manual === undefined &&
    discovered?.source !== "endpoint" &&
    (force || !discovered || discovered.source === "catalog")
  );
}
type LegacyField<T> = { source: DiscoverySource; value: T; discoveredAt?: string };
export interface LegacyEndpointDiscovery {
  discoveredAt: string;
  limits?: LegacyField<{ contextWindow?: number; maxOutputTokens?: number }>;
  prices?: LegacyField<Partial<Record<DiscoveryPrice, number>>>;
  image?: LegacyField<boolean>;
  pdf?: LegacyField<boolean>;
}
const prices: DiscoveryPrice[] = ["input", "output", "cacheRead", "cacheWrite"];
const rank: Record<DiscoverySource, number> = { endpoint: 3, probe: 2, catalog: 1 };
function choose<T>(a?: Discovered<T>, b?: Discovered<T>): Discovered<T> | undefined {
  if (!a) return b;
  if (!b) return a;
  return rank[b.source] > rank[a.source] ||
    (b.source === a.source && Date.parse(b.discoveredAt) > Date.parse(a.discoveredAt))
    ? b
    : a;
}
/** `discovery` with only the efforts we know, each once; a list with none left says nothing and is dropped. */
function withKnownEfforts(discovery: EndpointModelDiscovery): EndpointModelDiscovery {
  const { efforts, ...rest } = discovery;
  if (!efforts) return discovery;
  const value = listedEffortTokens(efforts.value);
  if (!value) return rest;
  const same = value.length === efforts.value.length && value.every((level, i) => level === efforts.value[i]);
  return same ? discovery : { ...rest, efforts: { ...efforts, value } };
}
export function normalizeEndpointDiscovery(
  value?: EndpointModelDiscovery | LegacyEndpointDiscovery,
): EndpointModelDiscovery | undefined {
  if (!value) return undefined;
  if (!("discoveredAt" in value)) return withKnownEfforts(value);
  const legacy = value as LegacyEndpointDiscovery & EndpointModelDiscovery;
  const { discoveredAt: date, limits, ...rest } = legacy;
  const groupedPrices =
    legacy.prices && "value" in legacy.prices ? (legacy.prices as LegacyEndpointDiscovery["prices"]) : undefined;
  const result: EndpointModelDiscovery = { ...rest, ...(groupedPrices ? { prices: undefined } : {}) };
  if (limits?.value) {
    for (const [key, item] of Object.entries(limits.value)) {
      if (key !== "contextWindow" && key !== "maxOutputTokens" && !(key in result))
        Object.assign(result, { [key]: item });
    }
  }
  if (groupedPrices?.value) {
    for (const [key, item] of Object.entries(groupedPrices.value)) {
      if (!prices.includes(key as DiscoveryPrice)) {
        result.prices ??= {};
        Object.assign(result.prices, {
          [key]: { value: item, source: groupedPrices.source, discoveredAt: groupedPrices.discoveredAt ?? date },
        });
      }
    }
  }
  for (const key of ["contextWindow", "maxOutputTokens"] as const) {
    const n = limits?.value[key];
    if (!result[key] && n !== undefined)
      result[key] = { value: n, source: limits?.source ?? "catalog", discoveredAt: date };
  }
  for (const key of prices) {
    const n = groupedPrices?.value[key];
    if (n !== undefined) {
      result.prices ??= {};
      result.prices[key] ??= {
        value: n,
        source: groupedPrices?.source ?? "catalog",
        discoveredAt: groupedPrices?.discoveredAt ?? date,
      };
    }
  }
  // Legacy rows hold these as `{ source, value }`; the cast avoids a `boolean & string[]` union.
  const byKey = legacy as unknown as Record<string, Discovered<unknown> | undefined>;
  for (const key of ["image", "pdf", "efforts"] as const) {
    const entry = byKey[key];
    if (entry)
      (result as unknown as Record<string, Discovered<unknown>>)[key] = {
        ...entry,
        discoveredAt: entry.discoveredAt ?? date,
      };
  }
  return withKnownEfforts(result);
}
export function mergeEndpointDiscovery(
  a?: EndpointModelDiscovery | LegacyEndpointDiscovery,
  b?: EndpointModelDiscovery | LegacyEndpointDiscovery,
): EndpointModelDiscovery | undefined {
  const first = normalizeEndpointDiscovery(a);
  const second = normalizeEndpointDiscovery(b);
  if (!first && !second) return undefined;
  const result: EndpointModelDiscovery = {
    ...first,
    ...second,
    ...(first?.prices || second?.prices ? { prices: { ...first?.prices, ...second?.prices } } : {}),
  };
  for (const key of ["contextWindow", "maxOutputTokens", "image", "pdf", "efforts", "api"] as const) {
    const chosen = choose(
      first?.[key] as Discovered<number | boolean | string[] | EndpointApi> | undefined,
      second?.[key] as Discovered<number | boolean | string[] | EndpointApi> | undefined,
    );
    if (chosen) Object.assign(result, { [key]: chosen });
  }
  for (const key of prices) {
    const chosen = choose(first?.prices?.[key], second?.prices?.[key]);
    if (chosen) {
      result.prices ??= {};
      result.prices[key] = chosen;
    }
  }
  return result;
}

/** Merge an authoritative listing refresh (its API and efforts), including one that names neither. */
export function mergeEndpointApiRefresh(
  before: EndpointModelDiscovery | LegacyEndpointDiscovery | undefined,
  incoming: EndpointModelDiscovery | LegacyEndpointDiscovery | undefined,
  previousAt?: string,
  incomingAt?: string,
): EndpointModelDiscovery | undefined {
  const first = normalizeEndpointDiscovery(before);
  const second = normalizeEndpointDiscovery(incoming);
  const merged = mergeEndpointDiscovery(first, second);
  if (!merged) return undefined;
  const oldAt = previousAt ?? (first?.api?.source === "endpoint" ? first.api.discoveredAt : undefined);
  if (incomingAt && (!oldAt || Date.parse(incomingAt) >= Date.parse(oldAt))) {
    if (second?.api) merged.api = second.api;
    else if (merged.api?.source === "endpoint") delete merged.api;
  } else if (previousAt && incomingAt && Date.parse(previousAt) > Date.parse(incomingAt)) {
    if (first?.api) merged.api = first.api;
    else if (merged.api?.source === "endpoint") delete merged.api;
  }
  // Its efforts are the listing's too: a newer listing replaces them, or removes them when it names none, and an older
  // one never brings them back. The same listing keeps what a client left out.
  const listedAt = previousAt ?? (first?.efforts?.source === "endpoint" ? first.efforts.discoveredAt : undefined);
  const newer = listedAt && incomingAt ? Date.parse(incomingAt) - Date.parse(listedAt) : 0;
  if (newer) {
    const latest = newer > 0 ? second?.efforts : first?.efforts;
    if (latest) merged.efforts = latest;
    else if (merged.efforts?.source === "endpoint") delete merged.efforts;
  }
  return merged;
}
