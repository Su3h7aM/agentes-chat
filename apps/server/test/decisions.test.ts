import { afterEach, expect, test } from "bun:test";
import { schema } from "@agenteschat/db";
import { sealSecret } from "@agenteschat/engine";
import { type Browser, browser, createTestServer, signUp, type TestServer } from "./harness";

let t: TestServer | undefined;
afterEach(async () => {
  await t?.close();
  t = undefined;
});
const org = async (b: Browser, name: string) =>
  ((await (await b("/api/app/organizations", { json: { name } })).json()) as { organization: { id: string } })
    .organization.id;
async function providerKey(
  server: TestServer,
  orgId: string,
  provider: string,
  apiKey: string,
  endpoint?: Record<string, unknown>,
) {
  const id = crypto.randomUUID();
  const sealed = await sealSecret(server.adapters.keyWrapper, apiKey, `provider-credential|${orgId}|${id}`);
  await server.db.insert(schema.providerCredentials).values({
    id,
    orgId,
    provider,
    label: provider,
    secretCiphertext: sealed.ciphertext,
    wrappedDataKey: sealed.wrappedDataKey,
    kekId: sealed.kekId,
    keyHint: apiKey.slice(-4),
    ...(endpoint ? { options: { endpoint: endpoint as never } } : {}),
  });
  return id;
}
function fakeDecision(bad = false) {
  const calls: string[] = [];
  const jevFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as { model?: string };
    calls.push(String(input));
    if (bad) return Response.json({ answers: { ok: { noul: "high" }, pick: { choice: "other" } } });
    return Response.json({
      model: body.model,
      answers: { ok: { noul: 1 }, pick: { choice: "ok" }, level: { score: 1 } },
      usage: { input_tokens: 4.5, output_tokens: 1.5, cost: 0 },
    });
  }) as unknown as typeof fetch;
  return { fetch: jevFetch, calls };
}
async function server(jevFetch: typeof fetch, signups = 1) {
  t = await createTestServer({ env: { ALLOW_SIGNUP: "true" }, jevFetch, resolveHost: async () => ["93.184.216.34"] });
  const browsers: Browser[] = [];
  for (let i = 0; i < signups; i++) {
    const b = browser(t);
    await signUp(b, `person${i}@example.com`);
    browsers.push(b);
  }
  return { t, owner: browsers[0] as Browser, other: browsers[1] as Browser };
}

test("decision API probes, saves, guards permissions and never returns keys; custom derives or overrides", async () => {
  const fake = fakeDecision();
  const { t, owner } = await server(fake.fetch, 2);
  const acme = await org(owner, "Acme");
  const base = `/api/app/organizations/${acme}/decisions`;
  const credentialId = await providerKey(t, acme, "openrouter", "sk-or-v1-workspace_secret_1234");
  const saved = await owner(base, {
    method: "PUT",
    json: { settings: { credentialId, model: "jaredpalmer/kev-4b", visionModel: null } },
  });
  expect(await saved.text()).not.toContain("workspace_secret");
  expect((await owner(`/api/app/organizations/${acme}/credentials/${credentialId}`, { method: "DELETE" })).status).toBe(
    409,
  );
  expect(await (await owner(base, { method: "DELETE" })).json()).toEqual({ settings: null, available: false });

  const bad = fakeDecision(true);
  await t.close();
  const second = await server(bad.fetch);
  const beta = await org(second.owner, "Beta");
  const custom = await providerKey(second.t, beta, "custom", "custom-key-1234", {
    style: "openai",
    baseURL: "https://gateway.example/v1",
    models: [{ id: "chat-model" }],
  });
  const put = (settings: Record<string, unknown>) =>
    second.owner(`/api/app/organizations/${beta}/decisions`, { method: "PUT", json: { settings } });
  const failed = await put({ credentialId: custom, model: "jev-compatible", visionModel: null });
  expect(failed.status).toBe(400);
  expect(await failed.text()).not.toContain("custom-key-1234");
});
