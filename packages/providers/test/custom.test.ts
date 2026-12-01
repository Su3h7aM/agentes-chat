import { afterEach, describe, expect, test } from "bun:test";
import {
  agentOutputTokens,
  boundedFetch,
  costNanoUsd,
  createCustomProvider,
  createModelProviders,
  customModelId,
  customModelOf,
  ENDPOINT_EFFORT_LEVELS,
  type EndpointApi,
  endpointModelId,
  endpointOutputLimit,
  isOpenRouterModel,
  listEndpointModels,
  type ModelRequest,
  maxCostNanoUsd,
  mergeEndpointApiRefresh,
  modelInfo,
  modelProvider,
  nearestEffort,
  normalizeEndpointDiscovery,
  outputTokensWithin,
  ProviderError,
  parseCustomModel,
  parseEndpointModels,
  setCustomModels,
} from "../src";
import { scripted, sse } from "./scripted";

const CRED = "0b9c8a52-4c1f-4f7e-9a11-7d0f2b6c3e10";
const ORG = "org-a";
const id = customModelId(CRED, "meta-llama/llama-4:70b");

afterEach(() => setCustomModels(ORG, {}));

const unpriced = {
  provider: "custom" as const,
  label: "llama",
  prices: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  serverSideFallback: false,
  unpriced: true as const,
};

describe("ids and the registry", () => {
  test("the endpoint model picked when none is named: the best last test, the admin's order among equals", () => {
    const pick = (models: { id: string; check?: "ok" | "no_tools" | "failed" }[]) => endpointModelId(CRED, models);
    expect(pick([])).toBeNull();
    expect(pick([{ id: "a" }, { id: "b" }])).toBe(customModelId(CRED, "a"));
    expect(
      pick([
        { id: "a", check: "no_tools" },
        { id: "b", check: "ok" },
        { id: "c", check: "ok" },
      ]),
    ).toBe(customModelId(CRED, "b"));
    expect(pick([{ id: "a", check: "failed" }, { id: "b" }])).toBe(customModelId(CRED, "b"));
    expect(
      pick([
        { id: "a", check: "failed" },
        { id: "b", check: "no_tools" },
      ]),
    ).toBe(customModelId(CRED, "b"));
    expect(pick([{ id: "a", check: "failed" }])).toBe(customModelId(CRED, "a"));
  });

  test("a custom id keeps its credential and the endpoint's own id, slashes and colons included", () => {
    expect(parseCustomModel(id)).toEqual({ credentialId: CRED, model: "meta-llama/llama-4:70b" });
    expect(parseCustomModel("claude-sonnet-5-5")).toBeNull();
    expect(modelProvider(id)).toBe("custom");
    expect(isOpenRouterModel(id)).toBe(false);
    expect(isOpenRouterModel("~z-ai/glm-latest")).toBe(true);
  });

  test("an organization's models are its own; an unpriced one costs 0 and never limits the output by money", () => {
    setCustomModels(ORG, { [id]: unpriced });
    expect(customModelOf(ORG, id)?.label).toBe("llama");
    expect(customModelOf("org-b", id)).toBeUndefined();
    expect(modelInfo(id)?.unpriced).toBe(true);
    const usage = { inputTokens: 1000, outputTokens: 500, cacheReadTokens: 0, cacheWriteTokens: 0 };
    expect(costNanoUsd(id, usage)).toBe(0);
    expect(maxCostNanoUsd(id, 1000, 4000)).toBe(0);
    expect(outputTokensWithin(id, 1000, 1)).toBe(Number.POSITIVE_INFINITY);
    expect(outputTokensWithin(id, 1000, 0)).toBe(0);
    setCustomModels(ORG, {});
    expect(customModelOf(ORG, id)).toBeUndefined();
    // A call that started before the model was removed still settles its cost.
    expect(costNanoUsd(id, usage)).toBe(0);
  });

  test("the server registers one custom adapter", () => {
    expect(createModelProviders().custom?.id).toBe("custom");
  });
});

describe("model lists", () => {
  test("Go's nested limits belong to its id, with only recognized efforts and the advertised replay field", () => {
    const raw = {
      id: "deepseek-v4.1-flash",
      name: "DeepSeek V4.1 Flash 1214",
      limit: { context: 1_000_000, output: 384_000 },
      capabilities: { reasoning: { supported: true, effort: ["max", "unknown", "low", "high", "high"] } },
      api: { "chat-completions": { compatibility: { reasoning_field: "reasoning_content" } } },
      prices: { input: 1 },
    };
    const body = { data: [raw] };
    expect(parseEndpointModels(body)).toEqual([
      {
        id: raw.id,
        label: raw.name,
        contextWindow: 1_000_000,
        maxOutputTokens: 384_000,
        efforts: ["low", "high", "max"],
        reasoningContent: true,
      },
    ]);
    expect(endpointOutputLimit(body, raw.id)).toBe(384_000);
  });

  test("unsafe or unknown metadata is ignored and a tiny local model has room left for input", () => {
    const models = parseEndpointModels({
      data: [
        { id: "bad", limit: { context: 20_000_000, output: -1 }, context_length: 1.5, reasoning_efforts: ["invented"] },
        {
          id: "local",
          max_model_len: 8192,
          max_output_tokens: 32_000,
          capabilities: { reasoning: { supported: false } },
        },
        { id: "messages", max_input_tokens: 128_000, max_tokens: 4096, reasoning: { supported_efforts: ["high"] } },
        { id: "fixed", capabilities: { reasoning: { supported: true, effort: [] } } },
      ],
    });
    expect(models).toEqual([
      { id: "bad" },
      { id: "local", contextWindow: 8192, maxOutputTokens: 8192, efforts: [] },
      { id: "messages", contextWindow: 128_000, maxOutputTokens: 4096, efforts: ["high"] },
      { id: "fixed", efforts: [] },
    ]);
    const local = customModelId(CRED, "local");
    setCustomModels(ORG, { [local]: { ...unpriced, ...models[1] } });
    expect(agentOutputTokens(local)).toBe(2048);
  });

  test("OpenAI's and Anthropic's shape, Ollama's own, junk and repeats dropped", () => {
    expect(
      parseEndpointModels({
        data: [{ id: "gpt-x" }, { id: "claude-y", display_name: "Claude Y" }, { id: "bad id" }, { id: "gpt-x" }, 3],
      }),
    ).toEqual([{ id: "gpt-x" }, { id: "claude-y", label: "Claude Y" }]);
    expect(parseEndpointModels({ models: [{ name: "llama3:8b" }, { model: "qwen3" }] })).toEqual([
      { id: "llama3:8b" },
      { id: "qwen3" },
    ]);
    expect(parseEndpointModels("nope")).toEqual([]);
  });

  test("a model's output limit as its list tells it: its own field, else a quarter of its window, else none", async () => {
    const body = {
      data: [
        { id: "router/m", top_provider: { max_completion_tokens: 32_768 }, context_length: 131_072 },
        { id: "groq-m", max_completion_tokens: 8192, context_window: 131_072 },
        { id: "claude-y", max_tokens: 64_000, max_input_tokens: 200_000 },
        { id: "vllm-m", max_model_len: 32_768 },
        { id: "bare" },
      ],
    };
    expect(endpointOutputLimit(body, "router/m")).toBe(32_768);
    expect(endpointOutputLimit(body, "groq-m")).toBe(8192);
    expect(endpointOutputLimit(body, "claude-y")).toBe(64_000);
    expect(endpointOutputLimit(body, "vllm-m")).toBe(8192);
    expect(endpointOutputLimit(body, "bare")).toBeNull();
    expect(endpointOutputLimit(body, "absent")).toBeNull();
    expect(endpointOutputLimit({ models: [{ name: "qwen3", max_output_tokens: 4096 }] }, "qwen3")).toBe(4096);

    const fetcher = (async () => new Response(JSON.stringify(body))) as unknown as typeof fetch;
    const provider = createCustomProvider({ fetch: fetcher });
    const endpoint = { style: "openai" as const, baseURL: "https://gw.example/v1" };
    expect(await provider.outputLimit?.(customModelId(CRED, "groq-m"), { apiKey: "k-123456789", endpoint })).toBe(8192);
  });

  test("API discovery requires one unambiguous native endpoint", () => {
    expect(
      parseEndpointModels({
        data: [
          { id: "chat", native_endpoints: ["/v1/chat/completions"] },
          { id: "messages", native_endpoints: ["/v1/messages"] },
          { id: "responses", native_endpoints: ["/v1/responses"] },
          { id: "unknown" },
          { id: "ambiguous", native_endpoints: ["/v1/messages", "/v1/responses"] },
          { id: "unrecognized", native_endpoints: ["/v1/messages", "/other"] },
          ...[
            "https://host/v1/messages",
            "//host/v1/messages",
            "/v1/messages?x=1",
            "/v1/messages#x",
            "v1/messages",
            "/v1/messages//",
            "toString",
          ].map((path, index) => ({ id: `invalid${index}`, native_endpoints: [path] })),
        ],
      }),
    ).toEqual([
      { id: "chat", api: "chat" },
      { id: "messages", api: "messages" },
      { id: "responses", api: "responses" },
      { id: "unknown" },
      { id: "ambiguous" },
      { id: "unrecognized" },
      ...Array.from({ length: 7 }, (_, index) => ({ id: `invalid${index}` })),
    ]);
  });

  test("the list's address and key by style; a refusal and an oversized list fail with words", async () => {
    const seen: { url: string; headers: Headers }[] = [];
    const answer = (body: string, status = 200) =>
      (async (url: string | URL | Request, init?: RequestInit) => {
        seen.push({ url: String(url), headers: new Headers(init?.headers) });
        return new Response(body, { status });
      }) as unknown as typeof fetch;
    const ok = answer(JSON.stringify({ data: [{ id: "m1" }] }));
    expect(await listEndpointModels({ style: "openai", baseURL: "https://gw.example/v1" }, "k-123456789", ok)).toEqual([
      { id: "m1" },
    ]);
    await listEndpointModels({ style: "anthropic", baseURL: "https://gw.example/anthropic" }, "k-123456789", ok);
    expect(seen[0]?.url).toBe("https://gw.example/v1/models");
    expect(seen[0]?.headers.get("authorization")).toBe("Bearer k-123456789");
    expect(seen[1]?.url).toBe("https://gw.example/model/info");
    expect(seen[1]?.headers.get("authorization")).toBe("Bearer k-123456789");
    expect(seen[2]?.url).toBe("https://gw.example/anthropic/v1/models");
    expect(seen[2]?.headers.get("x-api-key")).toBe("k-123456789");
    const refused = listEndpointModels({ style: "openai", baseURL: "https://gw.example/v1" }, "k", answer("", 401));
    await expect(refused).rejects.toThrow("the provider answered 401");
    const huge = answer(JSON.stringify({ data: [{ id: "x".repeat(2_100_000) }] }));
    await expect(listEndpointModels({ style: "openai", baseURL: "https://gw.example/v1" }, "k", huge)).rejects.toThrow(
      "too large",
    );
  });
});

