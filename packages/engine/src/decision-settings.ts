import type { KeyWrapper } from "@agenteschat/adapters";
import { type Database, eq, schema } from "@agenteschat/db";
import { decisionEndpointFromBase } from "@agenteschat/providers";
import { recordAudit } from "./audit";
import { decryptCredential } from "./credentials";
import { type EndpointNet, endpointFetch, validatedEndpointUrl } from "./endpoints";
import { ValidationError } from "./errors";
import type { ModelGateway } from "./gateway";
import type { JevTarget, JevTransport } from "./jev-key";
import { createJevJudge, type Judge, type JudgeQuestion, judgeName, withJudgeFallback } from "./judge";
import { requirePermission } from "./organizations";
import { assertCanWork } from "./standing";

export interface DecisionSettings {
  credentialId: string;
  model: string;
  visionModel: string | null;
  endpoint?: string;
}

export interface DecisionSettingsView {
  settings: DecisionSettings | null;
  available: boolean;
}

export const DECISION_MODEL_ID = /^\S{1,200}$/;
const VISION_PROBE =
  "iVBORw0KGgoAAAANSUhEUgAAARgAAAEYAQAAAACv9dQhAAAAN0lEQVRo3u3KMQEAAAwCIPuX1ggLMLhJb3Ecx3Ecx3Ecx3Ecx3Ecx3Ecx3Ecx3Ecx3Ecx3GcZ2f9LSPziZSvhgAAAABJRU5ErkJggg==";

class DecisionProbeError extends Error {
  constructor(readonly code: "decision_check_format" | "decision_check_vision") {
    super(code);
  }
}

function probeCodeOf(error: unknown): string {
  if (error instanceof DecisionProbeError) return error.code;
  const call = error as { status?: unknown; state?: unknown } | null;
  if (typeof call?.status !== "number") return "decision_check_format";
  const status = call.status;
  if (status === 0) return call.state === null ? "decision_check_timeout" : "decision_check_unreachable";
  if (call.state === "no_credit") return "decision_check_no_credit";
  if (status === 401 || status === 403) return "decision_check_refused";
  if (status === 404) return "decision_check_no_route";
  if (status === 429) return "decision_check_rate_limited";
  if (status >= 500) return "decision_check_endpoint_error";
  if (status >= 200 && status < 300) return "decision_check_format";
  return "decision_check_request_refused";
}

const PROBE_REFUSALS: Record<string, string> = {
  decision_check_unreachable:
    "This server could not reach the address. Check the address and that the endpoint is online.",
  decision_check_timeout: "The endpoint did not answer in time. Check that it answers quickly, then try again.",
  decision_check_refused: "The endpoint refused this account's key. Check the key under Provider keys.",
  decision_check_no_credit: "This account has no credit left at the endpoint.",
  decision_check_no_route: "The endpoint has no decision route at this address. Check the address.",
  decision_check_rate_limited: "The endpoint is limiting requests right now. Try again in a moment.",
  decision_check_endpoint_error: "The endpoint failed on its side. Try again later.",
  decision_check_request_refused: "The endpoint refused the request. Check the model ID.",
  decision_check_format:
    "The endpoint answered, but not in the decision format. Its decision route must answer in that format.",
  decision_check_vision:
    "The endpoint answered the text question but gave no box for the image. Choose a vision model that accepts images, or none.",
};

const cleanSavedSettings = (settings: DecisionSettings): DecisionSettings => {
  const endpoint = settings.endpoint?.trim();
  return {
    credentialId: settings.credentialId,
    model: settings.model,
    visionModel: settings.visionModel ?? null,
    ...(endpoint ? { endpoint } : {}),
  };
};

export async function decisionSettings(db: Database, orgId: string): Promise<DecisionSettings | null> {
  const [row] = await db
    .select({ decisions: schema.organizationSettings.decisions })
    .from(schema.organizationSettings)
    .where(eq(schema.organizationSettings.orgId, orgId));
  return row?.decisions ? cleanSavedSettings(row.decisions) : null;
}

export async function decisionSettingsView(
  db: Database,
  orgId: string,
  keyWrappers: KeyWrapper[],
): Promise<DecisionSettingsView> {
  const settings = await decisionSettings(db, orgId);
  if (!settings) return { settings: null, available: false };
  const credential = await decryptCredential(db, keyWrappers, orgId, settings.credentialId).catch(() => null);
  const available = Boolean(
    credential &&
      (credential.provider === "openrouter" ||
        (credential.provider === "custom" && (settings.endpoint ?? credential.options?.endpoint?.baseURL))),
  );
  return { settings, available };
}

