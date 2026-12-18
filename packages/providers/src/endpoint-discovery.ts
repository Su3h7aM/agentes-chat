import { type ModelLimits, REASONING_EFFORTS, type ReasoningEffort, readModelLimits } from "./model-limits";

/** A listed endpoint model's discovered metadata (ADR 0146). Prices are in US dollars per million tokens. */
export type EndpointPriceField = "input" | "output" | "cacheRead" | "cacheWrite";
export interface EndpointCatalogHint {
  canonicalId?: string;
  ownedBy?: string;
}

export interface ListedEndpointModel extends ModelLimits {
  id: string;
  label?: string;
  prices?: Partial<Record<EndpointPriceField, number>>;
  image?: boolean;
  pdf?: boolean;
  /** Upstream identity hints for catalog enrichment; never stored. */
  hint?: EndpointCatalogHint;
}

type Raw = Record<string, unknown>;
const obj = (v: unknown): Raw | null => (v && typeof v === "object" && !Array.isArray(v) ? (v as Raw) : null);
const MODEL_ID = /^[\w.:/@+-]{1,200}$/;
const MAX_MODELS = 500;
const MAX_PER_MILLION = 10_000;
const MAX_TOKENS = 10_000_000;
const boolFlag = (value: unknown): boolean | undefined => (typeof value === "boolean" ? value : undefined);

const tokenLimit = (...values: unknown[]) =>
  values.find(
    (value): value is number =>
      typeof value === "number" && Number.isSafeInteger(value) && value > 0 && value <= MAX_TOKENS,
  );

/** US dollars per million tokens, to six decimals, when the input is a sane number. */
const perMillion = (value: unknown, scale: number): number | undefined => {
  if (typeof value !== "number" && (typeof value !== "string" || !value.trim())) return undefined;
  const usd = Number(value) * scale;
  if (!Number.isFinite(usd) || usd < 0 || usd > MAX_PER_MILLION) return undefined;
  return Math.round(usd * 1e6) / 1e6;
};

/** Which attachment formats an input-modality list names; a complete text list makes absent formats false. */
export function inputAttachmentCapabilities(input: string[], fileIsPdf = false): { image?: boolean; pdf?: boolean } {
  const values = input.map((value) => value.trim().toLowerCase());
  const complete = values.includes("text") || values.includes("text/plain");
  const image = values.some((v) => v === "image" || v.startsWith("image/"));
  const pdf = values.some((v) => v === "pdf" || v === "application/pdf" || (fileIsPdf && v === "file"));
  return {
    ...(image || complete ? { image } : {}),
    ...(pdf || complete ? { pdf } : {}),
  };
}

function knownEfforts(values: unknown[]): ReasoningEffort[] | undefined {
  const found = new Set<ReasoningEffort>();
  for (const value of values) {
    const token = typeof value === "string" ? value.toLowerCase() : "";
    if ((REASONING_EFFORTS as readonly string[]).includes(token)) found.add(token as ReasoningEffort);
  }
  const ordered = REASONING_EFFORTS.filter((level) => found.has(level));
  return ordered.length ? ordered : undefined;
}

function listedEfforts(row: Raw, limits: ModelLimits): ReasoningEffort[] | undefined {
  if (limits.efforts !== undefined) return limits.efforts;
  const reasoning = obj(row.reasoning);
  if (reasoning?.supported_efforts === null) return [...REASONING_EFFORTS];
  const candidates: unknown[] = [];
  if (Array.isArray(row.reasoning_levels)) candidates.push(...row.reasoning_levels);
  if (Array.isArray(row.supported_reasoning_levels)) {
    candidates.push(
      ...row.supported_reasoning_levels.map((item) => (typeof item === "string" ? item : obj(item)?.effort)),
    );
  }
  const capabilities = obj(row.capabilities);
  const capEffort = obj(capabilities?.effort);
  if (capEffort && capEffort.supported !== false) {
    candidates.push(...REASONING_EFFORTS.filter((level) => obj(capEffort[level])?.supported === true));
  }
  const cliProxy = obj(row.thinking);
  if (Array.isArray(cliProxy?.levels)) candidates.push(...cliProxy.levels);
  for (const key of ["supported_effort_levels", "reasoning_efforts"] as const) {
    if (Array.isArray(row[key])) candidates.push(...row[key]);
  }
  if (Array.isArray(row.reasoning_options)) {
    const entry = row.reasoning_options.map(obj).find((item) => item?.type === "effort");
    if (Array.isArray(entry?.values)) candidates.push(...entry.values);
  }
  return knownEfforts(candidates);
}

