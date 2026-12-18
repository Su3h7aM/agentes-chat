import { afterEach, expect, test } from "bun:test";
import { ProviderError } from "@agenteschat/providers";
import { updateAgent } from "../src";
import { closeWorlds, world } from "./autonomy/harness";

afterEach(closeWorlds);

test("preserves the run's model across turns for prompt caching, then uses the new model on the next run in the same thread", async () => {
  const modelsSeen: string[] = [];
  let switched = false;
  const w = await world({
    agents: ["lia"],
    script: {
      lia: (ctx) => {
        modelsSeen.push(ctx.request.model);
        if (ctx.n === 1) {
          return { tools: [{ id: "tc_1", name: "say_now", input: { text: "Verificando..." } }] };
        }
        return { text: `Respondido com ${ctx.request.model}` };
      },
    },
  });
  const lia = w.agents.lia;
  if (!lia) throw new Error("missing agent lia");
  const initialModel = lia.model;
  const nextModel = initialModel === "claude-opus-5-5" ? "claude-sonnet-5-5" : "claude-opus-5-5";

  const origStream = w.f.gateway.stream.bind(w.f.gateway);
  w.f.gateway.stream = async (call) => {
    const res = await origStream(call);
    if (!switched && call.agentId === lia.id) {
      switched = true;
      await updateAgent(w.db, w.owner.id, w.org.id, lia.id, { model: nextModel });
    }
    return res;
  };

  const ask = await w.say("@lia confere isso pra mim");
  await w.settle();

  // Active run stays on initialModel across turns so prompt cache stays warm.
  expect(modelsSeen).toEqual([initialModel, initialModel]);
  expect((await w.runs("lia"))[0]?.status).toBe("done");

  // Next run in the same thread picks up nextModel.
  await w.say("@lia e agora?", { threadId: ask.id });
  await w.settle();

  expect(modelsSeen).toEqual([initialModel, initialModel, nextModel]);
});

test("falls back immediately to the agent's current model when the in-flight run's old model fails", async () => {
  const modelsSeen: string[] = [];
  let switched = false;
  const w = await world({
    agents: ["lia"],
    script: {
      lia: (ctx) => {
        modelsSeen.push(ctx.request.model);
        if (ctx.n === 1) {
          return { tools: [{ id: "tc_1", name: "say_now", input: { text: "Verificando..." } }] };
        }
        if (ctx.n === 2) {
          return { error: new ProviderError("provider error", true, 503) };
        }
        return { text: `Recuperado com ${ctx.request.model}` };
      },
    },
  });
  const lia = w.agents.lia;
  if (!lia) throw new Error("missing agent lia");
  const initialModel = lia.model;
  const nextModel = initialModel === "claude-opus-5-5" ? "claude-sonnet-5-5" : "claude-opus-5-5";

  const origStream = w.f.gateway.stream.bind(w.f.gateway);
  w.f.gateway.stream = async (call) => {
    const res = await origStream(call);
    if (!switched && call.agentId === lia.id) {
      switched = true;
      await updateAgent(w.db, w.owner.id, w.org.id, lia.id, { model: nextModel });
    }
    return res;
  };

  await w.say("@lia faz essa tarefa");
  await w.settle();

  // Turn 1: initialModel (tool call), Turn 2: initialModel (fails) -> immediate fallback to nextModel (succeeds).
  expect(modelsSeen).toEqual([initialModel, initialModel, nextModel]);
  const [run] = await w.runs("lia");
  expect(run?.status).toBe("done");
  const posts = await w.posts("lia");
  expect(posts.some((m) => m.body.includes(`Recuperado com ${nextModel}`))).toBe(true);
  // Transparent to the user: no outage/error note was posted in the chat.
  expect(posts.some((m) => typeof m.meta.bodyCode === "string" && m.meta.bodyCode.startsWith("provider_wait"))).toBe(
    false,
  );
});

test("falls back to the agent's current model when the in-flight run's old model fails for good", async () => {
  const modelsSeen: string[] = [];
  let switched = false;
  const w = await world({
    agents: ["lia"],
    script: {
      lia: (ctx) => {
        modelsSeen.push(ctx.request.model);
        if (ctx.n === 1) {
          return { tools: [{ id: "tc_1", name: "say_now", input: { text: "Verificando..." } }] };
        }
        if (ctx.n === 2) {
          return { error: new ProviderError("model not found", false, 404) };
        }
        return { text: `Recuperado com ${ctx.request.model}` };
      },
    },
  });
  const lia = w.agents.lia;
  if (!lia) throw new Error("missing agent lia");
  const initialModel = lia.model;
  const nextModel = initialModel === "claude-opus-5-5" ? "claude-sonnet-5-5" : "claude-opus-5-5";

  const origStream = w.f.gateway.stream.bind(w.f.gateway);
  w.f.gateway.stream = async (call) => {
    const res = await origStream(call);
    if (!switched && call.agentId === lia.id) {
      switched = true;
      await updateAgent(w.db, w.owner.id, w.org.id, lia.id, { model: nextModel });
    }
    return res;
  };

  await w.say("@lia faz essa tarefa");
  await w.settle();

  // Turn 1: initialModel (tool call), Turn 2: initialModel (fails for good) -> nextModel (succeeds).
  expect(modelsSeen).toEqual([initialModel, initialModel, nextModel]);
  const [run] = await w.runs("lia");
  expect(run?.status).toBe("done");
  const posts = await w.posts("lia");
  expect(posts.some((m) => m.body.includes(`Recuperado com ${nextModel}`))).toBe(true);
  // Transparent to the user: no outage/error note was posted in the chat.
  expect(posts.some((m) => typeof m.meta.bodyCode === "string" && m.meta.bodyCode.startsWith("provider_wait"))).toBe(
    false,
  );
});
