import { afterEach, describe, expect, test } from "bun:test";
import { eq, schema } from "@agenteschat/db";
import { createCredential, createJevRouterStrategy, createWorkspaceDecisions, decisionSettings } from "../src";
import { type Fixture, setup } from "./fixtures";

let f: Fixture;
afterEach(() => f?.close());
const decisionsFor = (fetch?: typeof globalThis.fetch, net?: Parameters<typeof createWorkspaceDecisions>[0]["net"]) =>
  createWorkspaceDecisions({ db: f.db, keyWrappers: [f.keyWrapper], gateway: f.gateway, fetch, net, timeoutMs: 2000 });
const openRouterKey = () =>
  createCredential(
    f.db,
    f.keyWrapper,
    f.owner.id,
    f.org.id,
    { provider: "openrouter", label: "OpenRouter", apiKey: "sk-or-v1-decision-test-key-1234" },
    { fetch: (async () => Response.json({ data: { is_management_key: false } })) as unknown as typeof fetch },
  );
const customKey = () =>
  createCredential(
    f.db,
    f.keyWrapper,
    f.owner.id,
    f.org.id,
    {
      provider: "custom",
      label: "Gateway",
      apiKey: "decision-endpoint-key",
      endpoint: { style: "openai", baseURL: "https://gateway.example/v1", models: [{ id: "chat-model" }] },
    },
    { net: { allowPrivate: true } },
  );

function fakeDecision(options: { status?: number; bad?: boolean; router?: boolean } = {}) {
  const calls: {
    url: string;
    body: { model?: string; assets?: unknown; questions?: Record<string, { type: string; criteria: unknown }> };
  }[] = [];
  const fetcher = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith("/api/v1/key")) return Response.json({ data: { is_management_key: false } });
    const body = JSON.parse(String(init?.body ?? "{}")) as (typeof calls)[number]["body"];
    calls.push({ url, body });
    if (options.status) return Response.json({ detail: {} }, { status: options.status });
    if (options.bad)
      return Response.json({ model: body.model, answers: { ok: { noul: "high" }, pick: { choice: "other" } } });
    if (body.assets)
      return Response.json({
        model: body.model,
        answers: { target: { box: { top: 0, bottom: 1, left: 0, right: 1 } } },
        usage: { input_tokens: 1.5, output_tokens: 0.5, cost: 0.000001 },
      });
    if (options.router && body.questions) {
      const answers = Object.fromEntries(
        Object.entries(body.questions).map(([id, q]) => [
          id,
          q.type === "noul"
            ? { noul: 0.8 }
            : q.type === "choice"
              ? { choice: Array.isArray(q.criteria) ? "0" : Object.keys(q.criteria as object)[0] }
              : { score: 0 },
        ]),
      );
      return Response.json({ model: body.model, answers, usage: { input_tokens: 1, output_tokens: 0, cost: 0 } });
    }
    return Response.json({
      model: body.model,
      answers: { ok: { noul: 1 }, pick: { choice: "ok" }, level: { score: 1 } },
      usage: { input_tokens: 10.4, output_tokens: 2.6, cost: 0 },
    });
  }) as unknown as typeof globalThis.fetch;
  return { fetch: fetcher, calls };
}
const ask = (orgId: string) => ({
  orgId,
  kind: "test",
  state: { text: "ok" },
  questions: { ok: { type: "noul" as const, instructions: "ok?", criteria: { true: "yes", false: "no" } } },
});