function extractPrices(row: Raw): ListedEndpointModel["prices"] {
  const pricing = obj(row.pricing);
  const cost = obj(row.cost);
  const costText = obj(cost?.text);
  const costInput = obj(costText?.input);
  const costCache = obj(costInput?.cache);
  const costOutput = obj(costText?.output);
  const input =
    perMillion(pricing?.prompt, 1e6) ??
    perMillion(pricing?.input, 1e6) ??
    perMillion(row.input_cost_per_token, 1e6) ??
    perMillion(costInput?.price, 1) ??
    perMillion(cost?.input, 1);
  const output =
    perMillion(pricing?.completion, 1e6) ??
    perMillion(pricing?.output, 1e6) ??
    perMillion(row.output_cost_per_token, 1e6) ??
    perMillion(costOutput?.price, 1) ??
    perMillion(cost?.output, 1);
  const cacheRead =
    perMillion(pricing?.input_cache_read, 1e6) ??
    perMillion(pricing?.cache_read, 1e6) ??
    perMillion(row.cache_read_input_token_cost, 1e6) ??
    perMillion(costCache?.read, 1) ??
    perMillion(cost?.cache_read, 1);
  const cacheWrite =
    perMillion(pricing?.input_cache_write, 1e6) ??
    perMillion(pricing?.cache_write, 1e6) ??
    perMillion(row.cache_creation_input_token_cost, 1e6) ??
    perMillion(costCache?.write, 1) ??
    perMillion(cost?.cache_write, 1);
  const prices = {
    ...(input === undefined ? {} : { input }),
    ...(output === undefined ? {} : { output }),
    ...(cacheRead === undefined ? {} : { cacheRead }),
    ...(cacheWrite === undefined ? {} : { cacheWrite }),
  };
  return Object.keys(prices).length ? prices : undefined;
}

function listedCapabilities(r: Raw, fileIsPdf: boolean): Omit<ListedEndpointModel, "id" | "label" | "hint"> {
  const top = obj(r.top_provider);
  const limit = obj(r.limit);
  const arch = obj(r.architecture);
  const capabilities = obj(r.capabilities);
  const pricing = obj(r.pricing);
  const limits = readModelLimits(r);
  const contextWindow =
    limits.contextWindow ?? tokenLimit(top?.context_length, top?.context_window, top?.max_input_tokens, limit?.context);
  const output = limits.maxOutputTokens ?? tokenLimit(top?.max_output_tokens, top?.max_completion_tokens);
  const maxOutputTokens =
    limits.maxOutputTokens ?? (output === undefined ? undefined : Math.min(contextWindow ?? output, output));
  const modalities = [r.input_modalities, arch?.input_modalities, obj(r.modalities)?.input].find(
    (value): value is string[] => Array.isArray(value) && value.length > 0 && value.every((v) => typeof v === "string"),
  );
  const openRouterShaped = Boolean(
    arch?.input_modalities &&
      (typeof arch.modality === "string" || pricing?.prompt !== undefined || Array.isArray(r.supported_parameters)),
  );
  const fromModalities = modalities ? inputAttachmentCapabilities(modalities, fileIsPdf || openRouterShaped) : {};
  const venice = obj(obj(r.model_spec)?.capabilities);
  const image =
    fromModalities.image ??
    boolFlag(obj(capabilities?.image_input)?.supported) ??
    boolFlag(r.supports_vision) ??
    boolFlag(venice?.supportsVision);
  const pdf = fromModalities.pdf ?? boolFlag(obj(capabilities?.pdf_input)?.supported) ?? boolFlag(r.supports_pdf_input);
  const efforts = listedEfforts(r, limits);
  const prices = extractPrices(r);
  return {
    ...(contextWindow === undefined ? {} : { contextWindow }),
    ...(maxOutputTokens === undefined ? {} : { maxOutputTokens }),
    ...(prices ? { prices } : {}),
    ...(image === undefined ? {} : { image }),
    ...(pdf === undefined ? {} : { pdf }),
    ...(efforts === undefined ? {} : { efforts }),
    ...(limits.reasoningContent ? { reasoningContent: true as const } : {}),
  };
}