const chat = (chunks: Record<string, unknown>[]) =>
  `${chunks.map((c) => `data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", created: 1, ...c })}\n\n`).join("")}data: [DONE]\n\n`;

describe("calls", () => {
  test("custom Responses isolates catalog capabilities and opaque blocks by credential", async () => {
    const response = {
      id: "r",
      object: "response",
      created_at: 1,
      status: "completed",
      model: "m",
      output: [{ type: "reasoning", id: "rs_1", summary: [], encrypted_content: "sealed" }],
      usage: { input_tokens: 1, output_tokens: 0, total_tokens: 1 },
    };
    const { fetcher, requests } = scripted(
      sse([
        { type: "response.created", response },
        { type: "response.completed", response },
      ]),
    );
    const scope = `custom:${CRED}:responses`;
    const result = await createCustomProvider({ fetch: fetcher, maxRetries: 0 }).stream(
      {
        model: customModelId(CRED, "gpt-6.2-sol"),
        system: "s",
        messages: [
          {
            role: "assistant",
            content: [
              {
                type: "opaque",
                provider: scope,
                data: { type: "reasoning", id: "matching", summary: [], encrypted_content: "sealed" },
              },
              { type: "opaque", provider: "openai", data: { type: "reasoning", id: "foreign", summary: [] } },
              {
                type: "opaque",
                provider: "custom:other:responses",
                data: { type: "reasoning", id: "other", summary: [] },
              },
            ],
          },
        ],
        maxTokens: 100,
        effort: "high",
      },
      {
        apiKey: "unused",
        endpoint: { style: "openai", baseURL: "https://gw.example/v1", api: "responses" },
        onDelta() {},
      },
    );
    expect(requests[0]?.body.include).toBeUndefined();
    // The effort asked goes, with none of the catalog's reasoning summaries.
    expect(requests[0]?.body.reasoning).toEqual({ effort: "high" });
    expect(JSON.stringify(requests[0]?.body.input)).toContain("matching");
    expect(JSON.stringify(requests[0]?.body.input)).not.toContain("foreign");
    expect(JSON.stringify(requests[0]?.body.input)).not.toContain("other");
    expect(result.content).toContainEqual({
      type: "opaque",
      provider: scope,
      data: { type: "reasoning", id: "rs_1", summary: [], encrypted_content: "sealed" },
    });
  });
  test("custom chat and messages replay only opaque blocks from the same credential and API", async () => {
    for (const api of ["chat", "messages"] as const) {
      const body =
        api === "chat"
          ? chat([
              {
                choices: [
                  {
                    delta: { reasoning_details: [{ type: "reasoning.text", text: "output", index: 0 }] },
                    finish_reason: "stop",
                  },
                ],
              },
            ])
          : sse([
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
              {
                type: "content_block_start",
                index: 0,
                content_block: { type: "thinking", thinking: "", signature: "output" },
              },
              { type: "content_block_stop", index: 0 },
              {
                type: "message_delta",
                delta: { stop_reason: "end_turn", stop_sequence: null },
                usage: { output_tokens: 1 },
              },
              { type: "message_stop" },
            ]);
      const { fetcher, requests } = scripted(body);
      const scope = `custom:${CRED}:${api}`;
      const opaque = (provider: string, marker: string) => ({
        type: "opaque" as const,
        provider,
        data: api === "chat" ? { details: [{ text: marker }] } : { type: "thinking", thinking: "", signature: marker },
      });
      const result = await createCustomProvider({ fetch: fetcher, maxRetries: 0 }).stream(
        {
          model: id,
          system: "s",
          maxTokens: 100,
          messages: [
            {
              role: "assistant",
              content: [
                opaque(scope, "matching"),
                opaque(`custom:other:${api}`, "other"),
                opaque(`custom:${CRED}:responses`, "wrong-api"),
                opaque(api === "chat" ? "openrouter" : "anthropic", "first-party"),
              ],
            },
          ],
        },
        { apiKey: "unused", endpoint: { style: "openai", baseURL: "https://gw.example/v1", api }, onDelta() {} },
      );
      const sent = JSON.stringify(requests[0]?.body.messages);
      expect(sent).toContain("matching");
      expect(sent).not.toContain("other");
      expect(sent).not.toContain("wrong-api");
      expect(sent).not.toContain("first-party");
      expect(result.content.some((block) => block.type === "opaque" && block.provider === scope)).toBe(true);
    }
  });
  test("custom Responses drops unencrypted reasoning in a second tool request", async () => {
    const response = {
      id: "r",
      object: "response",
      created_at: 1,
      status: "completed",
      model: "m",
      output: [
        { type: "reasoning", id: "plain", summary: [] },
        { type: "function_call", id: "fc", call_id: "call1", name: "lookup", arguments: "{}", status: "completed" },
      ],
      usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
    };
    const { fetcher, requests } = scripted(
      sse([
        { type: "response.created", response },
        { type: "response.completed", response },
      ]),
    );
    const provider = createCustomProvider({ fetch: fetcher, maxRetries: 0 });
    const opts = {
      apiKey: "unused",
      endpoint: { style: "anthropic" as const, baseURL: "https://gw.example", api: "responses" as const },
      onDelta() {},
    };
    const first = await provider.stream({ model: id, system: "s", messages: [], maxTokens: 100 }, opts);
    await provider.stream(
      {
        model: id,
        system: "s",
        messages: [
          { role: "assistant", content: first.content },
          { role: "user", content: [{ type: "tool_result", toolUseId: "call1", content: "done" }] },
        ],
        maxTokens: 100,
      },
      opts,
    );
    expect(requests[0]?.url).toBe("https://gw.example/v1/responses");
    expect(JSON.stringify(requests[1]?.body.input)).not.toContain("plain");
    expect(JSON.stringify(requests[1]?.body.input)).toContain("call1");
  });
  test("per-model API selects the adapter regardless of legacy style", async () => {
    const cases = [
      {
        api: "chat" as const,
        style: "anthropic" as const,
        baseURL: "https://gw.example",
        path: "/v1/chat/completions",
        body: chat([{ choices: [{ delta: {}, finish_reason: "stop" }] }]),
      },
      {
        api: "messages" as const,
        style: "openai" as const,
        baseURL: "https://gw.example/v1",
        path: "/v1/messages",
        body: sse([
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
          { type: "message_stop" },
        ]),
      },
      {
        api: "responses" as const,
        style: "openai" as const,
        baseURL: "https://gw.example/v1",
        path: "/v1/responses",
        body: sse([
          {
            type: "response.created",
            response: { id: "r", object: "response", created_at: 1, status: "in_progress", model: "m", output: [] },
          },
          {
            type: "response.completed",
            response: {
              id: "r",
              object: "response",
              created_at: 1,
              status: "completed",
              model: "m",
              output: [],
              usage: { input_tokens: 1, output_tokens: 0, total_tokens: 1 },
            },
          },
        ]),
      },
    ];
    for (const c of cases) {
      const { fetcher, requests } = scripted(c.body);
      await createCustomProvider({ fetch: fetcher, maxRetries: 0 }).stream(
        { model: id, system: "s", messages: [{ role: "user", content: "hi" }], maxTokens: 100 },
        { apiKey: "unused", endpoint: { style: c.style, baseURL: c.baseURL, api: c.api }, onDelta() {} },
      );
      expect(new URL(requests[0]?.url ?? "https://missing.invalid").pathname).toBe(c.path);
      expect(requests[0]?.body.model).toBe("meta-llama/llama-4:70b");
      expect(requests[0]?.body[c.api === "responses" ? "input" : "messages"]).toBeDefined();
    }
  });

  test("Responses honors known and unknown attachment reads", async () => {
    const messages = [
      { role: "user" as const, content: "read" },
      { role: "assistant" as const, content: [{ type: "tool_use" as const, id: "t1", name: "read_file", input: {} }] },
      {
        role: "user" as const,
        content: [
          {
            type: "tool_result" as const,
            toolUseId: "t1",
            content: "file",
            images: [{ mediaType: "image/png", data: "UE5H" }],
          },
        ],
      },
    ];
    const response = {
      id: "r",
      object: "response",
      created_at: 1,
      status: "completed",
      model: "m",
      output: [],
      usage: { input_tokens: 1, output_tokens: 0, total_tokens: 1 },
    };
    for (const enabled of [false, true]) {
      const { fetcher, requests } = scripted(
        sse([
          { type: "response.created", response },
          { type: "response.completed", response },
        ]),
      );
      const result = await createCustomProvider({ fetch: fetcher, maxRetries: 0 }).stream(
        { model: id, system: "s", messages, maxTokens: 100 },
        {
          apiKey: "unused",
          endpoint: {
            style: "openai",
            baseURL: "https://gw.example/v1",
            api: "responses",
            ...(enabled ? { reads: { image: true } } : {}),
          },
          onDelta() {},
        },
      );
      expect(JSON.stringify(requests[0]?.body)).toContain(enabled ? "input_image" : "reads text only");
      expect(result.imagesLeftOut).toBe(enabled ? undefined : true);
    }
  });

  test("Chat Completions: the endpoint's address and model id, no OpenRouter extras, usage asked, its cost ignored", async () => {
    const { fetcher, requests } = scripted(
      chat([
        { model: "claude-sonnet-5-5", choices: [{ index: 0, delta: { content: "ok" }, finish_reason: "stop" }] },
        { choices: [], usage: { prompt_tokens: 10, completion_tokens: 2, cost: 9 } },
      ]),
    );
    const result = await createCustomProvider({ fetch: fetcher, maxRetries: 0 }).stream(
      { model: id, system: "s", messages: [{ role: "user", content: "hi" }], maxTokens: 100, effort: "high" },
      { apiKey: "k-123456789", endpoint: { style: "openai", baseURL: "https://gw.example/v1" }, onDelta: () => {} },
    );
    const req = requests[0];
    expect(req?.url).toBe("https://gw.example/v1/chat/completions");
    expect(req?.headers.get("http-referer")).toBeNull();
    expect(req?.body).toMatchObject({ model: "meta-llama/llama-4:70b", stream_options: { include_usage: true } });
    expect(req?.body.reasoning).toBeUndefined();
    // The agent's effort goes as Chat Completions' own field (#432).
    expect(req?.body.reasoning_effort).toBe("high");
    expect(req?.body.provider).toBeUndefined();
    // The endpoint said a catalog id answered: the full id comes back, so the catalog's prices never apply.
    expect(result.model).toBe(id);
    expect(result.costNanoUsd).toBeUndefined();
    expect(result.usage.inputTokens).toBe(10);
    // Any other endpoint: no session of ours, the SDK's own User-Agent.
    expect(req?.headers.get("x-opencode-session")).toBeNull();
    expect(req?.headers.get("user-agent")).not.toStartWith("agentes.chat/");
  });

  test("Chat Completions: an effort the endpoint refuses goes again with the nearest it takes, then stays mapped", async () => {
    // Mistral's own words for a model without `medium` (deepseek-v4-1-flash-1017, seen 2026-11-19).
    const refusal = JSON.stringify({
      object: "error",
      message:
        "reasoning_effort 'medium' is not supported for this model; supported values: ['none', 'low', 'high', 'xhigh', 'max']",
      type: "invalid_request_invalid_args",
      code: "3051",
    });
    const stream = chat([
      { choices: [{ index: 0, delta: { content: "ok" }, finish_reason: "stop" }] },
      { choices: [], usage: { prompt_tokens: 10, completion_tokens: 2 } },
    ]);
    const seen: { body: Record<string, unknown>; status: number }[] = [];
    const fetcher = (async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      // The model takes no `medium`: only that request is refused, so the second attempt answers.
      const refused = body.reasoning_effort === "medium";
      seen.push({ body, status: refused ? 400 : 200 });
      return refused
        ? new Response(refusal, { status: 400, headers: { "content-type": "application/json" } })
        : new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
    }) as unknown as typeof fetch;
    const provider = createCustomProvider({ fetch: fetcher, maxRetries: 0 });
    const call = () =>
      provider.stream(
        {
          model: customModelId(CRED, "deepseek-v4.1-flash"),
          system: "s",
          messages: [{ role: "user", content: "hi" }],
          maxTokens: 100,
          effort: "medium",
        },
        { apiKey: "k-123456789", endpoint: { style: "openai", baseURL: "https://gw.example/v1" }, onDelta: () => {} },
      );
    const result = await call();
    expect(result.text).toBe("ok");
    // `medium` sits between `low` and `high`: the tie goes to the stronger one, never to less thinking.
    expect(seen.map((r) => [r.body.reasoning_effort, r.status])).toEqual([
      ["medium", 400],
      ["high", 200],
    ]);
    // The endpoint's list is remembered: the next turn asks for `high` once, with no wasted call.
    seen.length = 0;
    await call();
    expect(seen.map((r) => [r.body.reasoning_effort, r.status])).toEqual([["high", 200]]);
  });

  test("Chat Completions: a 400 that isn't about the effort is the turn's own failure", async () => {
    const fetcher = (async () =>
      new Response(JSON.stringify({ object: "error", message: "Model not found" }), {
        status: 400,
        headers: { "content-type": "application/json" },
      })) as unknown as typeof fetch;
    const refused = createCustomProvider({ fetch: fetcher, maxRetries: 0 }).stream(
      { model: id, system: "s", messages: [{ role: "user", content: "hi" }], maxTokens: 100, effort: "medium" },
      { apiKey: "k-123456789", endpoint: { style: "openai", baseURL: "https://gw.example/v1" }, onDelta: () => {} },
    );
    await expect(refused).rejects.toThrow("Model not found");
  });

  test("Chat Completions: no effort, or none, sends no reasoning_effort", async () => {
    for (const effort of [undefined, "none"] as const) {
      const { fetcher, requests } = scripted(
        chat([
          { choices: [{ index: 0, delta: { content: "ok" }, finish_reason: "stop" }] },
          { choices: [], usage: { prompt_tokens: 1, completion_tokens: 1 } },
        ]),
      );
      await createCustomProvider({ fetch: fetcher, maxRetries: 0 }).stream(
        {
          model: id,
          system: "s",
          messages: [{ role: "user", content: "hi" }],
          maxTokens: 100,
          ...(effort ? { effort } : {}),
        },
        { apiKey: "k-123456789", endpoint: { style: "openai", baseURL: "https://gw.example/v1" }, onDelta: () => {} },
      );
      expect(requests[0]?.body.reasoning_effort).toBeUndefined();
    }
  });

  test("OpenCode (its Go plan): our User-Agent and the conversation's session on every call, both APIs", async () => {
    const done = chat([
      { choices: [{ index: 0, delta: { content: "ok" }, finish_reason: "stop" }] },
      { choices: [], usage: { prompt_tokens: 1, completion_tokens: 1 } },
    ]);
    const go = scripted(done);
    const provider = createCustomProvider({ fetch: go.fetcher, maxRetries: 0, version: "2026.11.07.9" });
    const call = (session?: string) =>
      provider.stream(
        {
          model: customModelId(CRED, "deepseek-v4.1-flash"),
          system: "s",
          messages: [{ role: "user", content: "hi" }],
          maxTokens: 100,
        },
        {
          apiKey: "oc_sk_test-key",
          endpoint: { style: "openai", baseURL: "https://opencode.ai/zen/go/v1" },
          ...(session ? { session } : {}),
          onDelta: () => {},
        },
      );
    await call("5f0c2c1e-0000-5000-8000-000000000001");
    await call();
    const [first, second] = go.requests;
    expect(first?.url).toBe("https://opencode.ai/zen/go/v1/chat/completions");
    expect(first?.headers.get("x-opencode-session")).toBe("5f0c2c1e-0000-5000-8000-000000000001");
    expect(first?.headers.get("user-agent")).toBe("agentes.chat/2026.11.07.9");
    // A call of no conversation (the connect dialog's test of each model) is a session of its own.
    expect(second?.headers.get("x-opencode-session")).toMatch(/^[0-9a-f-]{36}$/);
    expect(second?.headers.get("user-agent")).toBe("agentes.chat/2026.11.07.9");
    const messages = scripted(
      sse([
        {
          type: "message_start",
          message: {
            id: "m",
            type: "message",
            role: "assistant",
            model: "x",
            content: [],
            stop_reason: null,
            usage: { input_tokens: 1, output_tokens: 1 },
          },
        },
        { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 1 } },
        { type: "message_stop" },
      ]),
    );
    await createCustomProvider({ fetch: messages.fetcher, maxRetries: 0 }).stream(
      {
        model: customModelId(CRED, "minimax-m3"),
        system: "s",
        messages: [{ role: "user", content: "hi" }],
        maxTokens: 100,
      },
      {
        apiKey: "oc_sk_test-key",
        endpoint: { style: "anthropic", baseURL: "https://opencode.ai/inference/go/anthropic" },
        session: "conversation-1",
        onDelta() {},
      },
    );
    expect(messages.requests[0]?.headers.get("x-opencode-session")).toBe("conversation-1");
    expect(messages.requests[0]?.headers.get("user-agent")).toBe("agentes.chat/dev");
  });

  test("Anthropic Messages in its compatible mode; a refusal keeps the server's words", async () => {
    const { fetcher, requests } = scripted(
      sse([
        {
          type: "message_start",
          message: {
            id: "m",
            type: "message",
            role: "assistant",
            model: "x",
            content: [],
            stop_reason: null,
            usage: { input_tokens: 5, output_tokens: 1 },
          },
        },
        { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 1 } },
        { type: "message_stop" },
      ]),
    );
    await createCustomProvider({ fetch: fetcher, maxRetries: 0 }).stream(
      { model: id, system: "s", messages: [{ role: "user", content: "hi" }], maxTokens: 100 },
      {
        apiKey: "k-123456789",
        endpoint: { style: "anthropic", baseURL: "https://gw.example/anthropic" },
        onDelta() {},
      },
    );
    expect(requests[0]?.url).toStartWith("https://gw.example/anthropic/v1/messages");
    expect(requests[0]?.body.model).toBe("meta-llama/llama-4:70b");
    expect(requests[0]?.body.cache_control).toBeUndefined();

    const refused = scripted(JSON.stringify({ error: { message: "model llama-9 not found" } }), 404);
    const error = await createCustomProvider({ fetch: refused.fetcher, maxRetries: 0 })
      .stream(
        { model: id, system: "s", messages: [{ role: "user", content: "hi" }], maxTokens: 100 },
        { apiKey: "k-123456789", endpoint: { style: "openai", baseURL: "https://gw.example/v1" }, onDelta() {} },
      )
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ProviderError);
    expect((error as ProviderError).message).toContain("model llama-9 not found");
  });

  test("Anthropic-compatible models send attachments only with explicit capabilities", async () => {
    const reply = sse([
      {
        type: "message_start",
        message: {
          id: "m",
          type: "message",
          role: "assistant",
          model: "x",
          content: [],
          stop_reason: null,
          usage: { input_tokens: 5, output_tokens: 1 },
        },
      },
      { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 1 } },
      { type: "message_stop" },
    ]);
    const messages = [
      { role: "user" as const, content: "what is in the file?" },
      { role: "assistant" as const, content: [{ type: "tool_use" as const, id: "t1", name: "read_file", input: {} }] },
      {
        role: "user" as const,
        content: [
          {
            type: "tool_result" as const,
            toolUseId: "t1",
            content: "shot.png",
            images: [
              { mediaType: "image/png", data: "UE5H" },
              { mediaType: "application/pdf", data: "UERG" },
            ],
          },
        ],
      },
    ];
    const send = async (model: string, reads?: { image?: boolean; pdf?: boolean }) => {
      const { fetcher, requests } = scripted(reply);
      const result = await createCustomProvider({ fetch: fetcher, maxRetries: 0 }).stream(
        { model: customModelId(CRED, model), system: "s", messages, maxTokens: 100 },
        {
          apiKey: "k-123456789",
          endpoint: { style: "anthropic", baseURL: "https://bedrock-runtime.us-east-1.amazonaws.com/anthropic", reads },
          onDelta() {},
        },
      );
      return { body: JSON.stringify(requests[0]?.body.messages), leftOut: result.imagesLeftOut };
    };
    const claude = await send("global.anthropic.claude-sonnet-5-5");
    expect(claude.body).not.toContain('"type":"image"');
    expect(claude.body).not.toContain('"type":"document"');
    expect(claude.leftOut).toBe(true);
    const deepseek = await send("deepseek-flash");
    expect(deepseek.body).not.toContain('"type":"image"');
    expect(deepseek.body).not.toContain('"type":"document"');
    expect(deepseek.leftOut).toBe(true);
    const enabled = await send("global.anthropic.claude-sonnet-5-5", { image: true, pdf: true });
    expect(enabled.body).toContain('"type":"image"');
    expect(enabled.body).toContain('"type":"document"');
    expect(enabled.leftOut).toBeUndefined();
    const other = await send("moonshotai.kimi-k2.5");
    expect(other.leftOut).toBe(true);
    expect(other.body).not.toContain('"type":"image"');
    expect(other.body).toContain("The picture and the PDF are not shown");
    const imageOnly = await send("moonshotai.kimi-k2.5", { image: true });
    expect(imageOnly.body).toContain('"type":"image"');
    expect(imageOnly.body).not.toContain('"type":"document"');
    expect(imageOnly.body).toContain("The PDF is not shown");
    expect(imageOnly.leftOut).toBe(true);
    const disabled = await send("global.anthropic.claude-sonnet-5-5", { image: false, pdf: false });
    expect(disabled.body).not.toContain('"type":"image"');
    expect(disabled.leftOut).toBe(true);
  });

  test("unknown Chat Completions attachments are text-only until manually enabled", async () => {
    const messages = [
      { role: "user" as const, content: "read the files" },
      { role: "assistant" as const, content: [{ type: "tool_use" as const, id: "t1", name: "read_file", input: {} }] },
      {
        role: "user" as const,
        content: [
          {
            type: "tool_result" as const,
            toolUseId: "t1",
            content: "files",
            images: [
              { mediaType: "image/png", data: "UE5H" },
              { mediaType: "application/pdf", data: "UERG" },
            ],
          },
        ],
      },
    ];
    const send = async (reads?: { image?: boolean; pdf?: boolean }) => {
      const { fetcher, requests } = scripted(chat([{ choices: [{ delta: {}, finish_reason: "stop" }] }]));
      const result = await createCustomProvider({ fetch: fetcher, maxRetries: 0 }).stream(
        { model: id, system: "s", maxTokens: 100, messages },
        { apiKey: "unused", endpoint: { style: "openai", baseURL: "https://gw.example/v1", reads }, onDelta() {} },
      );
      return { body: JSON.stringify(requests[0]?.body.messages), leftOut: result.imagesLeftOut };
    };
    const unknown = await send();
    expect(unknown.body).not.toContain('"type":"image_url"');
    expect(unknown.body).not.toContain('"type":"file"');
    expect(unknown.leftOut).toBe(true);
    const enabled = await send({ image: true, pdf: true });
    expect(enabled.body).toContain('"type":"image_url"');
    expect(enabled.body).toContain('"type":"file"');
    expect(enabled.leftOut).toBeUndefined();
  });

  test("compatible Chat Completions sends enabled attachments after all tool replies", async () => {
    const { fetcher, requests } = scripted(chat([{ choices: [{ delta: {}, finish_reason: "stop" }] }]));
    const attachments = [
      { mediaType: "image/png", data: "UE5H" },
      { mediaType: "application/pdf", data: "UERG", name: "report.pdf" },
    ];
    const toolIds = ["t1", "t2"];
    const result = await createCustomProvider({ fetch: fetcher, maxRetries: 0 }).stream(
      {
        model: id,
        system: "s",
        maxTokens: 100,
        messages: [
          { role: "user", content: "read the files" },
          { role: "assistant", content: toolIds.map((id) => ({ type: "tool_use", id, name: "read_file", input: {} })) },
          {
            role: "user",
            content: attachments.map((attachment, index) => ({
              type: "tool_result",
              toolUseId: `t${index + 1}`,
              content: `file ${index + 1}`,
              images: [attachment],
            })),
          },
        ],
      },
      {
        apiKey: "unused",
        endpoint: { style: "openai", baseURL: "https://gw.example/v1", reads: { image: true, pdf: true } },
        onDelta() {},
      },
    );
    expect((requests[0]?.body.messages as unknown[] | undefined)?.slice(-3)).toEqual([
      { role: "tool", tool_call_id: "t1", content: "file 1" },
      { role: "tool", tool_call_id: "t2", content: "file 2" },
      {
        role: "user",
        content: [
          { type: "image_url", image_url: { url: "data:image/png;base64,UE5H" } },
          { type: "file", file: { filename: "report.pdf", file_data: "data:application/pdf;base64,UERG" } },
        ],
      },
    ]);
    expect(result.imagesLeftOut).toBeUndefined();
  });

  test("tool calls without an index, or with object arguments, stay apart and readable", async () => {
    const { fetcher } = scripted(
      chat([
        {
          choices: [
            {
              index: 0,
              delta: {
                tool_calls: [
                  { id: "a", function: { name: "one", arguments: { x: 1 } } },
                  { id: "b", function: { name: "two", arguments: '{"y":' } },
                ],
              },
            },
          ],
        },
        {
          choices: [
            { index: 0, delta: { tool_calls: [{ function: { arguments: "2}" } }] }, finish_reason: "tool_calls" },
          ],
        },
      ]),
    );
    const result = await createCustomProvider({ fetch: fetcher, maxRetries: 0 }).stream(
      { model: id, system: "s", messages: [{ role: "user", content: "hi" }], maxTokens: 100 },
      { apiKey: "k-123456789", endpoint: { style: "openai", baseURL: "https://gw.example/v1" }, onDelta: () => {} },
    );
    expect(result.content.filter((b) => b.type === "tool_use")).toEqual([
      { type: "tool_use", id: "a", name: "one", input: { x: 1 } },
      { type: "tool_use", id: "b", name: "two", input: { y: 2 } },
    ]);
  });

  test("an endpoint's reply is cut past its size and its time", async () => {
    const endless = (async (_url: string | URL | Request, init?: RequestInit) =>
      new Response(
        new ReadableStream<Uint8Array>({
          pull(controller) {
            if (init?.signal?.aborted) controller.error(init.signal.reason);
            else controller.enqueue(new Uint8Array(1000));
          },
        }),
      )) as unknown as typeof fetch;
    const big = await boundedFetch(endless, { maxBytes: 5000, timeoutMs: 60_000 })("https://gw.example/v1");
    await expect(big.text()).rejects.toThrow("too large");
    const silent = (async (_url: string | URL | Request, init?: RequestInit) =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            init?.signal?.addEventListener("abort", () => controller.error(init.signal?.reason));
          },
        }),
      )) as unknown as typeof fetch;
    const slow = await boundedFetch(silent, { maxBytes: 5000, timeoutMs: 20 })("https://gw.example/v1");
    await expect(slow.text()).rejects.toThrow();
  });

  test("a call without an endpoint fails", async () => {
    const call = createCustomProvider().stream(
      { model: id, system: "s", messages: [{ role: "user", content: "hi" }], maxTokens: 1 },
      { apiKey: "k", onDelta() {} },
    );
    await expect(call).rejects.toThrow("no endpoint");
  });
});

