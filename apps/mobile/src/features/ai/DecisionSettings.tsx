import type { Credential, DecisionSettingsView } from "@agenteschat/client";
import {
  useCredentials,
  useDecisionSettings,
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
import { joinSentences } from "@agenteschat/client/lib/format";
import { can } from "@agenteschat/client/lib/permissions";
import type { TFunction } from "i18next";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { StyleSheet, TextInput, View } from "react-native";
import { useOrg } from "@/providers/org";
import {
  Button,
  fieldText,
  GroupedField,
  GroupedHeader,
  GroupedList,
  GroupedRow,
  ProviderLogo,
  Segmented,
  Text,
  useTheme,
} from "@/ui";
import { confirmAction } from "../settings/parts";
import { pickOne } from "../shared/PickerSheet";
import { Note } from "./parts";

type Mode = "jev" | "openrouter" | "custom";
const OR_MODELS = ["typesafe/jev-1.14", "jaredpalmer/kev-4b"];
const errorTextOf = (t: TFunction, error: unknown): string =>
  errorCode(error) === "decision_endpoint_unsupported" ? t("jev.decision.error.endpoint") : errorText(t, error);
const modelsOf = (credential: Credential | undefined) => (credential?.endpoint?.models ?? []).map((m) => m.id);

export function DecisionSettingsCard() {
  const { org, orgId } = useOrg();
  const allowed = can(org, "manage_credentials");
  const view = useDecisionSettings(orgId, allowed);
  const credentials = useCredentials(orgId, allowed);
  if (!allowed || !view.isSuccess || !credentials.isSuccess) return null;
  return <DecisionForm orgId={orgId} view={view.data} credentials={credentials.data} />;
}

function DecisionForm({
  orgId,
  view,
  credentials,
}: {
  orgId: string;
  view: DecisionSettingsView;
  credentials: readonly Credential[];
}) {
  const { t } = useTranslation();
  const { colors: c } = useTheme();
  const save = useSaveDecisionSettings(orgId);
  const reset = useResetDecisionSettings(orgId);
  const settings = view.settings;
  const eligible = decisionCredentials(credentials);
  const savedMode = decisionModeOf(settings, credentials) ?? (settings ? "custom" : "jev");
  const [mode, setMode] = useState<Mode>(savedMode);
  const [draft, setDraft] = useState(() => ({
    credentialId: settings?.credentialId ?? "",
    model: settings?.model ?? (savedMode === "openrouter" ? OR_MODELS[0] : ""),
    visionModel: settings?.visionModel ?? "",
    endpoint: settings?.endpoint ?? "",
  }));
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const busy = save.isPending || reset.isPending;
  const modeCredentials = eligible.filter((cred) => cred.provider === mode);
  const credential = eligible.find((cred) => cred.id === draft.credentialId);
  const draftGone = Boolean(draft.credentialId && !credential);
  const effectiveEndpoint = mode === "custom" ? (decisionEndpointOf(credential, draft.endpoint) ?? "") : "";
  const inputValue = mode === "jev" ? null : decisionInputOf({ ...draft }, mode);
  const ready = Boolean(inputValue && credential);
  const input = [fieldText("callout"), styles.input, { color: c.ink }];
  const edit = (next: Partial<typeof draft>) => {
    setSaved(false);
    setDraft((all) => ({ ...all, ...next }));
  };
  const askCredential = async () => {
    if (busy) return;
    const picked = await pickOne({
      title: t("jev.decision.account"),
      options: modeCredentials.map((cred) => ({
        key: cred.id,
        label: cred.label,
        leading: { kind: "node" as const, node: <ProviderLogo id={cred.provider} size="sm" /> },
      })),
      value: draft.credentialId,
    });
    const next = eligible.find((cred) => cred.id === picked);
    if (!next) return;
    const models = modelsOf(next);
    edit(
      next.provider === "custom"
        ? {
            credentialId: next.id,
            model: models.includes(draft.model) ? draft.model : (models[0] ?? ""),
            visionModel: models.includes(draft.visionModel) ? draft.visionModel : (models[0] ?? ""),
            endpoint: "",
          }
        : { credentialId: next.id },
    );
  };
  const chooseMode = (next: Mode) => {
    if (next === mode || busy) return;
    setError(null);
    setSaved(false);
    if (next !== "jev") {
      setMode(next);
      if (!draft.credentialId) {
        const match = eligible.find((cred) => cred.provider === next);
        const models = modelsOf(match);
        edit({ credentialId: match?.id ?? "", model: models[0] ?? "", visionModel: models[0] ?? "" });
      }
      return;
    }
    if (!settings) return setMode("jev");
    confirmAction({
      title: t("jev.decision.reset.title"),
      text: t("jev.decision.reset.text"),
      action: t("jev.decision.reset.confirm"),
      cancel: t("common.cancel"),
      onConfirm: () =>
        reset.mutate(undefined, { onSuccess: () => setMode("jev"), onError: (e) => setError(errorTextOf(t, e)) }),
    });
  };
  const submit = () => {
    if (!inputValue || !ready) return;
    setError(null);
    setSaved(false);
    save.mutate(inputValue, { onSuccess: () => setSaved(true), onError: (e) => setError(errorTextOf(t, e)) });
  };
  const invalid =
    mode !== "jev" &&
    ((draft.model.trim() !== "" && !decisionModelIdValid(draft.model)) ||
      (draft.visionModel.trim() !== "" && !decisionModelIdValid(draft.visionModel)));

  return (
    <View style={styles.section}>
      <Segmented
        wide
        value={mode}
        onChange={(next) => chooseMode(next as Mode)}
        items={[
          { key: "jev", label: t("jev.decision.jevTypeSafe") },
          { key: "openrouter", label: "OpenRouter" },
          { key: "custom", label: t("jev.decision.custom") },
        ]}
      />
      <Text variant="small" tone="muted">
        {t("jev.decision.about")}
      </Text>
      {mode === "jev" ? (
        <GroupedList>
          <GroupedRow
            leading={<ProviderLogo id="typesafe" size="sm" />}
            label={t("jev.decision.jevTypeSafe")}
            sub={t("jev.decision.jevMobile")}
            subLines={0}
          />
        </GroupedList>
      ) : (
        <>
          {error && (
            <Note icon="x" live>
              {error}
            </Note>
          )}
          {saved && (
            <Note icon="check" live>
              {t("jev.decision.saved")}
            </Note>
          )}
          <GroupedList>
            <GroupedRow
              label={t("jev.decision.account")}
              value={
                credential?.label ??
                (draft.credentialId
                  ? (credentials.find((cred) => cred.id === draft.credentialId)?.label ??
                    t("jev.decision.unknownAccount"))
                  : t("jev.decision.chooseAccount"))
              }
              chevron
              disabled={busy}
              onPress={() => void askCredential()}
            />
          </GroupedList>
          {draftGone && (
            <Note icon="x" live>
              {t("jev.decision.accountGone")}
            </Note>
          )}
          {modeCredentials.length === 0 && !draftGone && (
            <Note icon="info">
              {joinSentences(
                t,
                t(mode === "openrouter" ? "jev.decision.noOpenRouter" : "jev.decision.noCustom"),
                t("jev.decision.addInKeys"),
              )}
            </Note>
          )}
          <GroupedList>
            <GroupedField label={t("jev.decision.model")}>
              <TextInput
                value={draft.model}
                onChangeText={(model) => edit({ model })}
                autoCapitalize="none"
                autoCorrect={false}
                spellCheck={false}
                editable={!busy}
                maxLength={200}
                placeholder={t("jev.decision.modelPlaceholder")}
                placeholderTextColor={c.faint}
                accessibilityLabel={t("jev.decision.model")}
                style={input}
              />
            </GroupedField>
            <GroupedField
              label={t("jev.decision.visionLabel")}
              hint={{
                name: t("common.about", { label: t("jev.decision.visionLabel") }),
                text: t("jev.decision.visionHelp"),
              }}
            >
              <TextInput
                value={draft.visionModel}
                onChangeText={(visionModel) => edit({ visionModel })}
                autoCapitalize="none"
                autoCorrect={false}
                spellCheck={false}
                editable={!busy}
                maxLength={200}
                placeholder={t("jev.decision.visionPlaceholder")}
                placeholderTextColor={c.faint}
                accessibilityLabel={t("jev.decision.visionLabel")}
                style={input}
              />
            </GroupedField>
          </GroupedList>
          {mode === "custom" && effectiveEndpoint && (
            <>
              <GroupedHeader>{t("jev.decision.requestsTo")}</GroupedHeader>
              <Text variant="small" tone="muted" selectable>
                {effectiveEndpoint}
              </Text>
            </>
          )}
          {invalid && (
            <Text variant="small" tone="danger" accessibilityLiveRegion="polite">
              {t("jev.decision.modelInvalid")}
            </Text>
          )}
          <Button
            variant="primary"
            wide
            label={save.isPending ? t("jev.decision.testing") : t("jev.decision.save")}
            loading={save.isPending}
            disabled={!ready || busy}
            onPress={submit}
          />
        </>
      )}
      {mode === "jev" && error && (
        <Note icon="x" live>
          {error}
        </Note>
      )}
      {mode === "jev" && saved && (
        <Note icon="check" live>
          {t("jev.decision.saved")}
        </Note>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  section: { gap: 12, marginTop: 20 },
  input: { flex: 1, paddingVertical: 12, paddingHorizontal: 0 },
});
