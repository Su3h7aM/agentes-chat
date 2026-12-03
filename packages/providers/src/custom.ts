import OpenAI from "openai";
import { createAnthropicProvider } from "./anthropic";
import { parseCustomModel } from "./catalog";
import { EFFORT_SCALE, listedEffortTokens, type ReasoningEffort } from "./effort";
import { createOpenAIProvider, openAIImages } from "./openai";
import { createOpenRouterProvider } from "./openrouter";
import {
  type Endpoint,
  type EndpointApi,
  hasToolImages,
  lostWithoutImages,
  type ModelProvider,
  type ModelResult,
  ProviderError,
  withoutImages,
} from "./types";

/** The APIs a workspace's own endpoint may speak (a gateway, Ollama, vLLM, LM Studio, LiteLLM…). */
export type EndpointStyle = Endpoint["style"];
export const ENDPOINT_STYLES = ["openai", "anthropic"] as const satisfies readonly EndpointStyle[];

/** Normalize stored and entered endpoint addresses without changing OpenAI-compatible custom paths. */
export function normalizeEndpointBase(raw: string, style: EndpointStyle): string {
  const url = new URL(raw.trim());
  const path = url.pathname.replace(/\/+$/, "");
  let base = path.replace(/\/(?:chat\/completions|responses|models)$/, "").replace(/\/v1\/messages$/, "/v1");
  if (style === "anthropic" && !base.endsWith("/v1")) base += "/v1";
  return `${url.origin}${base}`;
}

const LIST_TIMEOUT_MS = 10_000;
const LIST_MAX_BYTES = 2_000_000;
const MAX_LISTED = 500;
const MODEL_ID = /^[\w.:/@+-]{1,200}$/;

type Raw = Record<string, unknown>;
const obj = (v: unknown): Raw | null => (v && typeof v === "object" && !Array.isArray(v) ? (v as Raw) : null);

export interface ListedEndpointModel {
  id: string;
  label?: string;
  api?: EndpointApi;
  caps?: {
    limits?: { contextWindow?: number; maxOutputTokens?: number };
    /** US dollars per million tokens. */
    prices?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number };
    image?: boolean;
    pdf?: boolean;
    /** Effort tokens the endpoint advertises for this model, lowercase, each once, order as listed. */
    efforts?: ReasoningEffort[];
  };
  /** Non-persisted upstream identity hints parsed from `/models` for catalog enrichment. */
  hint?: {
    canonicalId?: string;
    ownedBy?: string;
  };
}

const tokenLimit = (...values: unknown[]) =>
  values.find((value): value is number => typeof value === "number" && Number.isSafeInteger(value) && value > 0);

const boolFlag = (value: unknown): boolean | undefined => (typeof value === "boolean" ? value : undefined);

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

const API_BY_PATH: Record<string, EndpointApi> = {
  "/v1/chat/completions": "chat",
  "/v1/messages": "messages",
  "/v1/responses": "responses",
};

const RECOMMENDED_API: Record<string, EndpointApi> = {
  "chat-completions": "chat",
  responses: "responses",
  messages: "messages",
};

function pathsApi(paths: unknown): EndpointApi | undefined {
  if (!Array.isArray(paths) || paths.length === 0) return undefined;
  const apis = new Set<EndpointApi>();
  for (const value of paths) {
    if (typeof value !== "string") return undefined;
    const path = value.endsWith("/") ? value.slice(0, -1) : value;
    const api = Object.hasOwn(API_BY_PATH, path) ? API_BY_PATH[path] : undefined;
    if (!api) return undefined;
    apis.add(api);
  }
  return apis.size === 1 ? [...apis][0] : undefined;
}

function listedApi(row: Raw, info: Raw | null): EndpointApi | undefined {
  const native = pathsApi(row.native_endpoints);
  if (native) return native;
  if (typeof row.recommended_api === "string" && Object.hasOwn(RECOMMENDED_API, row.recommended_api)) {
    return RECOMMENDED_API[row.recommended_api];
  }
  return pathsApi(info?.supported_endpoints);
}

function readUsdPrice(scale: number, ...values: unknown[]): number | undefined {
  for (const value of values) {
    if (typeof value !== "number" && (typeof value !== "string" || !value.trim())) continue;
    const usd = Number(value) * scale;
    // Match the range the credential API accepts and preserve an explicitly free price.
    if (Number.isFinite(usd) && usd >= 0 && usd <= 10_000) return usd;
  }
}

