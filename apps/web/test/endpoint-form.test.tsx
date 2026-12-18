import { afterEach, describe, expect, test } from "bun:test";
import { setupDom } from "@agenteschat/ui/testing/dom";

setupDom();

import { act, cleanup, fireEvent, within } from "@testing-library/react";
import { createFakeApi, ORG_ID, seedState } from "./fake-api";
import { pick } from "./new-agent-flow";
import { renderApp, screen, settle } from "./render";

afterEach(() => cleanup());

const click = async (el: Element) => {
  await act(async () => fireEvent.click(el));
  await settle(4);
};
const openPage = (root: HTMLElement, id: string) => click(within(root).getByRole("button", { name: id }));
const back = (root: HTMLElement) => click(within(root).getByRole("button", { name: "Voltar" }));
const type = (el: Element, value: string) => act(async () => fireEvent.change(el, { target: { value } }));

describe("Outro provedor in Settings › Chaves de IA", () => {
  test("Modelos → Buscar modelos updates active metadata, leaves new models unchecked and reports them", async () => {
    const at = "2026-11-01T10:00:00.000Z";
    const discovered = { efforts: { source: "endpoint" as const, value: ["high"], discoveredAt: at } };
    const state = seedState({
      credentials: [
        {
          id: "saved-gw",
          provider: "custom",
          label: "My gateway",
          keyHint: "4567",
          endpoint: {
            style: "openai",
            baseURL: "https://gw.example/v1",
            models: [{ id: "active", overrides: { api: "responses" } }],
          },
          createdAt: at,
          revokedAt: null,
        },
      ],
      endpointList: { baseURL: "https://gw.example/v1", models: [{ id: "active", discovered }, { id: "new" }] },
    });
    await renderApp(`/org/${ORG_ID}/settings/keys`, { api: createFakeApi(state) });
    await settle(5);
    expect(screen().queryByRole("button", { name: "Atualizar modelos" })).toBeNull();
    await click(screen().getByRole("button", { name: "Modelos" }));
    const dialog = screen().getByRole("dialog", { name: "Modelos de My gateway" });
    await click(within(dialog).getByRole("button", { name: "Buscar modelos" }));
    expect(within(dialog).getByText("1 novo modelo encontrado abaixo.")).toBeTruthy();
    expect(within(dialog).getByRole("checkbox", { name: "active" }).getAttribute("aria-checked")).toBe("true");
    expect(within(dialog).getByRole("checkbox", { name: "new" }).getAttribute("aria-checked")).toBe("false");
    await click(within(dialog).getByRole("button", { name: "Salvar e testar de novo" }));
    expect(state.calls.find((c) => c.method === "agents.setEndpointModels")?.args[2]).toEqual([
      { id: "active", overrides: { api: "responses" }, discovered },
    ]);
  });

  test("named, its models fetched and typed, prices on one, saved and tested: each model's result shows", async () => {
    const state = seedState({
      endpointList: {
        baseURL: "https://gw.example/v1",
        listingStyle: "anthropic",
        models: [{ id: "llama-4" }, { id: "qwen-3" }],
      },
      endpointChecks: { "qwen-3": { model: "qwen-3", check: "no_tools" } },
    });
    await renderApp(`/org/${ORG_ID}/settings/keys`, { api: createFakeApi(state) });
    await settle(5);
    const keys = screen().getByRole("region", { name: "Chaves de API" });
    await click(within(keys).getByRole("button", { name: "Adicionar chave" }));
    const add = screen().getByRole("dialog", { name: "Adicionar chave de API" });
    await pick(within(add).getByRole("combobox", { name: "Provedor" }), /Outro provedor/);

    const save = () => within(add).getByRole("button", { name: "Salvar e testar" });
    expect(save().hasAttribute("disabled")).toBe(true);
    await type(within(add).getByLabelText("Nome"), "OpenGateway");
    await type(within(add).getByLabelText("Endereço"), "https://gw.example/v1/");
    await type(within(add).getByLabelText("Chave de API"), "gw-key-1234567");
    await click(within(add).getByRole("button", { name: "Buscar modelos" }));
    expect(state.calls.find((c) => c.method === "agents.endpointModels")?.args[1]).toEqual({
      baseURL: "https://gw.example/v1/",
      apiKey: "[redacted]",
    });
    // Listed models start off: nothing to save yet.
    expect(save().hasAttribute("disabled")).toBe(true);
    await click(within(add).getByRole("checkbox", { name: "llama-4" }));
    await openPage(add, "llama-4");
    expect(within(add).getByRole("combobox", { name: "llama-4 · API do modelo" }).textContent).toContain(
      "Chat Completions como alternativa",
    );
    await pick(within(add).getByRole("combobox", { name: "llama-4 · API do modelo" }), "OpenAI Responses");
    await type(within(add).getByLabelText("llama-4: preço de entrada"), "1");
    await type(within(add).getByLabelText("llama-4: preço de saída"), "2,5");
    await back(add);
    await type(within(add).getByLabelText("Adicionar um modelo"), "qwen-3");
    await click(within(add).getByRole("button", { name: "Adicionar" }));
    expect(add.textContent).toContain("Um modelo sem preço não custa nada nos orçamentos");
    await click(save());
    await settle(4);

    expect(state.calls.find((c) => c.method === "agents.addCredential")?.args[1]).toEqual({
      provider: "custom",
      label: "OpenGateway",
      apiKey: "[redacted]",
      endpoint: {
        style: "openai",
        listingStyle: "anthropic",
        baseURL: "https://gw.example/v1",
        models: [
          { id: "llama-4", overrides: { api: "responses", prices: { input: 1, output: 2.5 } } },
          { id: "qwen-3" },
        ],
      },
    });
    expect(add.textContent).toContain("llama-4 · Funciona, com ferramentas");
    expect(add.textContent).toContain("qwen-3 · Responde, mas não usou ferramenta.");
    await click(within(add).getByRole("button", { name: "Concluir" }));
    expect(screen().queryByRole("dialog", { name: "Adicionar chave de API" })).toBeNull();
  });

  test("changing the address removes the previous host's discovery before saving", async () => {
    const at = "2026-11-01T10:00:00.000Z";
    const state = seedState({
      endpointList: {
        baseURL: "https://a.example/v1",
        listingStyle: "anthropic",
        models: [
          {
            id: "m",
            apiCheckedAt: at,
            discovered: { api: { source: "endpoint", value: "messages", discoveredAt: at } },
          },
        ],
      },
    });
    await renderApp(`/org/${ORG_ID}/settings/keys`, { api: createFakeApi(state) });
    await settle(5);
    await click(screen().getByRole("button", { name: "Adicionar chave" }));
    const add = screen().getByRole("dialog", { name: "Adicionar chave de API" });
    await pick(within(add).getByRole("combobox", { name: "Provedor" }), /Outro provedor/);
    await type(within(add).getByLabelText("Nome"), "Gateway");
    await type(within(add).getByLabelText("Endereço"), "https://a.example/v1");
    await click(within(add).getByRole("button", { name: "Buscar modelos" }));
    await click(within(add).getByRole("checkbox", { name: "m" }));
    await type(within(add).getByLabelText("Endereço"), "https://b.example/v1");
    await click(within(add).getByRole("button", { name: "Salvar e testar" }));
    const saved = state.calls.find((call) => call.method === "agents.addCredential")?.args[1] as { endpoint: unknown };
    expect(saved.endpoint).toEqual({ style: "openai", baseURL: "https://b.example/v1", models: [{ id: "m" }] });
  });

  test("refreshes a saved catalog, restores a legacy price and tests attachments", async () => {
    const model = { id: "model-a", prices: { input: 1, output: 2 }, overrides: { image: false } };
    const discoveredAt = "2026-11-01T10:00:00.000Z";
    const discovery = { prices: { input: { source: "endpoint" as const, value: 0, discoveredAt } } };
    const state = seedState({
      credentials: [
        {
          id: "saved-gw",
          provider: "custom",
          label: "My gateway",
          keyHint: "4567",
          endpoint: { style: "openai", baseURL: "https://gw.example/v1", models: [model] },
          createdAt: discoveredAt,
          revokedAt: null,
        },
      ],
      endpointList: { baseURL: "https://gw.example/v1", models: [{ id: model.id, discovered: discovery }] },
    });
    await renderApp(`/org/${ORG_ID}/settings/keys`, { api: createFakeApi(state) });
    await settle(5);
    await click(screen().getByRole("button", { name: "Modelos" }));
    const dialog = screen().getByRole("dialog", { name: "Modelos de My gateway" });
    await click(within(dialog).getByRole("button", { name: "Buscar modelos" }));
    expect(state.calls.find((c) => c.method === "agents.endpointModels")?.args[1]).toEqual({
      credentialId: "saved-gw",
    });
    await openPage(dialog, "model-a");
    await click(within(dialog).getByRole("button", { name: "Entrada · Usar valor descoberto" }));
    expect((within(dialog).getByLabelText("model-a: preço de entrada") as HTMLInputElement).value).toBe("0");
    await click(within(dialog).getByRole("button", { name: "Salvar e testar de novo" }));
    expect(state.calls.find((c) => c.method === "agents.setEndpointModels")?.args[2]).toEqual([
      { id: model.id, discovered: discovery, overrides: { image: false, prices: { output: 2 } } },
    ]);
    expect(state.calls.filter((c) => c.method === "agents.probeEndpoint").map((c) => c.args[2])).toEqual([
      { models: [model.id] },
    ]);
    await click(within(dialog).getByRole("button", { name: "Testar anexos novamente" }));
    expect(state.calls.filter((c) => c.method === "agents.probeEndpoint").at(-1)?.args[2]).toEqual({
      models: [model.id],
      force: true,
    });
  });

  test("discovered effort levels can be overridden, reset, saved and reopened", async () => {
    const at = "2026-11-01T10:00:00.000Z";
    const discovered = { efforts: { source: "endpoint" as const, value: ["high" as const], discoveredAt: at } };
    const state = seedState({
      credentials: [
        {
          id: "saved-gw",
          provider: "custom",
          label: "My gateway",
          keyHint: "4567",
          endpoint: { style: "openai", baseURL: "https://gw.example/v1", models: [{ id: "model-a" }] },
          createdAt: at,
          revokedAt: null,
        },
      ],
      endpointList: { baseURL: "https://gw.example/v1", models: [{ id: "model-a", discovered }] },
    });
    await renderApp(`/org/${ORG_ID}/settings/keys`, { api: createFakeApi(state) });
    await settle(5);
    await click(screen().getByRole("button", { name: "Modelos" }));
    let dialog = screen().getByRole("dialog", { name: "Modelos de My gateway" });
    await click(within(dialog).getByRole("button", { name: "Buscar modelos" }));
    await openPage(dialog, "model-a");
    expect(dialog.textContent).toContain("O endpoint lista: Alto");
    for (const name of ["Baixo", "Médio", "Alto", "Muito alto", "Máximo"]) {
      expect(within(dialog).getByRole("checkbox", { name }).getAttribute("aria-checked")).toBe(
        name === "Alto" ? "true" : "false",
      );
    }
    await click(within(dialog).getByRole("checkbox", { name: "Muito alto" }));
    const reset = () => within(dialog).getByRole("button", { name: "Esforço de raciocínio · Usar valor descoberto" });
    expect(reset().textContent).toContain("Manual");
    await click(reset());
    expect(within(dialog).getByRole("checkbox", { name: "Muito alto" }).getAttribute("aria-checked")).toBe("false");
    expect(dialog.textContent).toContain("O endpoint lista: Alto");
    await click(within(dialog).getByRole("checkbox", { name: "Muito alto" }));
    await click(within(dialog).getByRole("button", { name: "Salvar e testar de novo" }));
    expect(state.calls.find((c) => c.method === "agents.setEndpointModels")?.args[2]).toEqual([
      { id: "model-a", discovered, overrides: { efforts: ["high", "xhigh"] } },
    ]);
    await click(within(dialog).getByRole("button", { name: "Concluir" }));
    await click(screen().getByRole("button", { name: "Modelos" }));
    dialog = screen().getByRole("dialog", { name: "Modelos de My gateway" });
    await openPage(dialog, "model-a");
    expect(within(dialog).getByRole("checkbox", { name: "Alto" }).getAttribute("aria-checked")).toBe("true");
    expect(within(dialog).getByRole("checkbox", { name: "Muito alto" }).getAttribute("aria-checked")).toBe("true");
    expect(reset()).toBeDefined();
  });

  test("retest is disabled when both attachments are manually set", async () => {
    const state = seedState({
      credentials: [
        {
          id: "saved-gw",
          provider: "custom",
          label: "My gateway",
          keyHint: "4567",
          endpoint: {
            style: "openai",
            baseURL: "https://gw.example/v1",
            models: [{ id: "model-a", overrides: { image: false, pdf: true } }],
          },
          createdAt: "2026-11-01T10:00:00.000Z",
          revokedAt: null,
        },
      ],
    });
    await renderApp(`/org/${ORG_ID}/settings/keys`, { api: createFakeApi(state) });
    await settle(5);
    await click(screen().getByRole("button", { name: "Modelos" }));
    const dialog = screen().getByRole("dialog", { name: "Modelos de My gateway" });
    await click(within(dialog).getByRole("button", { name: "Salvar e testar de novo" }));
    expect(
      (within(dialog).getByRole("button", { name: "Testar anexos novamente" }) as HTMLButtonElement).disabled,
    ).toBe(true);
  });

  const openForm = async (state = seedState()) => {
    const api = createFakeApi(state);
    await renderApp(`/org/${ORG_ID}/settings/keys`, { api });
    await settle(5);
    const keys = screen().getByRole("region", { name: "Chaves de API" });
    await click(within(keys).getByRole("button", { name: "Adicionar chave" }));
    const add = screen().getByRole("dialog", { name: "Adicionar chave de API" });
    await pick(within(add).getByRole("combobox", { name: "Provedor" }), /Outro provedor/);
    return { add, api };
  };

  test("the same endpoint and key saved again: the saved one is updated, and the results say so", async () => {
    const saved = {
      id: "cred-gw",
      provider: "custom",
      label: "OpenGateway",
      keyHint: "4567",
      endpoint: { style: "openai" as const, baseURL: "https://gw.example/v1", models: [{ id: "m-1" }] },
      createdAt: "2026-11-01T10:00:00.000Z",
      revokedAt: null,
    };
    const state = seedState({ credentials: [saved] });
    const { add } = await openForm(state);
    await type(within(add).getByLabelText("Nome"), "OpenGateway");
    await type(within(add).getByLabelText("Endereço"), "https://gw.example/v1");
    await type(within(add).getByLabelText("Chave de API"), "gw-key-1234567");
    await type(within(add).getByLabelText("Adicionar um modelo"), "m-1");
    await click(within(add).getByRole("button", { name: "Adicionar" }));
    await click(within(add).getByRole("button", { name: "Salvar e testar" }));
    expect(add.textContent).toContain("Essa chave já estava salva. Atualizei os dados.");
    expect(state.credentials.map((c) => c.id)).toEqual(["cred-gw"]);
  });

  test("laid out as a dialog: its fields in the body, Buscar modelos on the list's label line, Cancelar then the save in the footer", async () => {
    const { add } = await openForm();
    const body = add.querySelector(".ac-dialog__body") as HTMLElement;
    expect(body.querySelector(".ac-brand__initial")).toBeNull();
    expect(body.querySelector('.ac-brand[data-mark="custom"]')).not.toBeNull();
    expect(within(body).queryByRole("radiogroup", { name: "API" })).toBeNull();
    const fetch = within(body).getByRole("button", { name: "Buscar modelos" });
    expect(fetch.closest(".ac-field__label-row")?.textContent).toContain(
      "Escolha os modelos que os agentes podem usar",
    );
    expect(fetch.className).not.toContain("ac-btn");
    expect(within(body).getByRole("button", { name: "Adicionar" }).closest(".ac-input-affix")).not.toBeNull();
    const foot = add.querySelector(".ac-dialog__foot") as HTMLElement;
    expect([...foot.querySelectorAll("button")].map((b) => b.textContent)).toEqual(["Cancelar", "Salvar e testar"]);
    await click(within(foot).getByRole("button", { name: "Cancelar" }));
    expect(screen().queryByRole("dialog", { name: "Adicionar chave de API" })).toBeNull();
  });

  test("by keyboard: Enter adds without saving, the + and Remover leave the focus in the field, Buscar modelos comes before it", async () => {
    const { add, api } = await openForm();
    const typed = within(add).getByLabelText("Adicionar um modelo") as HTMLInputElement;
    await type(within(add).getByLabelText("Endereço"), "https://gw.example/v1");
    let saves = 0;
    (api.agents as { addCredential: unknown }).addCredential = () => {
      saves += 1;
      return new Promise(() => {});
    };
    await type(typed, "llama-4");
    await act(async () => fireEvent.keyDown(typed, { key: "Enter" }));
    await settle();
    expect(saves).toBe(0);
    expect(screen().queryByRole("dialog", { name: "Adicionar chave de API" })).not.toBeNull();
    expect(within(add).queryByRole("checkbox", { name: "llama-4" })).not.toBeNull();

    await type(typed, "qwen-3");
    const plus = within(add).getByRole("button", { name: "Adicionar" });
    await act(async () => plus.focus());
    await click(plus);
    expect(document.activeElement).toBe(typed);
    await openPage(add, "qwen-3");
    const remove = within(add).getByRole("button", { name: "Remover qwen-3" });
    await act(async () => remove.focus());
    await click(remove);
    // The page took the list's field away: back on the list, the keyboard is in the new one.
    const again = within(add).getByLabelText("Adicionar um modelo");
    expect(document.activeElement).toBe(again);

    const fetch = within(add).getByRole("button", { name: "Buscar modelos" }) as HTMLButtonElement;
    expect(fetch.disabled).toBe(false);
    expect(fetch.compareDocumentPosition(again) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  const rowsOf = (root: HTMLElement) => [...root.querySelectorAll<HTMLElement>(".ac-setrow--pick")];
  const nameOf = (row: HTMLElement) => row.querySelector(".ac-setrow__opener")?.textContent;

  test("model rows are one line each: what the endpoint found, then one page per model, back to the row it left", async () => {
    const at = "2026-11-01T10:00:00.000Z";
    const id = `vendor/${"long-model-".repeat(10)}v1`;
    const discovered = {
      api: { source: "endpoint" as const, value: "responses" as const, discoveredAt: at },
      contextWindow: { source: "endpoint" as const, value: 128000, discoveredAt: at },
      prices: { input: { source: "endpoint" as const, value: 0, discoveredAt: at } },
      image: { source: "endpoint" as const, value: true, discoveredAt: at },
    };
    const { add } = await openForm(
      seedState({ endpointList: { baseURL: "https://gw.example/v1", models: [{ id, discovered }, { id: "second" }] } }),
    );
    await type(within(add).getByLabelText("Endereço"), "https://gw.example/v1");
    await click(within(add).getByRole("button", { name: "Buscar modelos" }));
    const [first, second] = rowsOf(add);
    if (!first || !second) throw new Error("Expected two model rows");
    // A row is a line with its box, its title and what the model takes, no page open.
    expect(add.querySelector(".endpoint-page")).toBeNull();
    expect(first.querySelector(".ac-setrow__sub")?.textContent).toBe("OpenAI Responses · 128 mil de contexto · Imagem");
    expect(second.querySelector(".ac-setrow__sub")?.textContent).toBe("Nada encontrado ainda");
    expect(first.querySelector(".ac-setrow__opener")?.closest("button")).not.toBeNull();
    expect(first.querySelector("button button")).toBeNull();
    (globalThis as { geometrySnapshot?: () => void }).geometrySnapshot?.();

    // Opening a model ticks it and shows its page alone: the list, the field that adds and the fetch are gone.
    await click(within(first).getByRole("button", { name: id }));
    expect(add.querySelector(".endpoint-page")).not.toBeNull();
    // The keyboard is on the page, whatever row far down a long list it came from.
    expect(document.activeElement).toBe(add.querySelector(".endpoint-page"));
    expect(within(add).queryByRole("button", { name: "Buscar modelos" })).toBeNull();
    expect(within(add).getByRole("combobox", { name: `${id} · API do modelo` })).toBeDefined();
    // Prices and limits say their unit at the field, and a long limit reads short under it.
    // The long id's page, laid out by the geometry check as the list was.
    (globalThis as { geometrySnapshot?: () => void }).geometrySnapshot?.();
    expect(add.textContent).toContain("US$ / 1 mi de tokens");
    expect(add.querySelectorAll(".ac-input-affix__suffix").length).toBe(6);
    expect(within(add).getByLabelText(`${id} · Janela de contexto`)).toBeDefined();
    expect(add.querySelector(".ac-field__example")?.textContent).toBe("128 mil");
    await type(within(add).getByLabelText(`${id}: preço de entrada`), "bad");
    await back(add);
    expect(add.querySelector(".endpoint-page")).toBeNull();
    expect(document.activeElement?.textContent).toBe(id);
    expect(within(add).getByRole("checkbox", { name: id }).getAttribute("aria-checked")).toBe("true");
    // What is wrong comes first and alone, and what is missing says so.
    expect(rowsOf(add)[0]?.querySelector(".ac-setrow__sub")?.textContent).toBe("Revise os valores inválidos");
    await openPage(add, "second");
    expect(within(add).getByRole("combobox", { name: "second · API do modelo" })).toBeDefined();
    await back(add);
    expect(rowsOf(add)[1]?.querySelector(".ac-setrow__sub")?.textContent).toBe("Falta preço");
    // The box ticks on its own: it never opens the page.
    await click(within(add).getByRole("checkbox", { name: "second" }));
    expect(within(add).getByRole("checkbox", { name: "second" }).getAttribute("aria-checked")).toBe("false");
    expect(add.querySelector(".endpoint-page")).toBeNull();
  });

  test("models the provider lists have no Remover; one typed by hand has it only on its page, back to the list's field", async () => {
    const { add } = await openForm(
      seedState({ endpointList: { baseURL: "https://gw.example/v1", models: [{ id: "llama-4" }, { id: "qwen-3" }] } }),
    );
    await type(within(add).getByLabelText("Endereço"), "https://gw.example/v1");
    await click(within(add).getByRole("button", { name: "Buscar modelos" }));
    const typed = within(add).getByLabelText("Adicionar um modelo");
    await type(typed, "my-finetune");
    await act(async () => fireEvent.keyDown(typed, { key: "Enter" }));
    await settle();
    expect(rowsOf(add).map(nameOf)).toEqual(["llama-4", "qwen-3", "my-finetune"]);
    // Typing an id is the fallback: its field comes after every row.
    const last = rowsOf(add).at(-1) as HTMLElement;
    expect(last.compareDocumentPosition(typed) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // A row carries no action of its own beside its box and its chevron.
    expect([...add.querySelectorAll("button")].filter((b) => b.textContent?.startsWith("Remover "))).toHaveLength(0);

    await openPage(add, "llama-4");
    expect(within(add).queryByRole("button", { name: "Remover llama-4" })).toBeNull();
    await back(add);
    await click(within(add).getByRole("checkbox", { name: "qwen-3" }));
    await openPage(add, "my-finetune");
    const remove = within(add).getByRole("button", { name: "Remover my-finetune" });
    expect(remove.closest(".endpoint-page")).not.toBeNull();
    await click(remove);
    expect(rowsOf(add).map(nameOf)).toEqual(["llama-4", "qwen-3"]);
    expect(add.querySelector(".endpoint-page")).toBeNull();
    expect(document.activeElement).toBe(within(add).getByLabelText("Adicionar um modelo"));
    // The rest keep their selection: removing one model never unticks another.
    expect(within(add).getByRole("checkbox", { name: "llama-4" }).getAttribute("aria-checked")).toBe("true");
    expect(within(add).getByRole("checkbox", { name: "qwen-3" }).getAttribute("aria-checked")).toBe("true");
  });

  test("an id typed by hand that the provider then lists is the provider's: no Remover once fetched", async () => {
    const { add } = await openForm(
      seedState({ endpointList: { baseURL: "https://gw.example/v1", models: [{ id: "llama-4" }] } }),
    );
    await type(within(add).getByLabelText("Endereço"), "https://gw.example/v1");
    const typed = within(add).getByLabelText("Adicionar um modelo");
    await type(typed, "llama-4");
    await act(async () => fireEvent.keyDown(typed, { key: "Enter" }));
    await settle();
    await openPage(add, "llama-4");
    expect(within(add).getByRole("button", { name: "Remover llama-4" })).toBeDefined();
    await back(add);
    await click(within(add).getByRole("button", { name: "Buscar modelos" }));
    expect(rowsOf(add)).toHaveLength(1);
    expect(within(add).getByRole("checkbox", { name: "llama-4" }).getAttribute("aria-checked")).toBe("true");
    await openPage(add, "llama-4");
    expect(within(add).queryByRole("button", { name: "Remover llama-4" })).toBeNull();
  });

  test("a long list gets a search over it: ticked models stay on top, the rest filter by their id, no select-all", async () => {
    const ids = [
      ...["deepseek-v4", "deepseek-r2", "kimi-k2", "glm-5", "minimax-m2"],
      ...Array.from({ length: 10 }, (_, i) => `qwen3-${i + 1}b`),
    ];
    const { add } = await openForm(
      seedState({ endpointList: { baseURL: "https://gw.example/v1", models: ids.map((id) => ({ id })) } }),
    );
    await type(within(add).getByLabelText("Endereço"), "https://gw.example/v1");
    await click(within(add).getByRole("button", { name: "Buscar modelos" }));
    const rows = () => rowsOf(add).map(nameOf);
    expect(rows()).toHaveLength(15);
    await click(within(add).getByRole("checkbox", { name: "kimi-k2" }));
    const search = within(add).getByRole("searchbox", { name: "Buscar modelo" });
    await type(search, "QWEN3-1");
    // What is ticked stays on top, whatever is typed.
    expect(rows()).toEqual(["kimi-k2", "qwen3-1b", "qwen3-10b"]);
    // Ticking a match doesn't move it under the pointer.
    await click(within(add).getByRole("checkbox", { name: "qwen3-10b" }));
    expect(rows()).toEqual(["kimi-k2", "qwen3-1b", "qwen3-10b"]);
    await type(search, "nada");
    expect(rows()).toEqual(["kimi-k2", "qwen3-10b"]);
    expect(within(add).queryByRole("checkbox", { name: /todos/i })).toBeNull();
    // A page opened over the search comes back to it as it was.
    await openPage(add, "qwen3-10b");
    await back(add);
    expect(rows()).toEqual(["kimi-k2", "qwen3-10b"]);
    await click(within(add).getByRole("button", { name: "Limpar busca" }));
    expect(rows()).toHaveLength(15);
  });

  test("twelve models or fewer: no search over them", async () => {
    const ids = Array.from({ length: 12 }, (_, i) => `m-${i}`);
    const { add } = await openForm(
      seedState({ endpointList: { baseURL: "https://gw.example/v1", models: ids.map((id) => ({ id })) } }),
    );
    await type(within(add).getByLabelText("Endereço"), "https://gw.example/v1");
    await click(within(add).getByRole("button", { name: "Buscar modelos" }));
    expect(rowsOf(add)).toHaveLength(12);
    expect(within(add).queryByRole("searchbox")).toBeNull();
  });

  test("in the models dialog the page takes the dialog's head: the model's name, the endpoint's under it, Voltar and Esc back", async () => {
    const state = seedState({
      credentials: [
        {
          id: "saved-gw",
          provider: "custom",
          label: "My gateway",
          keyHint: "4567",
          endpoint: { style: "openai", baseURL: "https://gw.example/v1", models: [{ id: "model-a" }] },
          createdAt: "2026-11-01T10:00:00.000Z",
          revokedAt: null,
        },
      ],
    });
    await renderApp(`/org/${ORG_ID}/settings/keys`, { api: createFakeApi(state) });
    await settle(5);
    await click(screen().getByRole("button", { name: "Modelos" }));
    const dialog = screen().getByRole("dialog", { name: "Modelos de My gateway" });
    await openPage(dialog, "model-a");
    const open = screen().getByRole("dialog", { name: "model-a" });
    expect(open.querySelector(".ac-dialog__sub")?.textContent).toBe("Modelos de My gateway");
    // The head is the dialog's: the form draws no head of its own.
    expect(open.querySelector(".endpoint-page__head")).toBeNull();
    await act(async () => fireEvent.keyDown(open, { key: "Escape" }));
    await settle(2);
    expect(screen().getByRole("dialog", { name: "Modelos de My gateway" })).toBeDefined();
    await openPage(screen().getByRole("dialog", { name: "Modelos de My gateway" }), "model-a");
    await back(screen().getByRole("dialog", { name: "model-a" }));
    expect(screen().getByRole("dialog", { name: "Modelos de My gateway" })).toBeDefined();
    // Saved from a model's page: the results are the dialog's own screen, its title back and no way back to a page.
    await openPage(screen().getByRole("dialog", { name: "Modelos de My gateway" }), "model-a");
    await click(
      within(screen().getByRole("dialog", { name: "model-a" })).getByRole("button", {
        name: "Salvar e testar de novo",
      }),
    );
    const results = screen().getByRole("dialog", { name: "Modelos de My gateway" });
    expect(within(results).queryByRole("button", { name: "Voltar" })).toBeNull();
    expect(results.querySelector(".ac-dialog__sub")).toBeNull();
    expect(results.textContent).toContain("Teste de cada modelo");
  });

  test("Enter adds a typed model, Remover on its page takes it off, and while saving every control is off", async () => {
    const { add, api } = await openForm();
    await type(within(add).getByLabelText("Nome"), "OpenGateway");
    await type(within(add).getByLabelText("Endereço"), "https://gw.example/v1");
    const typed = within(add).getByLabelText("Adicionar um modelo");
    for (const id of ["llama-4", "qwen-3"]) {
      await type(typed, id);
      await act(async () => fireEvent.keyDown(typed, { key: "Enter" }));
      await settle();
    }
    expect((typed as HTMLInputElement).value).toBe("");
    await openPage(add, "qwen-3");
    await click(within(add).getByRole("button", { name: "Remover qwen-3" }));
    expect(within(add).queryByRole("checkbox", { name: "qwen-3" })).toBeNull();
    expect(within(add).getByRole("checkbox", { name: "llama-4" })).toBeDefined();

    (api.agents as { addCredential: unknown }).addCredential = () => new Promise(() => {});
    await click(within(add).getByRole("button", { name: "Salvar e testar" }));
    expect(add.textContent).toContain("Testando cada modelo…");
    expect(within(add).getByRole("button", { name: "Cancelar" }).hasAttribute("disabled")).toBe(true);
    expect(add.querySelector("fieldset.ac-locked")?.hasAttribute("disabled")).toBe(true);
    expect(
      add.querySelector("fieldset.ac-locked")?.contains(within(add).getByRole("combobox", { name: "Provedor" })),
    ).toBe(true);
  });
});