test("model discovery reads explicit capabilities and leaves absent metadata unknown", () => {
  expect(
    parseEndpointModels({
      data: [
        {
          id: "gateway/model",
          context_length: 128000,
          top_provider: { max_completion_tokens: 4096 },
          architecture: { input_modalities: ["text", "image"] },
          pricing: { prompt: "0", completion: "0.0000025", input_cache_read: "0.00000025", input_cache_write: "NaN" },
        },
        { id: "ids-only", context_window: -1, input_modalities: [], pricing: { prompt: "", completion: -1 } },
      ],
    }),
  ).toEqual([
    {
      id: "gateway/model",
      caps: {
        limits: { contextWindow: 128000, maxOutputTokens: 4096 },
        prices: { input: 0, output: 2.5, cacheRead: 0.25 },
        image: true,
        pdf: false,
      },
    },
    { id: "ids-only" },
  ]);
});

test("OpenRouter file input is PDF support via option or dynamic OpenRouter shape", () => {
  const [explicit] = parseEndpointModels(
    { data: [{ id: "m", architecture: { input_modalities: ["text", "file"] } }] },
    { fileIsPdf: true },
  );
  expect(explicit?.caps?.pdf).toBe(true);
  const [dynamic] = parseEndpointModels({
    data: [
      {
        id: "openrouter-routed",
        architecture: { modality: "text+image+file->text", input_modalities: ["text", "image", "file"] },
      },
    ],
  });
  expect(dynamic?.caps).toMatchObject({ image: true, pdf: true });
});

