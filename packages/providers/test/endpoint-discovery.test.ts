import { afterEach, describe, expect, test } from "bun:test";
import {
  createCustomProvider,
  customModelId,
  parseEndpointModels,
  parseModelGroupPrices,
  setCustomModels,
} from "../src";
import { scripted } from "./scripted";

const CRED = "0b9c8a52-4c1f-4f7e-9a11-7d0f2b6c3e10";
const ORG = "org-a";

describe("endpoint model discovery", () => {
  test("a listing row's prices, modalities, limits, efforts and catalog hints", () => {
    const [openrouter, flat, complete] = parseEndpointModels({
      data: [
        {
          id: "openai/gpt-x",
          limit: { context: 128_000, output: 8192 },
          pricing: { prompt: 1e-6, completion: 2e-6, input_cache_read: 0.5e-6 },
          architecture: { input_modalities: ["text", "image"], modality: "text+image", supported_parameters: [] },
          reasoning: { supported_efforts: ["high", "low", "invented"] },
          canonical_model_id: "openai/gpt-x",
          owned_by: "OpenAI",
        },
        {
          id: "flat",
          cost: { input: 1.5, output: 0, cache_read: 0.1 },
          supports_vision: true,
          supports_pdf_input: true,
          reasoning_levels: ["high", "medium"],
          canonical_id: "alpha/flat",
        },
        {
          id: "complete",
          architecture: { input_modalities: ["text"] },
          capabilities: { effort: { low: { supported: true }, high: { supported: true } } },
        },
      ],
    });
    expect(openrouter).toMatchObject({
      id: "openai/gpt-x",
      contextWindow: 128_000,
      maxOutputTokens: 8192,
      prices: { input: 1, output: 2, cacheRead: 0.5 },
      image: true,
      pdf: false,
      efforts: ["low", "high"],
      hint: { canonicalId: "openai/gpt-x", ownedBy: "openai" },
    });
    expect(flat).toMatchObject({
      id: "flat",
      prices: { input: 1.5, output: 0, cacheRead: 0.1 },
      image: true,
      pdf: true,
      efforts: ["medium", "high"],
      hint: { canonicalId: "alpha/flat" },
    });
    expect(complete).toMatchObject({ id: "complete", image: false, pdf: false, efforts: ["low", "high"] });
  });

  test("LiteLLM's model groups: prices per token as US$ per million, both or none, free left unpriced", () => {
    const prices = parseModelGroupPrices({
      data: [
        { model_group: "a", input_cost_per_token: 2.5e-6, output_cost_per_token: 1e-5 },
        { model_group: "half", input_cost_per_token: 1e-6 },
        { model_group: "free", input_cost_per_token: 0, output_cost_per_token: 0 },
        { model_group: "negative", input_cost_per_token: -1e-6, output_cost_per_token: 1e-6 },
        { model_group: "huge", input_cost_per_token: 1, output_cost_per_token: 1 },
      ],
    });
    expect([...prices]).toEqual([["a", { input: 2.5, output: 10 }]]);
  });

  test("a model whose capability says it reads pictures and PDFs gets tool attachments", async () => {
    const vision = customModelId(CRED, "qwen-vl");
    const text = customModelId(CRED, "plain");
    const unpriced = {
      provider: "custom" as const,
      label: "m",
      prices: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      serverSideFallback: false,
      unpriced: true as const,
    };
    setCustomModels(ORG, {
      [vision]: { ...unpriced, reads: { image: true, pdf: false } },
      [text]: { ...unpriced, reads: { image: false, pdf: false } },
    });
    const messages = [
      { role: "user" as const, content: "look" },
      { role: "assistant" as const, content: [{ type: "tool_use" as const, id: "t1", name: "read", input: {} }] },
      {
        role: "user" as const,
        content: [
          {
            type: "tool_result" as const,
            toolUseId: "t1",
            content: "shot.png",
            images: [{ mediaType: "image/png", data: "UE5H" }],
          },
        ],
      },
    ];
    const run = async (model: string) => {
      const { fetcher, requests } = scripted(
        `data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", created: 1, choices: [{ index: 0, delta: { content: "ok" }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`,
      );
      const result = await createCustomProvider({ fetch: fetcher, maxRetries: 0 }).stream(
        { model, system: "s", messages, maxTokens: 100 },
        { apiKey: "k", endpoint: { style: "openai", baseURL: "https://gw.example/v1" }, onDelta() {} },
      );
      return { body: JSON.stringify(requests[0]?.body.messages), leftOut: result.imagesLeftOut };
    };
    const seen = await run(vision);
    expect(seen.leftOut).toBeUndefined();
    expect(seen.body).toContain("image_url");
    expect(seen.body).toContain("data:image/png;base64,UE5H");
    const blind = await run(text);
    expect(blind.leftOut).toBe(true);
    expect(blind.body).not.toContain("image_url");
    expect(blind.body).toContain("The picture is not shown to you");
  });
});

afterEach(() => setCustomModels(ORG, {}));
