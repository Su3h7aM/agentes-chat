import { afterEach, expect, test } from "bun:test";
import { type AgentBrain, ApiError, keys, type Model } from "@agenteschat/client";
import { setupDom } from "@agenteschat/ui/testing/dom";

setupDom();

import { act, cleanup, fireEvent, waitFor, within } from "@testing-library/react";
import { brainDialog } from "./ai-picker";
import { ADA_ID, createFakeApi, ORG_ID, seedState } from "./fake-api";
import { renderApp, screen, settle } from "./render";

afterEach(() => cleanup());

async function pick(dialog: HTMLElement, field: string, option: string | RegExp) {
  const select = within(dialog).getByRole("combobox", { name: field });
  select.focus();
  await act(async () => fireEvent.keyDown(select, { key: "Enter" }));
  await settle(3);
  await act(async () => fireEvent.click(screen().getByRole("option", { name: option })));
  await settle(8);
}

async function openEndpointChoice(efforts: ("high" | "low")[] = ["high", "low"]) {
  const state = seedState();
  const credentialId = "cred-gateway";
  const model = `custom:${credentialId}:reasoner`;
  state.credentials.push({
    id: credentialId,
    provider: "custom",
    label: "Gateway Sul",
    keyHint: "",
    createdAt: "2026-11-01T00:00:00.000Z",
    revokedAt: null,
    endpoint: {
      style: "openai",
      baseURL: "https://gateway.example/v1",
      models: [{ id: "gateway-default" }, { id: "reasoner", label: "Gateway Reasoner" }],
    },
  });
  state.extraModels = [
    { id: "gateway-default", label: "Gateway Default" },
    { id: "reasoner", label: "Gateway Reasoner" },
  ].map<Model>(({ id, label }) => ({
    id: `custom:${credentialId}:${id}`,
    label,
    provider: "custom",
    inputUsdPerMTok: 0,
    outputUsdPerMTok: 0,
    endpoint: { credentialId, name: id },
    efforts,
  }));
  const api = createFakeApi(state);
  // The agent already thinks with the workspace's gateway key and its first model, as after a first save: the brain
  // names that key, and the API brain's model is the agent's own field.
  const ada = state.agents.find((agent) => agent.id === ADA_ID);
  if (ada) ada.model = `custom:${credentialId}:gateway-default`;
  const readBrain = api.agents.brain;
  api.agents.brain = async (orgId, agentId, scope) => ({
    ...(await readBrain(orgId, agentId, scope)),
    keyId: credentialId,
  });
  const { services } = await renderApp(`/org/${ORG_ID}/agents/${ADA_ID}`, { api });
  await settle(8);
  const dialog = await brainDialog();
  await pick(dialog, "Conta", /Gateway Sul/);
  const field = (name: string) => within(dialog).getByRole("combobox", { name });
  return { api, dialog, field, model, state, queryClient: services.queryClient };
}

test("changing effort keeps the selected custom endpoint model", async () => {
  const { dialog, field, model, state } = await openEndpointChoice();
  await pick(dialog, "Modelo", "Gateway Reasoner");
  expect(field("Modelo").textContent).toBe("Gateway Reasoner");

  const updatesBeforeEffort = state.calls.filter((call) => call.method === "agents.update").length;
  await pick(dialog, "Esforço", "Alto");
  expect(state.calls.filter((call) => call.method === "agents.update").slice(updatesBeforeEffort)).toMatchObject([
    { args: [ORG_ID, ADA_ID, { model }] },
  ]);
  expect(state.calls.filter((call) => call.method === "agents.setBrain").at(-1)?.args[2]).toMatchObject({
    brain: "model",
    effort: "high",
  });
  expect(field("Modelo").textContent).toBe("Gateway Reasoner");
  expect(field("Esforço").textContent).toBe("Alto");
});

function holdResponse() {
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { held, release };
}

test("the selected custom endpoint model stays visible while effort refetches are held", async () => {
  const { api, dialog, field, queryClient, state } = await openEndpointChoice();
  expect(field("Modelo").textContent).toBe("Gateway Default");
  const detailResponse = holdResponse();
  const brainResponse = holdResponse();
  const readDetail = api.agents.detail;
  const readBrain = api.agents.brain;
  let detailWaiting = false;
  let brainWaiting = false;
  api.agents.detail = async (...args) => {
    detailWaiting = true;
    await detailResponse.held;
    return readDetail(...args);
  };
  api.agents.brain = async (...args) => {
    brainWaiting = true;
    await brainResponse.held;
    const brain = await readBrain(...args);
    return brain.effort === "high" ? { ...brain, effort: "low" } : brain;
  };
  try {
    await pick(dialog, "Modelo", "Gateway Reasoner");
    await waitFor(() => expect(field("Esforço").hasAttribute("disabled")).toBe(false));
    await pick(dialog, "Esforço", "Alto");
    await waitFor(() => {
      expect(state.calls.filter((call) => call.method === "agents.setBrain").at(-1)?.args[2]).toMatchObject({
        effort: "high",
      });
      expect(field("Esforço").hasAttribute("disabled")).toBe(false);
      expect(detailWaiting && brainWaiting).toBe(true);
    });
    expect(field("Modelo").textContent).toBe("Gateway Reasoner");
    expect(field("Esforço").textContent).toBe("Alto");

    brainResponse.release();
    await waitFor(() => {
      expect(queryClient.getQueryData<AgentBrain>(keys.agentBrain(ORG_ID, ADA_ID))?.effort).toBe("low");
    });
    await settle();
    expect(field("Modelo").textContent).toBe("Gateway Reasoner");
    expect(field("Esforço").textContent).toBe("Alto");
  } finally {
    brainResponse.release();
    detailResponse.release();
  }
  await waitFor(() => expect(field("Esforço").textContent).toBe("Baixo"));
  expect(field("Modelo").textContent).toBe("Gateway Reasoner");
});