function extractPrices(row: Raw, info: Raw | null) {
  const pricing = obj(row.pricing);
  const cost = obj(row.cost);
  const costText = obj(cost?.text);
  const costInput = obj(costText?.input);
  const costCache = obj(costInput?.cache);
  const costOutput = obj(costText?.output);
  const perToken = 1_000_000;
  return {
    input:
      readUsdPrice(perToken, pricing?.prompt, pricing?.input, row.input_cost_per_token, info?.input_cost_per_token) ??
      readUsdPrice(1, costInput?.price, cost?.input),
    output:
      readUsdPrice(
        perToken,
        pricing?.completion,
        pricing?.output,
        row.output_cost_per_token,
        info?.output_cost_per_token,
      ) ?? readUsdPrice(1, costOutput?.price, cost?.output),
    cacheRead:
      readUsdPrice(
        perToken,
        pricing?.input_cache_read,
        pricing?.cache_read,
        row.cache_read_input_token_cost,
        info?.cache_read_input_token_cost,
      ) ?? readUsdPrice(1, costCache?.read, cost?.cache_read),
    cacheWrite:
      readUsdPrice(
        perToken,
        pricing?.input_cache_write,
        pricing?.cache_write,
        row.cache_creation_input_token_cost,
        info?.cache_creation_input_token_cost,
      ) ?? readUsdPrice(1, costCache?.write, cost?.cache_write),
  };
}

/** Effort levels advertised across OpenRouter, Magpie, Anthropic, OpenCode, CLIProxyAPI, LiteLLM, and models.dev shapes. */
function listedEfforts(row: Raw, info: Raw | null): ReasoningEffort[] | undefined {
  const reasoning = obj(row.reasoning);
  if (reasoning?.supported_efforts === null) return [...EFFORT_SCALE];
  const openRouter = listedEffortTokens(reasoning?.supported_efforts);
  if (openRouter) return openRouter;

  const magpieFlat = listedEffortTokens(row.reasoning_levels);
  if (magpieFlat) return magpieFlat;
  if (Array.isArray(row.supported_reasoning_levels)) {
    const magpie = listedEffortTokens(
      row.supported_reasoning_levels.map((item) => (typeof item === "string" ? item : obj(item)?.effort)),
    );
    if (magpie) return magpie;
  }

  const capabilities = obj(row.capabilities);
  const capEffort = obj(capabilities?.effort);
  if (capEffort && capEffort.supported !== false) {
    const anthropic = listedEffortTokens(EFFORT_SCALE.filter((level) => obj(capEffort[level])?.supported === true));
    if (anthropic) return anthropic;
  }

  const openCode = listedEffortTokens(obj(capabilities?.reasoning)?.effort);
  if (openCode) return openCode;

  const cliProxy = listedEffortTokens(obj(row.thinking)?.levels);
  if (cliProxy) return cliProxy;

  const extended = listedEffortTokens(
    row.supported_effort_levels ?? row.reasoning_efforts ?? info?.supported_effort_levels ?? info?.reasoning_efforts,
  );
  if (extended) return extended;

  if (Array.isArray(row.reasoning_options)) {
    const entry = row.reasoning_options.map(obj).find((o) => o?.type === "effort");
    return listedEffortTokens(entry?.values);
  }
}

