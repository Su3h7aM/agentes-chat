import type { AiRouting, Credential, DecisionSettingsView, JevKey } from "@agenteschat/client";
import {
  useCredentials,
  useDecisionSettings,
  useJevKey,
  useResetDecisionSettings,
  useSaveDecisionSettings,
} from "@agenteschat/client";
import {
  decisionCredentials,
  decisionEndpointOf,
  decisionInputOf,
  decisionModelIdValid,
  decisionModeOf,
} from "@agenteschat/client/lib/decisions";
import { errorCode, errorText } from "@agenteschat/client/lib/errors";
import { can } from "@agenteschat/client/lib/permissions";
import {
  Button,
  Field,
  FormActions,
  Input,
  Locked,
  ProviderLogo,
  Segmented,
  Select,
  type SelectOption,
  SettingNote,
} from "@agenteschat/ui";
import type { TFunction } from "i18next";
import type { ReactNode } from "react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { useOrg } from "@/components/org-context";
import { JevCard } from "./Jev";

type Mode = "jev" | "openrouter" | "custom";
const OR_MODELS = [
  { value: "typesafe/jev-1.14", label: "Jev 1.14" },
  { value: "jaredpalmer/kev-4b", label: "Kev 4B" },
] as const;
const errorTextOf = (t: TFunction, error: unknown): string =>
  errorCode(error) === "decision_endpoint_unsupported" ? t("jev.decision.error.endpoint") : errorText(t, error);
const modelsOf = (credential: Credential | undefined): SelectOption[] =>
  (credential?.endpoint?.models ?? []).map((m) => ({
    value: m.id,
    label: m.label ?? m.id,
    description: m.label ? m.id : undefined,
  }));

export function DecisionModels(_props: { routing?: AiRouting["by"] }) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const allowed = can(org, "manage_credentials");
  const view = useDecisionSettings(org.id, allowed);
  const credentials = useCredentials(org.id, allowed);
  const jev = useJevKey();
  if (!allowed) return null;
  if (!view.isSuccess || !credentials.isSuccess || jev.isPending)
    return <p className="small muted">{t("common.loading")}</p>;
  return <DecisionForm view={view.data} credentials={credentials.data} jev={jev.data ?? null} orgId={org.id} />;
}