test("parseEndpointModels extracts capabilities dynamically across Anthropic, OpenCode, Magpie, CLIProxyAPI, LiteLLM and Google", () => {
  const parsed = parseEndpointModels({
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
        name: "GLM 5.3",
        canonical_id: "zhipuai/glm-5.3",
        owned_by: "opencode",
        recommended_api: "chat-completions",
        limit: { context: 1_000_000, output: 131_072 },
        modalities: { input: ["text", "image/jpeg", "application/pdf"] },
        cost: {
          text: {
            input: { price: 1.4, cache: { read: 0.26, write: 1.75 } },
            output: { price: 4.4 },
          },
        },
        capabilities: { reasoning: { supported: true, effort: ["low", "high", "max"] } },
      },
      {
        id: "magpie-model",
        reasoning: true,
        supported_reasoning_levels: [{ effort: "low" }, { effort: "high" }],
      },
      {
        id: "cliproxy-model",
        max_completion_tokens: 32_768,
        thinking: { levels: ["low", "medium", "xhigh"] },
      },
      {
        id: "litellm-inline",
        litellm_params: { model: "openai/gpt-5" },
        model_info: {
          max_input_tokens: 400_000,
          max_output_tokens: 128_000,
          input_cost_per_token: 0.00000125,
          output_cost_per_token: 0.00001,
          cache_read_input_token_cost: 0.000000125,
          cache_creation_input_token_cost: 0.0000015,
          supports_vision: true,
          supports_pdf_input: false,
          supported_endpoints: ["/v1/responses"],
          supported_effort_levels: ["minimal", "low", "high"],
        },
      },
      {
        id: "gemini-2.5-pro",
        displayName: "Gemini 2.5 Pro",
        baseModelId: "google/gemini-2.5-pro",
        inputTokenLimit: 1_048_576,
        outputTokenLimit: 65_536,
        reasoning_options: [{ type: "effort", values: ["low", "high"] }],
      },
    ],
  });
  expect(parsed[0]).toEqual({
    id: "claude-opus-5-5",
    label: "Claude Opus 5.5",
    caps: {
      limits: { contextWindow: 200_000, maxOutputTokens: 64_000 },
      image: true,
      pdf: true,
      efforts: ["low", "medium", "high", "max"],
    },
  });
  expect(parsed[1]).toEqual({
    id: "glm-5.3",
    label: "GLM 5.3",
    api: "chat",
    caps: {
      limits: { contextWindow: 1_000_000, maxOutputTokens: 131_072 },
      prices: { input: 1.4, output: 4.4, cacheRead: 0.26, cacheWrite: 1.75 },
      image: true,
      pdf: true,
      efforts: ["low", "high", "max"],
    },
    hint: { canonicalId: "zhipuai/glm-5.3", ownedBy: "opencode" },
  });
  expect(parsed[2]?.caps?.efforts).toEqual(["low", "high"]);
  expect(parsed[3]).toEqual({
    id: "cliproxy-model",
    caps: { limits: { maxOutputTokens: 32_768 }, efforts: ["low", "medium", "xhigh"] },
  });
  expect(parsed[4]).toEqual({
    id: "litellm-inline",
    api: "responses",
    caps: {
      limits: { contextWindow: 400_000, maxOutputTokens: 128_000 },
      prices: { input: 1.25, output: 10, cacheRead: 0.125, cacheWrite: 1.5 },
      image: true,
      pdf: false,
      efforts: ["minimal", "low", "high"],
    },
    hint: { canonicalId: "openai/gpt-5" },
  });
  expect(parsed[5]).toEqual({
    id: "gemini-2.5-pro",
    label: "Gemini 2.5 Pro",
    caps: { limits: { contextWindow: 1_048_576, maxOutputTokens: 65_536 }, efforts: ["low", "high"] },
    hint: { canonicalId: "google/gemini-2.5-pro" },
  });
});