describe("workspace decision models", () => {
  test("null keeps Jev; broken override falls back to local LLM, never global Jev", async () => {
    f = await setup();
    let global = 0;
    let llm = 0;
    const globalJudge = {
      name: "global",
      async ask() {
        global++;
        return {};
      },
    };
    const llmJudge = {
      name: "llm",
      async ask() {
        llm++;
        return {};
      },
    };
    expect(await decisionsFor().judge(globalJudge, llmJudge).ask(ask(f.org.id))).toEqual({});
    expect([global, llm]).toEqual([1, 0]);
    const credential = await openRouterKey();
    const [row] = await f.db.insert(schema.organizations).values({ name: "Broken" }).returning();
    if (!row) throw new Error("no org");
    await f.db.insert(schema.organizationSettings).values({
      orgId: row.id,
      decisions: { credentialId: credential.id, model: "vendor/model", visionModel: null },
    });
    expect(
      await decisionsFor(fakeDecision({ status: 500 }).fetch)
        .judge(globalJudge, llmJudge)
        .ask(ask(row.id)),
    ).toEqual({});
    expect(llm).toBe(1);
  });

  test("OpenRouter probes Noul/Choice/Score/Box, saves, bills org, keeps previous on failure", async () => {
    f = await setup();
    const credential = await openRouterKey();
    const fake = fakeDecision();
    const decisions = decisionsFor(fake.fetch);
    const saved = await decisions.save(f.org.id, f.owner.id, {
      credentialId: credential.id,
      model: "jaredpalmer/kev-4b",
      visionModel: "typesafe/jev-latest",
    });
    expect(saved.settings).toEqual({
      credentialId: credential.id,
      model: "jaredpalmer/kev-4b",
      visionModel: "typesafe/jev-latest",
    });
    expect(fake.calls[0]?.url).toBe("https://openrouter.ai/api/alpha/decisions");
    expect(fake.calls[1]?.body.assets).toBeDefined();
    const usage = await f.db.select().from(schema.usageRecords).where(eq(schema.usageRecords.orgId, f.org.id));
    expect(usage.find((u) => u.model === "jaredpalmer/kev-4b")).toMatchObject({
      provider: "openrouter-decisions",
      credentialId: credential.id,
      billedTo: "org",
      inputTokens: 10,
      outputTokens: 3,
    });
    await expect(
      decisionsFor(fakeDecision({ bad: true }).fetch).save(f.org.id, f.owner.id, {
        credentialId: credential.id,
        model: "vendor/other",
        visionModel: null,
      }),
    ).rejects.toMatchObject({ code: "decision_check_format" });
    expect(await decisionSettings(f.db, f.org.id)).toEqual(saved.settings);
  });

  test("custom key derives /systemone, override applies exactly, internal URL refused", async () => {
    f = await setup();
    const endpoint = await customKey();
    const fake = fakeDecision();
    const decisions = decisionsFor(fake.fetch, { allowPrivate: false, resolveHost: async () => ["93.184.216.34"] });
    await decisions.save(f.org.id, f.owner.id, {
      credentialId: endpoint.id,
      model: "jev-compatible",
      visionModel: null,
    });
    expect(fake.calls[0]?.url).toBe("https://gateway.example/v1/systemone");
    const [usage] = await f.db.select().from(schema.usageRecords).where(eq(schema.usageRecords.orgId, f.org.id));
    expect(usage).toMatchObject({ provider: "systemone", credentialId: endpoint.id, billedTo: "org" });
    const url = "https://decisions.example/api/decisions/?tenant=acme";
    await decisions.save(f.org.id, f.owner.id, {
      credentialId: endpoint.id,
      model: "jev-compatible",
      visionModel: null,
      endpoint: url,
    });
    expect(fake.calls[1]?.url).toBe(url);
    await expect(
      decisions.save(f.org.id, f.owner.id, {
        credentialId: endpoint.id,
        model: "jev-compatible",
        visionModel: null,
        endpoint: "https://127.0.0.1/v1",
      }),
    ).rejects.toMatchObject({ code: "url.internal" });
  });

  test("probe refusals and router target stay on the workspace, never installation Jev", async () => {
    f = await setup();
    const credential = await openRouterKey();
    const refused = await decisionsFor(fakeDecision({ status: 401 }).fetch)
      .save(f.org.id, f.owner.id, { credentialId: credential.id, model: "vendor/model", visionModel: null })
      .catch((e) => e);
    expect(refused).toMatchObject({ code: "decision_check_refused" });
    const fake = fakeDecision({ router: true });
    const decisions = decisionsFor(fake.fetch);
    await decisions.save(f.org.id, f.owner.id, {
      credentialId: credential.id,
      model: "jaredpalmer/kev-4b",
      visionModel: null,
    });
    fake.calls.length = 0;
    let global = 0;
    const strategy = createJevRouterStrategy({
      key: {
        key: async () => {
          global++;
          return "global-key";
        },
        usable: () => true,
        report: () => {},
      },
      resolve: (orgId) => decisions.target(orgId),
      recordUsage: async () => {},
    });
    await strategy.decide({
      orgId: f.org.id,
      channel: { id: "c", name: "general", topic: "" },
      message: { id: "m", author: "ada", body: "@agent hi" },
      thread: [],
      candidates: [],
    });
    expect(global).toBe(0);
    expect(fake.calls.map((c) => c.url)).toEqual(["https://openrouter.ai/api/alpha/decisions"]);
  });
  test("memory_relation uses the workspace decision model", async () => {
    f = await setup();
    const credential = await openRouterKey();
    await decisionsFor(fakeDecision().fetch).save(f.org.id, f.owner.id, {
      credentialId: credential.id,
      model: "jaredpalmer/kev-4b",
      visionModel: null,
    });
    const models: (string | undefined)[] = [];
    const capture = (async (_input: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        model?: string;
        questions: Record<string, { type: string; criteria?: Record<string, string> }>;
      };
      models.push(body.model);
      const answers = Object.fromEntries(
        Object.entries(body.questions).map(([id, q]) => [
          id,
          q.type === "choice"
            ? { choice: Object.keys(q.criteria ?? {})[0], probabilities: {}, confidence: 1 }
            : { noul: 0 },
        ]),
      );
      return Response.json({ model: body.model, answers, usage: { input_tokens: 1, output_tokens: 0, cost: 0 } });
    }) as unknown as typeof fetch;
    const empty = { name: "none", ask: async () => ({}) };
    await decisionsFor(capture)
      .judge(empty, empty)
      .ask({
        orgId: f.org.id,
        kind: "memory_relation",
        state: {},
        questions: {
          rel_0: { type: "choice", instructions: "same?", criteria: { same: "Same", unrelated: "Unrelated" } },
        },
      });
    expect(models).toEqual(["jaredpalmer/kev-4b"]);
  });
});