function listedCapabilities(row: Raw, info: Raw | null, fileIsPdf: boolean): ListedEndpointModel["caps"] {
  const top = obj(row.top_provider);
  const limit = obj(row.limit);
  const arch = obj(row.architecture);
  const capabilities = obj(row.capabilities);
  const pricing = obj(row.pricing);
  const modalities = [
    row.input_modalities,
    arch?.input_modalities,
    obj(row.modalities)?.input,
    info?.input_modalities,
  ].find(
    (value): value is string[] => Array.isArray(value) && value.length > 0 && value.every((v) => typeof v === "string"),
  );
  const openRouterShaped = Boolean(
    arch?.input_modalities &&
      (typeof arch.modality === "string" || pricing?.prompt !== undefined || Array.isArray(row.supported_parameters)),
  );
  const fromModalities = modalities ? inputAttachmentCapabilities(modalities, fileIsPdf || openRouterShaped) : {};
  const image =
    fromModalities.image ??
    boolFlag(obj(capabilities?.image_input)?.supported) ??
    boolFlag(row.supports_vision) ??
    boolFlag(info?.supports_vision);
  const pdf =
    fromModalities.pdf ??
    boolFlag(obj(capabilities?.pdf_input)?.supported) ??
    boolFlag(row.supports_pdf_input) ??
    boolFlag(info?.supports_pdf_input);
  const limits = {
    contextWindow: tokenLimit(
      row.context_length,
      row.context_window,
      row.max_model_len,
      row.max_context_length,
      row.max_input_tokens,
      row.inputTokenLimit,
      limit?.context,
      top?.context_length,
      top?.context_window,
      top?.max_input_tokens,
      info?.max_input_tokens,
      info?.context_length,
      info?.context_window,
    ),
    maxOutputTokens: tokenLimit(
      row.max_output_tokens,
      row.max_completion_tokens,
      row.max_tokens,
      row.output_token_limit,
      row.outputTokenLimit,
      limit?.output,
      top?.max_output_tokens,
      top?.max_completion_tokens,
      info?.max_output_tokens,
      info?.max_tokens,
    ),
  };
  const prices = extractPrices(row, info);
  const efforts = listedEfforts(row, info);
  const caps = {
    ...(Object.values(limits).some((value) => value !== undefined) ? { limits } : {}),
    ...(Object.values(prices).some((value) => value !== undefined) ? { prices } : {}),
    ...(image === undefined ? {} : { image }),
    ...(pdf === undefined ? {} : { pdf }),
    ...(efforts ? { efforts } : {}),
  };
  return Object.keys(caps).length ? caps : undefined;
}

function rowHint(row: Raw): ListedEndpointModel["hint"] {
  const canonicalId = [row.canonical_id, row.canonical_model_id, row.baseModelId, obj(row.litellm_params)?.model]
    .find((v): v is string => typeof v === "string" && v.trim().length > 0)
    ?.trim();
  const ownedBy = [row.owned_by, row.provider]
    .find((v): v is string => typeof v === "string" && v.trim().length > 0)
    ?.trim()
    .toLowerCase();
  return canonicalId || ownedBy
    ? { ...(canonicalId ? { canonicalId } : {}), ...(ownedBy ? { ownedBy } : {}) }
    : undefined;
}

/**
 * The model ids an endpoint lists: `{ data: [{ id }] }` (OpenAI's and Anthropic's `GET /v1/models`, LiteLLM, vLLM,
 * LM Studio, OpenRouter, OpenCode, Magpie, CLIProxyAPI, Google), or Ollama's own `{ models: [{ model | name }] }`.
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
    const info = obj(r.model_info);
    const rawName = [
      r.display_name,
      r.displayName,
      typeof r.name === "string" && r.name.trim() !== id && !r.name.trim().startsWith("models/") ? r.name : undefined,
    ].find((v): v is string => typeof v === "string" && v.trim().length > 0);
    const api = listedApi(r, info);
    const caps = listedCapabilities(r, info, options.fileIsPdf === true);
    const hint = rowHint(r);
    out.push({
      id,
      ...(rawName ? { label: rawName.trim().slice(0, 120) } : {}),
      ...(api ? { api } : {}),
      ...(caps ? { caps } : {}),
      ...(hint ? { hint } : {}),
    });
    if (out.length >= MAX_LISTED) break;
  }
  return out;
}

const positive = (v: unknown) => (typeof v === "number" && Number.isSafeInteger(v) && v > 0 ? v : undefined);

/**
 * The most output tokens `model` takes, as an endpoint's model list tells it: its own output limit (`max_output_tokens`,
 * `max_completion_tokens`, a router's `top_provider.max_completion_tokens`, Anthropic's `max_tokens`, Google's
 * `outputTokenLimit`), else a quarter of the window it names (`context_length`, vLLM's `max_model_len`…), since prompt
 * and output share it. Null when the list doesn't name the model or says neither.
 */