test("listEndpointModels enriches thin OpenAI listings via /model/info fallback without failing on 404", async () => {
  const fetcher = (async (url: string | URL | Request) => {
    const u = String(url);
    if (u.endsWith("/models")) return Response.json({ data: [{ id: "sonnet" }] });
    if (u.endsWith("/model/info")) {
      return Response.json({
        data: [
          {
            model_name: "sonnet",
            litellm_params: { model: "anthropic/claude-sonnet-5-5" },
            model_info: {
              max_input_tokens: 200_000,
              max_output_tokens: 64_000,
              input_cost_per_token: 0.000003,
              output_cost_per_token: 0.000015,
              supports_vision: true,
              supports_pdf_input: true,
            },
          },
        ],
      });
    }
    return new Response("not found", { status: 404 });
  }) as unknown as typeof fetch;

  const [enriched] = await listEndpointModels({ style: "openai", baseURL: "https://litellm.example/v1" }, "k", fetcher);
  expect(enriched).toEqual({
    id: "sonnet",
    caps: {
      limits: { contextWindow: 200_000, maxOutputTokens: 64_000 },
      prices: { input: 3, output: 15, cacheRead: undefined, cacheWrite: undefined },
      image: true,
      pdf: true,
    },
    hint: { canonicalId: "anthropic/claude-sonnet-5-5" },
  });
});