function cleanSettings(input: DecisionSettings): DecisionSettings {
  const model = input.model.trim();
  const vision = input.visionModel?.trim() || null;
  const endpoint = input.endpoint?.trim() || undefined;
  if (!DECISION_MODEL_ID.test(model))
    throw new ValidationError("Choose a valid decision model ID.", "decision_model_invalid");
  if (vision !== null && !DECISION_MODEL_ID.test(vision))
    throw new ValidationError("Choose a valid vision model ID.", "decision_model_invalid");
  return { credentialId: input.credentialId, model, visionModel: vision, ...(endpoint ? { endpoint } : {}) };
}

function destinationOf(
  settings: DecisionSettings,
  credential: { provider: string; options?: { endpoint?: { baseURL?: string } } },
  net: EndpointNet,
): { transport: JevTransport; baseURL?: string; fetch?: typeof fetch } | null {
  if (credential.provider === "openrouter") return { transport: "openrouter" };
  if (credential.provider !== "custom") return null;
  const baseURL =
    settings.endpoint?.trim() ||
    (credential.options?.endpoint?.baseURL ? decisionEndpointFromBase(credential.options.endpoint.baseURL) : undefined);
  return baseURL ? { transport: "systemone", baseURL, fetch: endpointFetch(net) } : null;
}