export function endpointOutputLimit(body: unknown, model: string): number | null {
  const root = obj(body);
  const rows = Array.isArray(root?.data) ? root.data : Array.isArray(root?.models) ? root.models : [];
  const row = rows.map(obj).find((r) => r && [r.id, r.model, r.name].includes(model));
  if (!row) return null;
  const out =
    positive(row.max_output_tokens) ??
    positive(row.max_completion_tokens) ??
    positive(obj(row.top_provider)?.max_completion_tokens) ??
    positive(row.max_tokens) ??
    positive(row.output_token_limit) ??
    positive(row.outputTokenLimit);
  if (out) return out;
  const window =
    positive(row.context_length) ??
    positive(row.context_window) ??
    positive(row.max_model_len) ??
    positive(row.max_context_length);
  return window ? Math.floor(window / 4) : null;
}

/** A response's body as JSON, read up to `max` bytes: a longer one fails. */
async function cappedJson(res: Response, max: number): Promise<unknown> {
  const reader = res.body?.getReader();
  if (!reader) return null;
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      await reader.cancel();
      throw new ProviderError("the model list is too large", false);
    }
    chunks.push(value);
  }
  return JSON.parse(new TextDecoder().decode(Buffer.concat(chunks)));
}

/**
 * An endpoint's model list, with the key: `GET {baseURL}/models` for Chat Completions, `GET {baseURL}/v1/models` for
 * Anthropic Messages. Ten seconds and 2 MB at most. A refusal or an unreadable answer throws a `ProviderError` whose
 * message the admin reads.
 */
export async function listEndpointModels(
  endpoint: Endpoint,
  apiKey: string,
  http: typeof fetch,
  signal: AbortSignal = AbortSignal.timeout(LIST_TIMEOUT_MS),
): Promise<ListedEndpointModel[]> {
  const body = await endpointModelList(endpoint, apiKey, http, signal);
  const parsed = parseEndpointModels(body);
  if (endpoint.style !== "openai" || parsed.length === 0 || parsed.some((m) => m.caps || m.api)) return parsed;
  const infoMap = await fetchLiteLlmModelInfo(endpoint.baseURL, apiKey, http, signal);
  if (!infoMap?.size) return parsed;
  return parsed.map((model) => {
    const extra = infoMap.get(model.id);
    if (!extra) return model;
    const mergedHint =
      extra.canonicalId || model.hint
        ? {
            ...model.hint,
            ...(extra.canonicalId ? { canonicalId: model.hint?.canonicalId ?? extra.canonicalId } : {}),
          }
        : undefined;
    return {
      ...model,
      ...(extra.api ? { api: extra.api } : {}),
      ...(extra.caps ? { caps: extra.caps } : {}),
      ...(mergedHint ? { hint: mergedHint } : {}),
    };
  });
}

async function fetchLiteLlmModelInfo(
  rawBaseURL: string,
  apiKey: string,
  http: typeof fetch,
  signal: AbortSignal,
): Promise<Map<string, { api?: EndpointApi; caps?: ListedEndpointModel["caps"]; canonicalId?: string }> | undefined> {
  const url = `${normalizeEndpointBase(rawBaseURL, "openai").replace(/\/v1$/, "")}/model/info`;
  try {
    const res = await http(url, {
      headers: { authorization: `Bearer ${apiKey}`, accept: "application/json" },
      signal: AbortSignal.any([signal, AbortSignal.timeout(3_000)]),
    });
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      return undefined;
    }
    const root = obj(await cappedJson(res, LIST_MAX_BYTES));
    if (!Array.isArray(root?.data)) return undefined;
    const map = new Map<string, { api?: EndpointApi; caps?: ListedEndpointModel["caps"]; canonicalId?: string }>();
    for (const item of root.data) {
      const r = obj(item);
      if (!r) continue;
      const info = obj(r.model_info);
      const api = listedApi(r, info);
      const caps = listedCapabilities(r, info, false);
      const canonicalId = rowHint(r)?.canonicalId;
      if (!api && !caps && !canonicalId) continue;
      const entry = { ...(api ? { api } : {}), ...(caps ? { caps } : {}), ...(canonicalId ? { canonicalId } : {}) };
      for (const name of [r.model_name, info?.id]) {
        if (typeof name === "string" && MODEL_ID.test(name.trim())) map.set(name.trim(), entry);
      }
    }
    return map;
  } catch {
    return undefined;
  }
}