test("discovery merges per field by source and timestamp, preserving zero and false", async () => {
  const { mergeEndpointDiscovery } = await import("../src/endpoint-discovery");
  const old = "2026-01-01T00:00:00.000Z";
  const recent = "2026-02-01T00:00:00.000Z";
  expect(
    mergeEndpointDiscovery(
      {
        contextWindow: { value: 4096, source: "endpoint", discoveredAt: old },
        image: { value: true, source: "probe", discoveredAt: old },
        prices: { input: { value: 2, source: "catalog", discoveredAt: old } },
      },
      {
        contextWindow: { value: 8192, source: "catalog", discoveredAt: recent },
        image: { value: false, source: "probe", discoveredAt: recent },
        prices: { input: { value: 0, source: "catalog", discoveredAt: recent } },
      },
    ),
  ).toEqual({
    contextWindow: { value: 4096, source: "endpoint", discoveredAt: old },
    image: { value: false, source: "probe", discoveredAt: recent },
    prices: { input: { value: 0, source: "catalog", discoveredAt: recent } },
  });
});

test("legacy grouped discovery preserves sources and original dates", async () => {
  const { normalizeEndpointDiscovery } = await import("../src/endpoint-discovery");
  const discoveredAt = "2026-01-01T00:00:00.000Z";
  expect(
    normalizeEndpointDiscovery({
      discoveredAt,
      limits: { source: "endpoint", value: { contextWindow: 100 } },
      prices: { source: "endpoint", value: { input: 0 } },
      image: { source: "probe", value: false },
    }),
  ).toEqual({
    contextWindow: { source: "endpoint", value: 100, discoveredAt },
    prices: { input: { source: "endpoint", value: 0, discoveredAt } },
    image: { source: "probe", value: false, discoveredAt },
  });
});