function DecisionForm({
  view,
  credentials,
  jev,
  orgId,
}: {
  view: DecisionSettingsView;
  credentials: readonly Credential[];
  jev: JevKey | null;
  orgId: string;
}) {
  const { t } = useTranslation();
  const save = useSaveDecisionSettings(orgId);
  const reset = useResetDecisionSettings(orgId);
  const settings = view.settings;
  const eligible = decisionCredentials(credentials);
  const savedMode: Mode = decisionModeOf(settings, credentials) ?? (settings ? "custom" : "jev");
  const first = eligible.find((c) => c.id === settings?.credentialId) ?? eligible.find((c) => c.provider === savedMode);
  const [mode, setMode] = useState<Mode>(savedMode);
  const [draft, setDraft] = useState(() => {
    const models = modelsOf(first).map((m) => m.value);
    const fallback = savedMode === "openrouter" ? OR_MODELS[0].value : (models[0] ?? "");
    return {
      credentialId: first?.id ?? "",
      model: settings?.model ?? fallback,
      visionModel: settings?.visionModel ?? fallback,
      endpoint: settings?.endpoint ?? "",
    };
  });
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const busy = save.isPending || reset.isPending;
  const draftCredential = eligible.find((c) => c.id === draft.credentialId);
  const draftGone = Boolean(draft.credentialId && !draftCredential);
  const modeCredentials = eligible.filter((c) => c.provider === mode);
  const endpointPreview = mode === "custom" ? (decisionEndpointOf(draftCredential, draft.endpoint) ?? "") : "";
  const input = mode === "jev" ? null : decisionInputOf({ ...draft }, mode);
  const ready = Boolean(input && draftCredential);
  const edit = (next: Partial<typeof draft>) => {
    setSaved(false);
    setDraft((all) => ({ ...all, ...next }));
  };
  const chooseCredential = (id: string) => {
    const cred = eligible.find((c) => c.id === id);
    if (!cred) return;
    if (cred.provider === "openrouter") return edit({ credentialId: id });
    const models = modelsOf(cred).map((m) => m.value);
    edit({
      credentialId: id,
      model: models.includes(draft.model) ? draft.model : (models[0] ?? ""),
      visionModel: models.includes(draft.visionModel) ? draft.visionModel : (models[0] ?? ""),
      endpoint: "",
    });
  };
  const chooseMode = (next: Mode) => {
    if (next === mode || busy) return;
    setError(null);
    setSaved(false);
    if (next !== "jev") {
      setMode(next);
      if (!draft.credentialId) {
        const match = eligible.find((c) => c.provider === next);
        const models = modelsOf(match).map((m) => m.value);
        const fallback = models[0] ?? OR_MODELS[0].value;
        edit({ credentialId: match?.id ?? "", model: fallback, visionModel: fallback });
      }
      return;
    }
    if (!settings) return setMode("jev");
    reset.mutate(undefined, { onSuccess: () => setMode("jev"), onError: (e) => setError(errorTextOf(t, e)) });
  };
  const submit = () => {
    if (!input || !ready) return;
    setError(null);
    setSaved(false);
    save.mutate(input, { onSuccess: () => setSaved(true), onError: (e) => setError(errorTextOf(t, e)) });
  };
  const note = (icon: "alert" | "check" | "info", text: ReactNode, live = false) => (
    <SettingNote icon={icon} live={live}>
      {text}
    </SettingNote>
  );

  return (
    <div className="jev-decision">
      <Segmented<Mode>
        label={t("jev.decision.provider")}
        value={mode}
        disabled={busy}
        onValueChange={chooseMode}
        options={[
          { value: "jev", label: t("jev.decision.jevTypeSafe") },
          { value: "openrouter", label: "OpenRouter" },
          { value: "custom", label: t("jev.decision.custom") },
        ]}
      />
      <p className="who-line">{t("jev.decision.about")}</p>
      {mode === "jev" ? (
        jev ? (
          <JevCard />
        ) : (
          note("info", t("jev.decision.jevManaged"))
        )
      ) : (
        <>
          {error && note("alert", error, true)}
          {saved && note("check", t("jev.decision.saved"), true)}
          {mode === "custom" && endpointPreview && (
            <div className="jev-decision__endpoint">
              <span className="small muted">{t("jev.decision.requestsTo")}</span>
              <code className="ac-inlinecode jev__id">{endpointPreview}</code>
            </div>
          )}
          {modeCredentials.length === 0 &&
            !draftGone &&
            note(
              "info",
              <>
                {t(mode === "openrouter" ? "jev.decision.noOpenRouter" : "jev.decision.noCustom")}{" "}
                <a className="ac-link" href="#sec-ai-accounts">
                  {t("aiHub.accounts")}
                </a>
                .
              </>,
            )}
          <Locked when={busy}>
            <div className="jev-decision__fields">
              <Field label={t("jev.decision.account")} id="decision-account">
                <Select
                  value={draft.credentialId}
                  onValueChange={chooseCredential}
                  options={credentialOptions(credentials, modeCredentials, draft.credentialId, t)}
                  placeholder={t("jev.decision.chooseAccount")}
                  aria-label={t("jev.decision.account")}
                  disabled={busy}
                />
              </Field>
              {draftGone && note("alert", t("jev.decision.accountGone"), true)}
              <Field
                label={t("jev.decision.model")}
                id="decision-model"
                error={
                  draft.model.trim() !== "" && !decisionModelIdValid(draft.model)
                    ? t("jev.decision.modelInvalid")
                    : undefined
                }
              >
                <Input
                  id="decision-model"
                  aria-label={t("jev.decision.model")}
                  value={draft.model}
                  onChange={(e) => edit({ model: e.target.value })}
                  maxLength={200}
                  autoComplete="off"
                  spellCheck={false}
                  placeholder={t("jev.decision.modelPlaceholder")}
                  disabled={busy}
                />
              </Field>
              <Field
                label={t("jev.decision.visionLabel")}
                id="decision-vision"
                hint={{
                  name: t("common.about", { label: t("jev.decision.visionLabel") }),
                  text: t("jev.decision.visionHelp"),
                }}
                error={
                  draft.visionModel.trim() !== "" && !decisionModelIdValid(draft.visionModel)
                    ? t("jev.decision.modelInvalid")
                    : undefined
                }
              >
                <Input
                  id="decision-vision"
                  aria-label={t("jev.decision.visionLabel")}
                  value={draft.visionModel}
                  onChange={(e) => edit({ visionModel: e.target.value })}
                  maxLength={200}
                  autoComplete="off"
                  spellCheck={false}
                  placeholder={t("jev.decision.visionPlaceholder")}
                  disabled={busy}
                />
              </Field>
            </div>
          </Locked>
          <FormActions note={save.isPending ? t("jev.decision.testing") : undefined}>
            <Button variant="primary" loading={save.isPending} disabled={!ready || busy} onClick={submit}>
              {t("jev.decision.save")}
            </Button>
          </FormActions>
        </>
      )}
      {mode === "jev" && error && note("alert", error, true)}
      {mode === "jev" && saved && note("check", t("jev.decision.saved"), true)}
    </div>
  );
}

function credentialOptions(
  all: readonly Credential[],
  live: readonly Credential[],
  selected: string,
  t: TFunction,
): SelectOption[] {
  const options: SelectOption[] = live.map((cred) => ({
    value: cred.id,
    label: cred.label,
    leading: <ProviderLogo id={cred.provider} size="sm" />,
  }));
  if (selected && !live.some((cred) => cred.id === selected)) {
    const known = all.find((cred) => cred.id === selected);
    options.unshift({
      value: selected,
      label: known?.label ?? t("jev.decision.unknownAccount"),
      description: t("jev.decision.unavailableOption"),
      leading: <ProviderLogo id={known?.provider ?? "custom"} size="sm" off />,
    });
  }
  return options;
}
