import { describe, expect, test } from "bun:test";
import { decisionEndpointFromBase } from "../src/decision-endpoint";

describe("decisionEndpointFromBase", () => {
  test("derives /systemone from OpenAI, Anthropic and already-suffixed bases", () => {
    expect(decisionEndpointFromBase("https://gateway.example/v1")).toBe("https://gateway.example/v1/systemone");
    expect(decisionEndpointFromBase("https://gateway.example/v1/")).toBe("https://gateway.example/v1/systemone");
    expect(decisionEndpointFromBase("https://gateway.example/anthropic")).toBe(
      "https://gateway.example/anthropic/v1/systemone",
    );
    expect(decisionEndpointFromBase("https://gateway.example/v1/systemone")).toBe(
      "https://gateway.example/v1/systemone",
    );
    expect(decisionEndpointFromBase(" https://gateway.example/api/ ")).toBe("https://gateway.example/api/v1/systemone");
  });
});