function rowHint(row: Raw): EndpointCatalogHint | undefined {
  const canonicalId = [row.canonical_id, row.canonical_model_id, row.baseModelId, obj(row.litellm_params)?.model]
    .find((value): value is string => typeof value === "string" && value.trim().length > 0)
    ?.trim();
  const ownedBy = [row.owned_by, row.provider]
    .find((value): value is string => typeof value === "string" && value.trim().length > 0)
    ?.trim()
    .toLowerCase();
  return canonicalId || ownedBy
    ? { ...(canonicalId ? { canonicalId } : {}), ...(ownedBy ? { ownedBy } : {}) }
    : undefined;
}

/**
 * The model ids an endpoint lists: `{ data: [{ id }] }` (OpenAI's and Anthropic's `GET /v1/models`, LiteLLM, vLLM,
 * LM Studio, Ollama's `/v1`), or Ollama's own `{ models: [{ model | name }] }`. Metadata a row carries (limits, prices,
 * modalities, efforts) is read; ids that don't look like one are dropped, repeats too, at most 500.
 */
export function parseEndpointModels(body: unknown, options: { fileIsPdf?: boolean } = {}): ListedEndpointModel[] {
  const root = obj(body);
  const rows = Array.isArray(root?.data) ? root.data : Array.isArray(root?.models) ? root.models : [];
  const seen = new Set<string>();
  const out: ListedEndpointModel[] = [];
  for (const row of rows) {
    const r = obj(row);
    const id = r && [r.id, r.model, r.name].find((v): v is string => typeof v === "string");
    if (!id || !MODEL_ID.test(id) || seen.has(id)) continue;
    seen.add(id);
    const name = r.display_name ?? (id !== r.name ? r.name : undefined);
    const hint = rowHint(r);
    out.push({
      id,
      ...(typeof name === "string" && name.trim() && name.length <= 120 ? { label: name.trim() } : {}),
      ...listedCapabilities(r, options.fileIsPdf === true),
      ...(hint ? { hint } : {}),
    });
    if (out.length >= MAX_MODELS) break;
  }
  return out;
}

/**
 * LiteLLM's model groups (`GET /model_group/info`): `{ data: [{ model_group, input_cost_per_token,
 * output_cost_per_token }] }`, the group being the id `/v1/models` lists. Prices in US$ per million tokens when both
 * are there, neither negative or above the form's ceiling, and not free (0/0 stays unpriced).
 */
export function parseModelGroupPrices(body: unknown): Map<string, { input: number; output: number }> {
  const root = obj(body);
  const rows = Array.isArray(root?.data) ? root.data : [];
  const out = new Map<string, { input: number; output: number }>();
  for (const row of rows) {
    const r = obj(row);
    const id = r?.model_group;
    if (typeof id !== "string" || !MODEL_ID.test(id) || out.has(id)) continue;
    const input = perMillion(r?.input_cost_per_token, 1e6);
    const output = perMillion(r?.output_cost_per_token, 1e6);
    if (input === undefined || output === undefined) continue;
    if (input === 0 && output === 0) continue;
    out.set(id, { input, output });
  }
  return out;
}