export function createWorkspaceDecisions(deps: {
  db: Database;
  keyWrappers: KeyWrapper[];
  gateway: Pick<ModelGateway, "recordExternalUsage">;
  fetch?: typeof fetch;
  net?: EndpointNet;
  timeoutMs: number;
  visionTimeoutMs?: number;
}) {
  const net = () => deps.net ?? { allowPrivate: false };

  const targetFor = async (orgId: string, settings: DecisionSettings): Promise<JevTarget> => {
    const credential = await decryptCredential(deps.db, deps.keyWrappers, orgId, settings.credentialId).catch(
      () => null,
    );
    const destination = credential ? destinationOf(settings, credential, net()) : null;
    if (!credential || !destination) return { key: "", credentialId: settings.credentialId };
    return {
      key: credential.apiKey,
      transport: destination.transport,
      ...(destination.baseURL ? { baseURL: destination.baseURL } : {}),
      fetch: deps.fetch ?? destination.fetch,
      timeoutMs: deps.timeoutMs,
      model: settings.model,
      visionModel: settings.visionModel,
      credentialId: settings.credentialId,
    };
  };

  const target = async (orgId: string): Promise<JevTarget | null> => {
    const settings = await decisionSettings(deps.db, orgId);
    return settings ? targetFor(orgId, settings) : null;
  };

  const probe = async (
    orgId: string,
    settings: DecisionSettings,
    credential: { apiKey: string },
    destination: { transport: JevTransport; baseURL?: string; fetch?: typeof fetch },
  ) => {
    const judge = createJevJudge({
      key: credential.apiKey,
      fetch: deps.fetch ?? destination.fetch,
      baseURL: destination.baseURL,
      transport: destination.transport,
      model: settings.model,
      visionModel: settings.visionModel ?? undefined,
      credentialId: settings.credentialId,
      gateway: deps.gateway,
      timeoutMs: Math.max(5000, deps.timeoutMs),
      visionTimeoutMs: Math.max(6000, deps.visionTimeoutMs ?? 0),
    });
    const questions = {
      ok: {
        type: "noul",
        instructions: "Is the state ok?",
        criteria: { true: "The state is ok.", false: "The state is something else." },
      },
      pick: { type: "choice", instructions: "Choose the state.", criteria: { ok: "ok", other: "Other" } },
      level: {
        type: "score",
        instructions: "How well does the state match ok?",
        criteria: ["Does not match", "Matches"],
      },
    } satisfies Record<string, JudgeQuestion>;
    const text = await judge.ask({ orgId, kind: "decision_probe", state: { state: "ok" }, questions });
    if (text.pick?.choice !== "ok") throw new DecisionProbeError("decision_check_format");
    if (settings.visionModel === null) return;
    const vision = await judge
      .ask({
        orgId,
        kind: "decision_probe_vision",
        state: { image: "probe" },
        images: { probe: { data: VISION_PROBE, format: "png" } },
        questions: { target: { type: "box", instructions: "the entire white image" } },
      })
      .catch((error: unknown) => {
        throw probeCodeOf(error) === "decision_check_format" ? new DecisionProbeError("decision_check_vision") : error;
      });
    if (!vision.target?.box) throw new DecisionProbeError("decision_check_vision");
  };

  return {
    target,
    view: (orgId: string) => decisionSettingsView(deps.db, orgId, deps.keyWrappers),
    async vision(orgId: string) {
      const view = await decisionSettingsView(deps.db, orgId, deps.keyWrappers);
      return view.settings ? view.available && view.settings.visionModel !== null : null;
    },
    judge(fallback: Judge, llm: Judge): Judge {
      return {
        get name() {
          return fallback.name;
        },
        async nameFor(orgId) {
          const view = await decisionSettingsView(deps.db, orgId, deps.keyWrappers);
          if (!view.settings) return judgeName(fallback, orgId);
          return view.available ? "jev" : judgeName(llm, orgId);
        },
        async ask(request) {
          const resolved = await target(request.orgId);
          if (!resolved) return fallback.ask(request);
          if (typeof resolved.key === "string" && !resolved.key) return llm.ask(request);
          const wantsImages =
            Object.keys(request.images ?? {}).length > 0 ||
            Object.values(request.questions).some((q) => q.type === "box");
          if (wantsImages && resolved.visionModel === null) throw new Error("judge: no vision decision model selected");
          const primary = createJevJudge({
            key: resolved.key,
            transport: resolved.transport,
            baseURL: resolved.baseURL,
            model: resolved.model,
            memoryModel: resolved.model,
            visionModel: resolved.visionModel ?? undefined,
            credentialId: resolved.credentialId,
            gateway: deps.gateway,
            fetch: resolved.fetch,
            timeoutMs: deps.timeoutMs,
            visionTimeoutMs: deps.visionTimeoutMs,
          });
          return withJudgeFallback(primary, llm).ask(request);
        },
      };
    },
    async save(orgId: string, actorId: string, input: DecisionSettings | null): Promise<DecisionSettingsView> {
      await requirePermission(deps.db, actorId, orgId, "manage_credentials");
      const settings = input ? cleanSettings(input) : null;
      if (settings) {
        await assertCanWork(deps.db, orgId);
        const credential = await decryptCredential(deps.db, deps.keyWrappers, orgId, settings.credentialId).catch(
          () => null,
        );
        if (!credential)
          throw new ValidationError(
            "Choose an active decision account from this workspace.",
            "decision_account_invalid",
          );
        if (credential.provider === "openrouter" && settings.endpoint)
          throw new ValidationError(
            "OpenRouter decides at its own route. Remove the address to use this key.",
            "decision_endpoint_unsupported",
          );
        if (credential.provider === "custom" && settings.endpoint)
          settings.endpoint = await validatedEndpointUrl(settings.endpoint, net());
        const destination = destinationOf(settings, credential, net());
        if (!destination)
          throw new ValidationError("This decision account is unavailable.", "decision_account_invalid");
        try {
          await probe(orgId, settings, credential, destination);
        } catch (error) {
          const code = probeCodeOf(error);
          throw new ValidationError(
            PROBE_REFUSALS[code] ?? "The decision service could not verify this model. Try again.",
            code,
          );
        }
      }
      await deps.db.transaction(async (tx) => {
        if (settings) await assertCanWork(tx, orgId);
        await tx
          .insert(schema.organizationSettings)
          .values({ orgId, decisions: settings })
          .onConflictDoUpdate({
            target: schema.organizationSettings.orgId,
            set: { decisions: settings, updatedAt: new Date() },
          });
        await recordAudit(tx, {
          orgId,
          actor: { type: "person", id: actorId },
          action: "decisions.changed",
          target: { type: "organization", id: orgId },
          details: settings
            ? {
                credentialId: settings.credentialId,
                model: settings.model,
                visionModel: settings.visionModel,
                ...(settings.endpoint ? { endpoint: settings.endpoint } : {}),
              }
            : { settings: null },
        });
      });
      return decisionSettingsView(deps.db, orgId, deps.keyWrappers);
    },
  };
}

export type WorkspaceDecisions = ReturnType<typeof createWorkspaceDecisions>;