test("incomplete modality lists report only positive attachment capabilities", () => {
  const models = parseEndpointModels({
    data: [
      { id: "image-only", input_modalities: ["image"] },
      { id: "file-only", architecture: { input_modalities: ["file"] } },
      { id: "complete", input_modalities: ["text"] },
    ],
  });
  expect(models[0]?.caps).toEqual({ image: true });
  expect(models[1]?.caps).toBeUndefined();
  expect(models[2]?.caps).toEqual({ image: false, pdf: false });
});

test("mixed discovery and future fields survive normalization and merge", async () => {
  const { mergeEndpointDiscovery } = await import("../src/endpoint-discovery");
  const date = "2026-01-01T00:00:00.000Z";
  const input = {
    discoveredAt: date,
    limits: { source: "endpoint" as const, value: { contextWindow: 100 } },
    contextWindow: { value: 200, source: "probe" as const, discoveredAt: date },
    future: { retained: true },
    prices: { input: { value: 0, source: "endpoint" as const, discoveredAt: date }, futurePrice: { value: 5 } },
  };
  expect(mergeEndpointDiscovery(input, { image: { value: false, source: "probe", discoveredAt: date } })).toMatchObject(
    {
      contextWindow: input.contextWindow,
      future: input.future,
      prices: input.prices,
      image: { value: false, source: "probe", discoveredAt: date },
    },
  );
});

test("legacy grouped prices preserve unrecognized price fields", async () => {
  const { normalizeEndpointDiscovery } = await import("../src/endpoint-discovery");
  const discoveredAt = "2026-01-01T00:00:00.000Z";
  const value = { discoveredAt, prices: { source: "endpoint" as const, value: { input: 1, futurePrice: 9 } } };
  expect(normalizeEndpointDiscovery(value)).toMatchObject({
    prices: {
      input: { value: 1, source: "endpoint", discoveredAt },
      futurePrice: { value: 9, source: "endpoint", discoveredAt },
    },
  });
});

test("file modality is PDF only for OpenRouter-shaped rows, regardless of host", async () => {
  const body = {
    data: [
      { id: "m", input_modalities: ["file"] },
      { id: "p", input_modalities: ["pdf"] },
      { id: "mixed", input_modalities: ["text", "file"] },
      {
        id: "router",
        architecture: { modality: "text+file->text", input_modalities: ["text", "file"] },
      },
      {
        id: "router-file-only",
        architecture: { modality: "file->text", input_modalities: ["file"] },
      },
    ],
  };
  const http = (async () => Response.json(body)) as unknown as typeof fetch;
  const listed = await listEndpointModels({ style: "openai", baseURL: "https://gateway.example/v1" }, "key", http);
  expect(listed[0]?.caps).toBeUndefined();
  expect(listed[1]?.caps?.pdf).toBe(true);
  expect(listed[2]?.caps).toEqual({ image: false, pdf: false });
  expect(listed[3]?.caps).toEqual({ image: false, pdf: true });
  expect(listed[4]?.caps).toEqual({ pdf: true });
});

test("effort advertisement: parsed, null is all efforts, absent is unknown, junk tokens dropped", async () => {
  const listed = parseEndpointModels({
    data: [
      { id: "a", reasoning: { supported_efforts: ["high", "low", "bogus", 3] } },
      { id: "b", reasoning: { supported_efforts: null } },
      { id: "c" },
      { id: "d", reasoning: { supported_efforts: { none: true } } },
      { id: "e", reasoning: { supported_efforts: ["MEDIUM"] } },
      { id: "f", supported_parameters: ["reasoning_effort"] },
    ],
  });
  expect(listed[0]?.caps?.efforts).toEqual(["high", "low"]);
  expect(listed[1]?.caps?.efforts).toEqual(["none", "minimal", "low", "medium", "high", "xhigh", "max"]);
  expect(listed[2]?.caps?.efforts).toBeUndefined();
  expect(listed[3]?.caps?.efforts).toBeUndefined();
  // Case is normalized before matching the known set.
  expect(listed[4]?.caps?.efforts).toEqual(["medium"]);
  // A supported_parameters mention alone means unknown, never an inference.
  expect(listed[5]?.caps?.efforts).toBeUndefined();
});

test("effort discovery merges by source: endpoint beats probe beats catalog", async () => {
  const { mergeEndpointDiscovery, mergeEndpointApiRefresh, normalizeEndpointDiscovery } = await import(
    "../src/endpoint-discovery"
  );
  const at = "2026-01-01T00:00:00.000Z";
  expect(
    mergeEndpointDiscovery(
      { efforts: { value: ["low"], source: "catalog", discoveredAt: at } },
      { efforts: { value: ["high", "low"], source: "endpoint", discoveredAt: at } },
    )?.efforts,
  ).toEqual({ value: ["high", "low"], source: "endpoint", discoveredAt: at });
  expect(
    mergeEndpointDiscovery(
      { efforts: { value: ["high"], source: "endpoint", discoveredAt: at } },
      { efforts: { value: ["low"], source: "probe", discoveredAt: at } },
    )?.efforts,
  ).toEqual({ value: ["high"], source: "endpoint", discoveredAt: at });
  // Legacy normalization carries efforts through like image/pdf.
  expect(
    normalizeEndpointDiscovery({
      discoveredAt: at,
      limits: { source: "endpoint", value: { contextWindow: 100 } },
      efforts: { source: "probe", value: ["low"] },
    } as never)?.efforts,
  ).toEqual({ value: ["low"], source: "probe", discoveredAt: at });
  // The API refresh merge keeps efforts joined by the same field rule.
  expect(
    mergeEndpointApiRefresh(
      { efforts: { value: ["low"], source: "probe", discoveredAt: at } },
      {
        efforts: { value: ["high"], source: "endpoint", discoveredAt: at },
        api: { value: "chat", source: "endpoint", discoveredAt: at },
      },
    ),
  ).toMatchObject({ efforts: { value: ["high"], source: "endpoint" }, api: { value: "chat" } });
});

test("effort advertisement: each once in lowercase; a list with nothing known says nothing", () => {
  const listed = parseEndpointModels({
    data: [
      { id: "repeats", reasoning: { supported_efforts: ["High", "low", "HIGH", "low"] } },
      { id: "empty", reasoning: { supported_efforts: [] } },
      { id: "junk", reasoning: { supported_efforts: ["ultra", 3, null, { level: "low" }] } },
    ],
  });
  expect(listed[0]?.caps?.efforts).toEqual(["high", "low"]);
  expect(listed[1]).toEqual({ id: "empty" });
  expect(listed[2]).toEqual({ id: "junk" });
});

test("stored efforts are cleaned, so junk never replaces a good list", () => {
  const at = "2026-01-01T00:00:00.000Z";
  const later = "2026-02-01T00:00:00.000Z";
  const efforts = (value: unknown, discoveredAt = at) =>
    ({ efforts: { value, source: "endpoint" as const, discoveredAt } }) as never;
  expect(normalizeEndpointDiscovery(efforts(["LOW", 3, "low", "ultra", "max"]))?.efforts?.value).toEqual([
    "low",
    "max",
  ]);
  expect(normalizeEndpointDiscovery(efforts([]))).toEqual({});
  expect(normalizeEndpointDiscovery(efforts(["ultra"]))).toEqual({});
  // The same listing sent back with junk keeps the stored list.
  expect(mergeEndpointApiRefresh(efforts(["low"]), efforts(["ultra"], later), at, at)?.efforts?.value).toEqual(["low"]);
});