test("a fixed endpoint model starts on a supported effort after automatic", async () => {
  const { dialog, field, state } = await openEndpointChoice(["high"]);
  await pick(dialog, "Modelo", "Automático");
  await pick(dialog, "Modelo", "Gateway Reasoner");
  expect(state.calls.filter((call) => call.method === "agents.setBrain").at(-1)?.args[2]).toMatchObject({
    brain: "model",
    effort: "high",
  });
  expect(field("Esforço").textContent).toBe("Alto");
});

test("switching a catalog key to a custom provider drops the old model", async () => {
  const state = seedState();
  const ada = state.agents.find((agent) => agent.id === ADA_ID);
  expect(ada).toBeDefined();
  if (ada) ada.model = "claude-sonnet-5-5";
  state.credentials.push({
    id: "gateway",
    provider: "custom",
    label: "Gateway Sul",
    keyHint: "",
    createdAt: "2026-11-01T00:00:00Z",
    revokedAt: null,
    endpoint: { style: "openai", baseURL: "https://gateway.example/v1", models: [{ id: "reasoner" }] },
  });
  state.extraModels = [
    {
      id: "custom:gateway:reasoner",
      label: "Reasoner",
      provider: "custom",
      inputUsdPerMTok: 0,
      outputUsdPerMTok: 0,
      endpoint: { credentialId: "gateway", name: "reasoner" },
    },
  ];
  const api = createFakeApi(state);
  const readBrain = api.agents.brain;
  api.agents.brain = async (...args) => ({ ...(await readBrain(...args)), keyId: "cred-1" });
  await renderApp(`/org/${ORG_ID}/agents/${ADA_ID}`, { api });
  await settle(8);
  const dialog = await brainDialog();
  await pick(dialog, "Conta", /Gateway Sul/);
  const update = state.calls.filter((call) => call.method === "agents.update").at(-1)?.args[2] as {
    model?: string;
    credentialId?: string;
  };
  expect(update.credentialId).toBe("gateway");
  expect(update.model).not.toBe("claude-sonnet-5-5");
  expect(document.querySelectorAll(".ac-toast--error")).toHaveLength(0);
});

test("removed endpoint model clears the pending choice and refreshes models with one translated toast", async () => {
  const { api, dialog, field } = await openEndpointChoice();
  let modelsReads = 0;
  const models = api.agents.models;
  api.agents.models = async (...args) => {
    modelsReads++;
    return models(...args);
  };
  api.agents.update = async () => {
    throw new ApiError(400, "endpoint.model_removed", "removed");
  };
  await pick(dialog, "Modelo", "Gateway Reasoner");
  await waitFor(() => expect(modelsReads).toBeGreaterThan(0));
  await waitFor(() => expect(field("Modelo").textContent).toBe("Gateway Default"));
  const toasts = [...document.querySelectorAll(".ac-toast--error")];
  expect(toasts).toHaveLength(1);
  expect(toasts[0]?.textContent).toContain("Este modelo não está mais na lista do endpoint. Escolha outro modelo.");
});

test("model default effort saves without becoming auto", async () => {
  const { dialog, field, state } = await openEndpointChoice();
  await pick(dialog, "Esforço", "Alto");
  await pick(dialog, "Esforço", "Padrão do modelo");
  expect(state.calls.filter((call) => call.method === "agents.setBrain").at(-1)?.args[2]).toMatchObject({
    effort: null,
  });
  expect(field("Esforço").textContent).toBe("Padrão do modelo");
  expect(document.querySelectorAll(".ac-toast--error")).toHaveLength(0);
});

