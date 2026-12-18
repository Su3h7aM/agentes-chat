import {
  attachmentLabel,
  discoveredNumber,
  ENDPOINT_API_LABELS,
  ENDPOINT_ATTACHMENTS,
  ENDPOINT_EFFORTS,
  ENDPOINT_LIMITS,
  ENDPOINT_PRICES,
  type EndpointDraft,
  type EndpointModelDraft,
  editNumber,
  limitReadable,
  modelEfforts,
  numberFieldLabel,
  parseLimit,
  parsePrice,
  setModelEfforts,
} from "@agenteschat/client/lib/endpoints";
import { AffixInput, Button, CheckboxPill, Field, Section, Segmented, Select } from "@agenteschat/ui";
import type { Ref } from "react";
import { useTranslation } from "react-i18next";

/**
 * One model of "Outro provedor" opened (ADR 0146): its API, limits, prices, reasoning effort and attachments as the
 * app's settings sections, a field each with its unit at its end. What the endpoint found shows in the field until it
 * is typed over, and "Manual · Use discovered value" puts it back. The list's page opens it; its way back is the
 * dialog's (or, in a panel, the form's own head).
 */
export function EndpointModelPage({
  model: m,
  style,
  ids,
  pageRef,
  onChange,
  onRemove,
}: {
  model: EndpointModelDraft;
  style: EndpointDraft["style"];
  ids: string;
  /** The page's box, which the form focuses and scrolls to the top as the page opens. */
  pageRef?: Ref<HTMLFieldSetElement>;
  onChange: (patch: Partial<EndpointModelDraft>) => void;
  /** A model typed by hand and absent from the provider's list is the one kind that can be removed. */
  onRemove?: () => void;
}) {
  const { t, i18n } = useTranslation();
  const setManual = (manual: EndpointModelDraft["manual"]) => onChange({ manual });
  const reset = (label: string, onReset: () => void) => (
    <Button variant="link" aria-label={`${label} · ${t("endpoint.capabilities.reset")}`} onClick={onReset}>
      {t("endpoint.capabilities.manual")} · {t("endpoint.capabilities.reset")}
    </Button>
  );
  return (
    <fieldset ref={pageRef} tabIndex={-1} aria-label={m.id} className="endpoint-page">
      <Section title={t("endpoint.capabilities.api")}>
        <Select
          aria-label={`${m.id} · ${t("endpoint.capabilities.api")}`}
          value={m.manual?.api ?? "auto"}
          options={[
            {
              value: "auto",
              label: `${t("endpoint.capabilities.automatic")} · ${m.discovered?.api ? ENDPOINT_API_LABELS[m.discovered.api.value] : t("endpoint.capabilities.apiFallback", { api: ENDPOINT_API_LABELS[style === "anthropic" ? "messages" : "chat"] })}`,
            },
            ...Object.entries(ENDPOINT_API_LABELS).map(([value, label]) => ({ value, label })),
          ]}
          onValueChange={(value) =>
            setManual({ ...m.manual, api: value === "auto" ? undefined : (value as keyof typeof ENDPOINT_API_LABELS) })
          }
        />
      </Section>
      {[ENDPOINT_LIMITS, ENDPOINT_PRICES].map((fields, index) => (
        <Section key={fields[0]} title={t(index === 0 ? "endpoint.modelLimits" : "endpoint.modelPrices")}>
          <div className="endpoint-page__fields">
            {fields.map((field) => {
              const limit = index === 0;
              const manual = m.manual?.[field];
              const auto = discoveredNumber(m, field);
              const invalid = manual !== undefined && (limit ? parseLimit(manual) : parsePrice(manual)) === null;
              const label = t(numberFieldLabel(field));
              const readable = limit
                ? limitReadable(m, field as (typeof ENDPOINT_LIMITS)[number], t, i18n.language)
                : undefined;
              return (
                <Field
                  key={field}
                  label={label}
                  id={`${ids}-${m.id}-${field}`}
                  example={readable}
                  error={
                    invalid ? t(limit ? "endpoint.capabilities.invalidLimit" : "endpoint.priceInvalid") : undefined
                  }
                  labelAside={
                    manual === undefined
                      ? undefined
                      : reset(label, () => setManual({ ...m.manual, [field]: undefined }))
                  }
                >
                  <AffixInput
                    value={manual ?? auto ?? ""}
                    inputMode={limit ? "numeric" : "decimal"}
                    placeholder={t("endpoint.capabilities.unknown")}
                    suffix={t(limit ? "endpoint.unitTokens" : "endpoint.unitPerMillion")}
                    aria-label={
                      field === "input" || field === "output"
                        ? t(field === "input" ? "endpoint.priceIn" : "endpoint.priceOut", { model: m.id })
                        : `${m.id} · ${label}`
                    }
                    onChange={(e) => setManual(editNumber(m, field, e.target.value))}
                  />
                </Field>
              );
            })}
          </div>
        </Section>
      ))}
      <Section
        title={t("endpoint.capabilities.effort")}
        info={{ name: t("endpoint.capabilities.effort"), text: t("endpoint.capabilities.effortHint") }}
        action={
          m.manual?.efforts === undefined
            ? undefined
            : reset(t("endpoint.capabilities.effort"), () => setManual(setModelEfforts(m, []).manual))
        }
      >
        <Field label={<span className="ac-visually-hidden">{t("endpoint.capabilities.effort")}</span>} group>
          <div className="newag__pills">
            {ENDPOINT_EFFORTS.map((level) => {
              const selected = modelEfforts(m) ?? [];
              return (
                <CheckboxPill
                  key={level}
                  id={`${ids}-${m.id}-effort-${level}`}
                  checked={selected.includes(level)}
                  onCheckedChange={(on) =>
                    setManual(
                      setModelEfforts(m, on ? [...selected, level] : selected.filter((x) => x !== level)).manual,
                    )
                  }
                >
                  {t(`agentPage.work.brain.efforts.${level}`)}
                </CheckboxPill>
              );
            })}
          </div>
          {m.manual?.efforts === undefined && (
            <span className="ac-field__example">
              {modelEfforts(m) === undefined
                ? t("endpoint.capabilities.effortEmpty")
                : t("endpoint.capabilities.effortFound", {
                    levels: modelEfforts(m)
                      ?.map((level) => t(`agentPage.work.brain.efforts.${level}`))
                      .join(", "),
                  })}
            </span>
          )}
        </Field>
      </Section>
      <Section title={t("endpoint.modelAttachments")}>
        <div className="endpoint-page__fields endpoint-page__fields--stack">
          {ENDPOINT_ATTACHMENTS.map((field) => {
            const auto = m.discovered?.[field]?.value;
            const manual = m.manual?.[field];
            const label = t(`endpoint.capabilities.${field}`);
            return (
              <Field key={field} label={label} group>
                <Segmented
                  label={`${m.id} · ${label}`}
                  value={manual === undefined ? "auto" : String(manual)}
                  options={[
                    { value: "auto", label: t("endpoint.capabilities.automatic") },
                    { value: "true", label: t("endpoint.capabilities.yes") },
                    { value: "false", label: t("endpoint.capabilities.no") },
                  ]}
                  onValueChange={(value) =>
                    setManual({ ...m.manual, [field]: value === "auto" ? undefined : value === "true" })
                  }
                />
                <span className="ac-field__example">
                  {t(manual === undefined ? attachmentLabel(auto) : "endpoint.capabilities.manual")}
                </span>
              </Field>
            );
          })}
        </div>
      </Section>
      {onRemove && (
        <Button variant="danger" size="sm" className="endpoint-page__remove" onClick={onRemove}>
          {t("common.removeName", { name: m.id })}
        </Button>
      )}
    </fieldset>
  );
}