test("a newer listing replaces or removes efforts; an older one never brings them back", () => {
  const old = "2026-01-01T00:00:00.000Z";
  const fresh = "2026-02-01T00:00:00.000Z";
  const listing = (value: string[], discoveredAt: string) => ({
    efforts: { value, source: "endpoint" as const, discoveredAt },
  });
  const stored = listing(["low", "high"], old);
  expect(mergeEndpointApiRefresh(stored, listing(["max"], fresh), old, fresh)?.efforts?.value).toEqual(["max"]);
  expect(mergeEndpointApiRefresh(stored, undefined, old, fresh)?.efforts).toBeUndefined();
  // A client that leaves discovery out, or sends the stored listing's time, drops nothing.
  expect(mergeEndpointApiRefresh(stored, undefined, old, undefined)?.efforts).toEqual(stored.efforts);
  expect(mergeEndpointApiRefresh(stored, {}, old, old)?.efforts).toEqual(stored.efforts);
  // A stale copy: neither over the newer list, nor back after the newer listing named none.
  expect(mergeEndpointApiRefresh(listing(["max"], fresh), stored, fresh, old)?.efforts?.value).toEqual(["max"]);
  expect(mergeEndpointApiRefresh({}, stored, fresh, old)?.efforts).toBeUndefined();
});

describe("nearestEffort", () => {
  test("the whole scale, `minimal` included; the stronger one on a tie", () => {
    expect(nearestEffort("medium", ["none", "low", "high", "xhigh", "max"])).toBe("high");
    expect(nearestEffort("low", ["low", "high"])).toBe("low");
    expect(nearestEffort("minimal", ["minimal", "high"])).toBe("minimal");
    expect(nearestEffort("low", ["minimal", "high"])).toBe("minimal");
    expect(nearestEffort("minimal", ["none", "low"])).toBe("low");
    expect(nearestEffort("max", ["minimal", "medium"])).toBe("medium");
    expect(nearestEffort("high", ["ultra"])).toBeUndefined();
  });

  test("asking for no reasoning never turns it on, and asking for some keeps it on", () => {
    expect(nearestEffort("none", ["low", "high"])).toBeUndefined();
    expect(nearestEffort("none", ["minimal"])).toBeUndefined();
    expect(nearestEffort("none", ["none", "high"])).toBe("none");
    expect(nearestEffort("low", ["none", "max"])).toBe("max");
    expect(nearestEffort("high", ["none"])).toBe("none");
  });
});

describe("efforts as each API is sent them", () => {
  const replies: Record<EndpointApi, string> = {
    chat: chat([{ choices: [{ delta: {}, finish_reason: "stop" }] }]),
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
  const apis = Object.keys(replies) as EndpointApi[];
  /** The body one call sends. `model` shares its id with the catalog's where a test says so. */
  const sent = async (
    api: EndpointApi,
    effort: ModelRequest["effort"],
    efforts?: readonly string[],
    model = "claude-sonnet-5-5",
  ) => {
    const { fetcher, requests } = scripted(replies[api]);
    await createCustomProvider({ fetch: fetcher, maxRetries: 0 }).stream(
      {
        model: customModelId(CRED, model),
        system: "s",
        messages: [{ role: "user", content: "hi" }],
        maxTokens: 100,
        ...(effort ? { effort } : {}),
      },
      {
        apiKey: "unused",
        endpoint: { style: "openai", baseURL: "https://gw.example/v1", api, ...(efforts ? { efforts } : {}) },
        onDelta() {},
      },
    );
    return requests[0]?.body ?? {};
  };
  const effortIn = (api: EndpointApi, body: Record<string, unknown>) =>
    api === "chat"
      ? body.reasoning_effort
      : api === "messages"
        ? (body.output_config as { effort?: string } | undefined)?.effort
        : (body.reasoning as { effort?: string } | undefined)?.effort;

  test("every level a model lists goes as asked, `medium` and a catalog-like id included", async () => {
    for (const api of apis)
      for (const level of ENDPOINT_EFFORT_LEVELS)
        for (const model of ["claude-sonnet-5-5", "gpt-6.2-sol", "own"])
          expect([api, model, effortIn(api, await sent(api, level, ENDPOINT_EFFORT_LEVELS, model))]).toEqual([
            api,
            model,
            level,
          ]);
    for (const api of apis) expect(effortIn(api, await sent(api, "minimal", ["minimal", "high"]))).toBe("minimal");
  });

  test("unknown efforts: low to high as asked, `xhigh` and `max` as `high`; no effort asked sends none", async () => {
    for (const api of apis) {
      for (const level of ["low", "medium", "high"] as const) expect(effortIn(api, await sent(api, level))).toBe(level);
      for (const level of ["xhigh", "max"] as const) expect(effortIn(api, await sent(api, level))).toBe("high");
      expect(effortIn(api, await sent(api, undefined, ENDPOINT_EFFORT_LEVELS))).toBeUndefined();
    }
  });

  test("`none` never turns reasoning on, and turns it off only on a model that lists it", async () => {
    for (const api of apis)
      for (const efforts of [undefined, ["low", "high"]]) {
        const body = await sent(api, "none", efforts);
        expect(effortIn(api, body)).toBeUndefined();
        expect(body.reasoning).toBeUndefined();
        expect(body.thinking).toBeUndefined();
      }
    expect(effortIn("chat", await sent("chat", "none", ["none", "high"]))).toBe("none");
    expect(effortIn("responses", await sent("responses", "none", ["none", "high"]))).toBe("none");
    const messages = await sent("messages", "none", ["none", "high"]);
    expect(messages.thinking).toEqual({ type: "disabled" });
    expect(messages.output_config).toBeUndefined();
  });

  test("Responses: a model of unknown efforts that refuses `reasoning` answers without it, then stays so", async () => {
    const seen: unknown[] = [];
    const fetcher = (async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as { reasoning?: unknown };
      seen.push(body.reasoning);
      return body.reasoning
        ? Response.json({ error: { message: "Unsupported parameter: 'reasoning.effort'" } }, { status: 400 })
        : new Response(replies.responses, { headers: { "content-type": "text/event-stream" } });
    }) as unknown as typeof fetch;
    const provider = createCustomProvider({ fetch: fetcher, maxRetries: 0 });
    const call = () =>
      provider.stream(
        {
          model: customModelId(CRED, "plain"),
          system: "s",
          messages: [{ role: "user", content: "hi" }],
          maxTokens: 100,
          effort: "high",
        },
        {
          apiKey: "unused",
          endpoint: { style: "openai", baseURL: "https://plain.example/v1", api: "responses" },
          onDelta() {},
        },
      );
    await call();
    await call();
    expect(seen).toEqual([{ effort: "high" }, undefined, undefined]);
  });

  test("Chat Completions: a `none` the endpoint refuses goes again with no effort", async () => {
    const seen: unknown[] = [];
    const fetcher = (async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as { reasoning_effort?: string };
      seen.push(body.reasoning_effort);
      return body.reasoning_effort
        ? Response.json(
            { message: "reasoning_effort 'none' is not supported for this model; supported values: ['low', 'high']" },
            { status: 400 },
          )
        : new Response(replies.chat, { headers: { "content-type": "text/event-stream" } });
    }) as unknown as typeof fetch;
    const provider = createCustomProvider({ fetch: fetcher, maxRetries: 0 });
    const call = () =>
      provider.stream(
        {
          model: customModelId(CRED, "thinks"),
          system: "s",
          messages: [{ role: "user", content: "hi" }],
          maxTokens: 100,
          effort: "none",
        },
        {
          apiKey: "unused",
          endpoint: { style: "openai", baseURL: "https://thinks.example/v1", efforts: ["none", "high"] },
          onDelta() {},
        },
      );
    await call();
    await call();
    expect(seen).toEqual(["none", undefined, undefined]);
  });
});