/** An endpoint's `GET /models` body (`listEndpointModels`). */
async function endpointModelList(
  endpoint: Endpoint,
  apiKey: string,
  http: typeof fetch,
  signal = AbortSignal.timeout(LIST_TIMEOUT_MS),
): Promise<unknown> {
  const baseURL = normalizeEndpointBase(endpoint.baseURL, endpoint.style);
  const url = endpoint.style === "anthropic" ? `${baseURL.replace(/\/v1$/, "")}/v1/models` : `${baseURL}/models`;
  const headers: Record<string, string> =
    endpoint.style === "anthropic"
      ? { "x-api-key": apiKey, "anthropic-version": "2023-06-01", accept: "application/json" }
      : { authorization: `Bearer ${apiKey}`, accept: "application/json" };
  return readModelList(url, headers, http, signal);
}

/**
 * A model list's JSON body, ten seconds and 2 MB at most. A refusal or an unreadable answer throws a `ProviderError`
 * whose message an admin may read.
 */
export async function readModelList(
  url: string,
  headers: Record<string, string>,
  http: typeof fetch,
  signal: AbortSignal = AbortSignal.timeout(LIST_TIMEOUT_MS),
): Promise<unknown> {
  let res: Response;
  try {
    res = await http(url, { headers, signal });
  } catch (error) {
    throw new ProviderError(`could not reach provider: ${(error as Error).message}`, true);
  }
  if (!res.ok) {
    await res.body?.cancel().catch(() => {});
    throw new ProviderError(`the provider answered ${res.status}`, false, res.status);
  }
  try {
    return await cappedJson(res, LIST_MAX_BYTES);
  } catch (error) {
    if (error instanceof ProviderError) throw error;
    throw new ProviderError("could not read the model list", false);
  }
}

/** A reply's ceilings: a server people pointed us at (stuck, or hostile) can't fill this process's memory or hold a worker. */
export const ENDPOINT_REPLY_MAX_BYTES = 32_000_000;
export const ENDPOINT_CALL_TIMEOUT_MS = 20 * 60_000;

/** `http` with each exchange bounded: done within `timeoutMs` (the body streamed included), its body within `maxBytes`. */
export function boundedFetch(
  http: typeof fetch = fetch,
  limits = { maxBytes: ENDPOINT_REPLY_MAX_BYTES, timeoutMs: ENDPOINT_CALL_TIMEOUT_MS },
): typeof fetch {
  return (async (input: string | URL | Request, init: RequestInit = {}) => {
    const timeout = AbortSignal.timeout(limits.timeoutMs);
    const res = await http(input, { ...init, signal: init.signal ? AbortSignal.any([init.signal, timeout]) : timeout });
    if (!res.body) return res;
    let total = 0;
    const body = res.body.pipeThrough(
      new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
          total += chunk.byteLength;
          if (total > limits.maxBytes) controller.error(new ProviderError("the endpoint's reply is too large", false));
          else controller.enqueue(chunk);
        },
      }),
    );
    return new Response(body, { status: res.status, statusText: res.statusText, headers: res.headers });
  }) as typeof fetch;
}

/** `http` with `headers` set on every request, over what the SDK set itself (its own User-Agent). */
export const withHeaders = (http: typeof fetch, headers: Record<string, string>): typeof fetch =>
  ((input: string | URL | Request, init: RequestInit = {}) => {
    const merged = new Headers(init.headers);
    for (const [name, value] of Object.entries(headers)) merged.set(name, value);
    return http(input, { ...init, headers: merged });
  }) as typeof fetch;

/**
 * What OpenCode's gateway asks of a client that isn't OpenCode itself (opencode.ai/v2/docs/console/go, "Where can I
 * use it", read 2026-11-07): its own User-Agent, never an SDK's, and a stable session id per conversation in
 * `x-opencode-session`. Its Go plan refuses a call without them ("400 Request is missing x-opencode-session"). Null
 * for any other endpoint.
 */
export function endpointHeaders(baseURL: string, session: string, version = "dev"): Record<string, string> | null {
  let host: string;
  try {
    host = new URL(baseURL).hostname.toLowerCase();
  } catch {
    return null;
  }
  return host === "opencode.ai" || host.endsWith(".opencode.ai")
    ? { "user-agent": `agentes.chat/${version}`, "x-opencode-session": session }
    : null;
}

