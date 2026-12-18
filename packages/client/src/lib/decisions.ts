import { decisionEndpointFromBase } from "@agenteschat/providers/decision-endpoint";
import type { Credential, DecisionSettings } from "../api/types";
import { CUSTOM_PROVIDER } from "./endpoints";

export { decisionEndpointFromBase };
export type DecisionMode = "jev" | "openrouter" | "custom";

/** The mode a credential can serve, or null for a provider with no decision route. */
export const decisionProviderOf = (
  credential: Pick<Credential, "provider"> | null | undefined,
): Exclude<DecisionMode, "jev"> | null =>
  credential?.provider === "openrouter" ? "openrouter" : credential?.provider === CUSTOM_PROVIDER ? "custom" : null;

export const isDecisionCredential = (credential: Credential): boolean =>
  !credential.revokedAt && decisionProviderOf(credential) !== null;

export const decisionCredentials = (credentials: readonly Credential[]): Credential[] =>
  credentials.filter((credential) => isDecisionCredential(credential) && !credential.copyOf);

export const credentialRowOf = <C extends Pick<Credential, "id" | "copyOf">>(
  credentials: readonly C[],
  id: string | null | undefined,
): C | undefined => {
  const row = id ? credentials.find((credential) => credential.id === id) : undefined;
  return row?.copyOf ? (credentials.find((credential) => credential.id === row.copyOf) ?? row) : row;
};

export const decisionModeOf = (
  settings: DecisionSettings | null,
  credentials: readonly Credential[],
): DecisionMode | null => {
  if (!settings) return "jev";
  return decisionProviderOf(credentialRowOf(credentials, settings.credentialId));
};

export const decisionEndpointOf = (
  credential: Pick<Credential, "endpoint"> | null | undefined,
  endpoint?: string,
): string | null => {
  const override = endpoint?.trim();
  if (override) return override;
  const base = credential?.endpoint?.baseURL;
  return base ? decisionEndpointFromBase(base) : null;
};

export interface DecisionDraft {
  credentialId: string;
  model: string;
  visionModel: string;
  /** Empty: derive it from the custom credential's endpoint base. */
  endpoint: string;
}

export const decisionModelIdValid = (value: string): boolean => {
  const id = value.trim();
  return id.length > 0 && id.length <= 200 && !/\s/.test(id);
};

export const decisionInputOf = (draft: DecisionDraft, mode: DecisionMode): DecisionSettings | null => {
  if (mode === "jev") return null;
  const credentialId = draft.credentialId.trim();
  const model = draft.model.trim();
  const visionModel = draft.visionModel.trim() || null;
  const endpoint = mode === "custom" ? draft.endpoint.trim() : "";
  if (!credentialId || !decisionModelIdValid(model) || (visionModel !== null && !decisionModelIdValid(visionModel)))
    return null;
  return { credentialId, model, visionModel, ...(endpoint ? { endpoint } : {}) };
};
