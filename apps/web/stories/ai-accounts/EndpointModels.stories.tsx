import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, userEvent, within } from "storybook/test";
import type { FakeState } from "../../test/fake-api";
import { minutesAgo } from "../../test/fake-api";
import { ORG_ID, screen } from "../app";

const meta = {
  title: "Web/AI accounts/Custom provider models",
  parameters: {
    covers: {
      route: "/org/$orgId/settings/$section",
      files: ["components/ai/EndpointForm.tsx", "components/ai/EndpointModelPage.tsx"],
    },
  },
} satisfies Meta;
export default meta;

const LONG_ID = `vendor-with-a-very-long-name/${"extra-long-model-segment-".repeat(5)}v2.5-preview`;
const found = (value: number) => ({ source: "endpoint" as const, value, discoveredAt: "2026-11-01T10:00:00.000Z" });

/** A saved "Outro provedor" key: one model with all it was found to take, one with nothing found, a long id. */
const withEndpoint = (extra: number) => (s: FakeState) => ({
  ...s,
  credentials: [
    ...s.credentials,
    {
      id: "cred-gateway",
      provider: "custom",
      label: "OpenGateway",
      keyHint: "4567",
      createdAt: minutesAgo(600),
      revokedAt: null,
      endpoint: {
        style: "openai" as const,
        baseURL: "https://gateway.example.com/v1",
        models: [
          {
            id: "llama-4",
            discovered: {
              api: { source: "endpoint" as const, value: "chat" as const, discoveredAt: "2026-11-01T10:00:00.000Z" },
              contextWindow: found(1_000_000),
              maxOutputTokens: found(384_000),
              prices: { input: found(1), output: found(2) },
              image: { source: "endpoint" as const, value: true, discoveredAt: "2026-11-01T10:00:00.000Z" },
              efforts: {
                source: "endpoint" as const,
                value: ["low" as const, "high" as const],
                discoveredAt: "2026-11-01T10:00:00.000Z",
              },
            },
          },
          { id: "qwen-3" },
          { id: LONG_ID },
          ...Array.from({ length: extra }, (_, i) => ({ id: `model-${String(i + 1).padStart(2, "0")}` })),
        ],
      },
    },
  ],
});

const PATH = `/org/${ORG_ID}/settings/keys`;
const dialog = async () => {
  await userEvent.click(await within(document.body).findByRole("button", { name: "Models" }));
  return within(await within(document.body).findByRole("dialog", { name: "OpenGateway's models" }));
};

/** A saved key's models: a box, the id and what the model takes and costs, one line each. */
export const List: StoryObj = screen(PATH, {
  state: withEndpoint(0),
  play: async () => {
    const list = await dialog();
    await expect(await list.findByText("1M context · $1 in / $2 out · Image")).toBeVisible();
  },
});

/** A model opened as a page of the dialog: its name for the title, the units at its fields, back to the list. */
export const ModelPage: StoryObj = screen(PATH, {
  state: withEndpoint(0),
  play: async () => {
    const list = await dialog();
    await userEvent.click(await list.findByRole("button", { name: "llama-4" }));
    const page = within(await within(document.body).findByRole("dialog", { name: "llama-4" }));
    await expect(await page.findAllByText("US$ / 1M tokens")).toHaveLength(4);
  },
});

/** A model nothing was found about: its fields empty, its price missing, its limits typed by hand. */
export const NothingFound: StoryObj = screen(PATH, {
  state: withEndpoint(0),
  play: async () => {
    const list = await dialog();
    await userEvent.click(await list.findByRole("button", { name: "qwen-3" }));
    await within(await within(document.body).findByRole("dialog", { name: "qwen-3" })).findByText("Limits");
  },
});

/** A long id and many models: the id wraps in its row and in the page's title, the search stays above the rows. */
export const ManyModels: StoryObj = screen(PATH, {
  state: withEndpoint(40),
  play: async () => {
    const list = await dialog();
    await list.findByRole("searchbox", { name: "Search models" });
    await userEvent.click(await list.findByRole("button", { name: LONG_ID }));
    await within(await within(document.body).findByRole("dialog", { name: LONG_ID })).findByText("Limits");
  },
});