/**
 * The adapter for every workspace endpoint, registered once as `custom`: each call names its endpoint
 * (`StreamOptions.endpoint`) and goes through the catalog's own adapters with that address, Anthropic's in its
 * compatible mode or the Chat Completions one OpenRouter uses. The endpoint's model id is sent, the full
 * `custom:` id comes back (so a catalog id it may share is never priced at the catalog's prices), and a cost the
 * server reports is ignored: the admin's prices count. `version`: this server's, in the User-Agent an endpoint that
 * asks for one gets (`endpointHeaders`).
 */
export function createCustomProvider(
  options: { fetch?: typeof fetch; maxRetries?: number; version?: string; progressNotes?: boolean } = {},
): ModelProvider {
  const bounded = boundedFetch(options.fetch);
  return {
    id: "custom",
    async stream(request, streamOptions): Promise<ModelResult> {
      const { endpoint } = streamOptions;
      const parsed = parseCustomModel(request.model);
      if (!endpoint || !parsed) throw new ProviderError("this model has no endpoint", false);
      const baseURL = normalizeEndpointBase(endpoint.baseURL, endpoint.style);
      const extra = endpointHeaders(baseURL, streamOptions.session ?? crypto.randomUUID(), options.version);
      const http = extra ? withHeaders(bounded, extra) : bounded;
      const api: EndpointApi = endpoint.api ?? (endpoint.style === "anthropic" ? "messages" : "chat");
      const requestForApi =
        api === "responses"
          ? { ...request, messages: withoutImages(request.messages, request.model, endpoint.reads) }
          : request;
      const inner =
        api === "messages"
          ? createAnthropicProvider({
              id: "custom",
              baseURL: baseURL.replace(/\/v1$/, ""),
              customScope: `custom:${parsed.credentialId}:${api}`,
              compat: { toolChoiceAny: false },
              fetch: http,
              maxRetries: options.maxRetries,
              progressNotes: options.progressNotes,
            })
          : api === "responses"
            ? createOpenAIProvider({
                baseURL,
                customScope: `custom:${parsed.credentialId}:${api}`,
                fetch: http,
                maxRetries: options.maxRetries,
                progressNotes: options.progressNotes,
              })
            : createOpenRouterProvider({
                compatible: { id: "custom", baseURL, scope: `custom:${parsed.credentialId}:${api}` },
                fetch: http,
                maxRetries: options.maxRetries,
              });
      const { costNanoUsd: _reported, ...result } = await inner.stream(
        { ...requestForApi, model: parsed.model },
        { ...streamOptions, endpoint: { ...endpoint, reads: endpoint.reads } },
      );
      return {
        ...result,
        model: request.model,
        ...(api === "responses" && hasToolImages(request.messages, lostWithoutImages(endpoint.reads))
          ? { imagesLeftOut: true as const }
          : {}),
      };
    },
    async outputLimit(model, { apiKey, endpoint }) {
      const parsed = parseCustomModel(model);
      if (!endpoint || !parsed) return null;
      return endpointOutputLimit(await endpointModelList(endpoint, apiKey, bounded), parsed.model);
    },
    /**
     * Pictures from an endpoint that speaks OpenAI's Images API (`/images/generations`, `/images/edits`, ADR 0197):
     * through the same bounded fetch, a picture it answers with as an address read through it too. The workspace
     * prices them (`imageCostNanoUsd`): a cost the server reports is ignored.
     */
    async generateImage(request, { apiKey, endpoint }) {
      if (endpoint?.style !== "openai") throw new ProviderError("this endpoint makes no pictures", false);
      const model = parseCustomModel(request.model)?.model ?? request.model;
      const client = new OpenAI({
        apiKey,
        baseURL: endpoint.baseURL,
        fetch: bounded,
        maxRetries: options.maxRetries ?? 2,
      });
      const fetchUrl = async (url: string) => {
        let res: Response;
        try {
          if (!/^https?:\/\//i.test(url)) throw new Error("not a web address");
          res = await bounded(url, { signal: request.signal });
        } catch {
          throw new ProviderError("could not read the endpoint's picture", true);
        }
        if (!res.ok) throw new ProviderError(`the endpoint answered ${res.status} for its picture`, true, res.status);
        return new Uint8Array(await res.arrayBuffer());
      };
      const { costNanoUsd: _reported, ...result } = await openAIImages(
        client,
        { ...request, model },
        { compatible: true, fetchUrl },
      );
      return result;
    },
  };
}