test("custom model without discovered or manual efforts offers only Padrão do modelo", async () => {
  const state = seedState();
  const credentialId = "cred-gateway";
  state.credentials.push({
    id: credentialId,
    provider: "custom",
    label: "Gateway Sul",
    keyHint: "",
    createdAt: "2026-11-01T00:00:00.000Z",
    revokedAt: null,
    endpoint: {
      style: "openai",
      baseURL: "https://gateway.example/v1",
      models: [{ id: "with-efforts" }, { id: "plain-model" }],
    },
  });
  state.extraModels = [
    {
      id: `custom:${credentialId}:with-efforts`,
      label: "With Efforts",
      provider: "custom",
      inputUsdPerMTok: 0,
      outputUsdPerMTok: 0,
      endpoint: { credentialId, name: "Gateway Sul" },
      efforts: ["low", "high"],
    },
    {
      id: `custom:${credentialId}:plain-model`,
      label: "Plain Model",
      provider: "custom",
      inputUsdPerMTok: 0,
      outputUsdPerMTok: 0,
      endpoint: { credentialId, name: "Gateway Sul" },
    },
  ];
  const api = createFakeApi(state);
  const ada = state.agents.find((agent) => agent.id === ADA_ID);
  if (ada) ada.model = `custom:${credentialId}:with-efforts`;
  const readBrain = api.agents.brain;
  api.agents.brain = async (orgId, agentId, scope) => ({
    ...(await readBrain(orgId, agentId, scope)),
    keyId: credentialId,
  });
  await renderApp(`/org/${ORG_ID}/agents/${ADA_ID}`, { api });
  await settle(8);
  const dialog = await brainDialog();
  const field = (name: string) => within(dialog).getByRole("combobox", { name });
  await pick(dialog, "Esforço", "Alto");
  await pick(dialog, "Modelo", "Plain Model");
  expect(field("Esforço").textContent).toBe("Padrão do modelo");
  expect(state.calls.filter((call) => call.method === "agents.setBrain").at(-1)?.args[2]).toMatchObject({
    effort: null,
  });
  fireEvent.keyDown(field("Esforço"), { key: "Enter" });
  await settle(3);
  const options = screen()
    .getAllByRole("option")
    .map((el) => el.textContent);
  expect(options).toEqual(["Padrão do modelo"]);
});

test("fake API validates model and key combinations", async () => {
  const state = seedState();
  state.credentials.push({
    id: "gateway",
    provider: "custom",
    label: "Gateway",
    keyHint: "",
    createdAt: "2026-11-01T00:00:00Z",
    revokedAt: null,
    endpoint: { style: "openai", baseURL: "https://example.com", models: [{ id: "reasoner" }] },
  });
  const api = createFakeApi(state);
  const update = (input: { model?: string; credentialId?: string | null }) => api.agents.update(ORG_ID, ADA_ID, input);
  await expect(update({ model: "x".repeat(245) })).rejects.toMatchObject({
    status: 400,
    code: "invalid_request",
    params: { issue: "too_long", max: 244 },
  });
  await expect(api.agents.setBrain(ORG_ID, ADA_ID, { brain: "model", model: "gpt-5" })).rejects.toMatchObject({
    code: "brain.invalid_model",
  });
  await expect(update({ model: "custom:gateway:missing" })).rejects.toMatchObject({ code: "endpoint.model_removed" });
  await expect(update({ model: "custom:gateway:reasoner", credentialId: "cred-1" })).rejects.toMatchObject({
    code: "endpoint.model_other_key",
  });
  await expect(update({ model: "gpt-5", credentialId: "cred-1" })).rejects.toMatchObject({
    code: "agent.key_provider_mismatch",
  });
  await expect(
    api.agents.applySetup(ORG_ID, { agentIds: [ADA_ID], setup: { brain: "model", model: "gpt-5", key: "cred-1" } }),
  ).rejects.toMatchObject({ code: "agent.key_provider_mismatch" });
  await expect(api.agents.setBrain(ORG_ID, ADA_ID, { brain: "codex", model: "x".repeat(245) })).rejects.toMatchObject({
    code: "invalid_request",
    params: { issue: "too_long", max: 244 },
  });
  await expect(
    api.agents.applySetup(ORG_ID, { agentIds: [ADA_ID], setup: { brain: "model", model: "x".repeat(245) } }),
  ).rejects.toMatchObject({ code: "invalid_request", params: { issue: "too_long", max: 244 } });
  await update({ model: "custom:gateway:reasoner" });
  expect((await api.agents.detail(ORG_ID, ADA_ID)).credentialId).toBe("gateway");
  const gatewayKey = state.credentials.find((key) => key.id === "gateway");
  expect(gatewayKey).toBeDefined();
  if (gatewayKey) gatewayKey.revokedAt = "2026-12-01T00:00:00Z";
  await expect(update({ model: "custom:gateway:reasoner" })).rejects.toMatchObject({ code: "endpoint.model_removed" });
  if (gatewayKey) gatewayKey.revokedAt = null;
  await update({ credentialId: "gateway" });
  expect(state.agents.find((agent) => agent.id === ADA_ID)?.model).toBe("custom:gateway:reasoner");
  await update({ model: "auto", credentialId: "gateway" });
  expect(state.agents.find((agent) => agent.id === ADA_ID)?.model).toBe("custom:gateway:reasoner");
});
