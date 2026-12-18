import type { Credential, EndpointCheck } from "@agenteschat/client";
import { useAddCredential, useEndpointModels, useProbeEndpoint, useSetEndpointModels } from "@agenteschat/client";
import {
  attachmentLabel,
  attachmentValue,
  CHECK_VIEW,
  CUSTOM_PROVIDER,
  checksInOrder,
  draftOfEndpoint,
  ENDPOINT_ATTACHMENTS,
  ENDPOINT_SEARCH_FROM,
  type EndpointDraft,
  emptyEndpointDraft,
  endpointAddressLooksValid,
  endpointBaseExample,
  endpointModelsOf,
  endpointReady,
  modelSummary,
  modelsShown,
  modelUnpricedInDraft,
  pendingAttachments,
  withChecks,
  withEndpointAddress,
  withListedModels,
  withoutModel,
  withTypedModel,
} from "@agenteschat/client/lib/endpoints";
import {
  AffixInput,
  Button,
  Dialog,
  DialogBody,
  DialogFooter,
  Field,
  FormActions,
  FormStack,
  Icon,
  Input,
  Locked,
  SearchField,
  SettingNote,
  SettingRow,
  SettingRows,
} from "@agenteschat/ui";
import { type ReactNode, useContext, useEffect, useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { EndpointModelPage } from "./EndpointModelPage";
import { finallyDo } from "./settle";
import { SignInHostContext } from "./sign-in-host";

/**
 * "Outro provedor" (ADR 0146): a workspace's own OpenAI- or Anthropic-compatible endpoint. The admin names it, picks
 * its API, types its address and key, fetches its models (or types their ids), chooses which agents may use and their
 * prices, then saves: the server runs one test call per model and the results show here. With `credential`, it
 * changes a saved endpoint's models and prices (its address and key stay). With `onCancel` it fills a dialog, its
 * body and footer; without, it is a block of a panel whose action comes up under it once there's something to save,
 * like the panel's own Salvar chave. `onDone` gets the key with its models' tests just run. With `from`, a new one
 * starts filled in as that saved one (its key typed again).
 */
export function EndpointForm({
  orgId,
  credential,
  from,
  lead,
  model,
  onModel,
  onCancel,
  onDone,
}: {
  orgId: string;
  credential?: Credential;
  from?: Credential;
  /** The form's first field, owned by the caller (the provider's select): locked and laid out with the rest. */
  lead?: ReactNode;
  /**
   * The model opened on its own page, when the caller is a dialog that shows its name and its way back in its head
   * (`EndpointModelsDialog`). Without them the form keeps the page and draws its own head with Back.
   */
  model?: string | null;
  onModel?: (id: string | null) => void;
  onCancel?: () => void;
  /** Its button stays busy while what it returns runs (the caller putting the key on an agent). */
  onDone: (saved: Credential) => void | Promise<void>;
}) {
  const { t, i18n } = useTranslation();
  const ids = useId();
  const [draft, setDraft] = useState<EndpointDraft>(() => {
    const seed = credential ?? from;
    return seed?.endpoint ? draftOfEndpoint(seed.label, seed.endpoint) : emptyEndpointDraft();
  });
  const [typed, setTyped] = useState("");
  const [typedWrong, setTypedWrong] = useState(false);
  const typedBox = useRef<HTMLInputElement>(null);
  const [saved, setSaved] = useState<{ cred: Credential; checks: EndpointCheck[] } | null>(null);
  const [closing, setClosing] = useState(false);
  const [query, setQuery] = useState("");
  const [ownModel, setOwnModel] = useState<string | null>(null);
  const controlled = onModel !== undefined;
  const openModel = controlled ? (model ?? null) : ownModel;
  const open = (id: string | null) => (controlled ? onModel(id) : setOwnModel(id));
  const listBox = useRef<HTMLFieldSetElement>(null);
  const came = useRef<string | null>(null);
  // Back from a model's page, the keyboard lands on the row it came from, or on the field that adds one when that
  // model was removed with its page.
  const pageBox = useRef<HTMLFieldSetElement>(null);
  useEffect(() => {
    if (openModel === null && came.current !== null) {
      const id = came.current;
      const row = [...(listBox.current?.querySelectorAll<HTMLElement>(".ac-setrow__opener") ?? [])].find(
        (r) => r.textContent === id,
      );
      (row ?? typedBox.current)?.focus();
    }
    // Opened from a row far down a long list, the page starts at its top with the keyboard on it.
    if (openModel !== null) {
      pageBox.current?.focus({ preventScroll: true });
      pageBox.current?.scrollIntoView?.({ block: "start" });
    }
    came.current = openModel;
  }, [openModel]);
  const [pinned, setPinned] = useState<ReadonlySet<string>>(new Set());
  const search = (next: string) => {
    setPinned(new Set(draft.models.filter((m) => m.on).map((m) => m.id)));
    setQuery(next);
  };
  const searching = draft.models.length > ENDPOINT_SEARCH_FROM;
  const shown = searching ? modelsShown(draft.models, query, pinned) : draft.models;
  const host = useContext(SignInHostContext);
  const list = useEndpointModels(orgId, host?.agents);
  const add = useAddCredential(orgId, false, host?.agents);
  const change = useSetEndpointModels(orgId);
  const probe = useProbeEndpoint(orgId);
  const testAttachments = (credentialId: string, models: string[], force?: true) =>
    probe.mutate(
      { credentialId, models, ...(force ? { force } : {}) },
      {
        onSuccess: (result) =>
          setSaved((current) => {
            const endpoint = current?.cred.endpoint;
            if (!current || !endpoint || !result.models.length) return current;
            return { ...current, cred: { ...current.cred, endpoint: { ...endpoint, models: result.models } } };
          }),
      },
    );
  const editing = credential !== undefined;
  const set = (patch: Partial<EndpointDraft>) => setDraft((d) => ({ ...d, ...patch }));
  const setModel = (id: string, patch: Partial<EndpointDraft["models"][number]>) =>
    setDraft((d) => ({ ...d, models: d.models.map((m) => (m.id === id ? { ...m, ...patch } : m)) }));
  const addTyped = () => {
    const next = withTypedModel(draft, typed);
    setTypedWrong(next === null);
    if (!next) return;
    setDraft(next);
    setTyped("");
    // The + turns off with the field empty: the keyboard stays in the form.
    typedBox.current?.focus();
  };
  /** A model typed by hand goes with its open row: the keyboard goes back to the field it was typed in. */
  const remove = (id: string) => {
    setDraft((d) => withoutModel(d, id));
    if (openModel === id) open(null);
    typedBox.current?.focus();
  };
  const [listedNew, setListedNew] = useState(0);
  const fetchModels = () => {
    const input = credential
      ? { credentialId: credential.id }
      : {
          baseURL: draft.baseURL.trim(),
          apiKey: draft.apiKey.trim() || undefined,
        };
    list.mutate(input, {
      onSuccess: (r) => {
        setListedNew(
          credential && !r.error ? r.models.filter((m) => !draft.models.some((old) => old.id === m.id)).length : 0,
        );
        setDraft((d) =>
          credential || d.baseURL.trim() === input.baseURL
            ? {
                ...withListedModels(d, r.models),
                baseURL: r.baseURL,
                listingStyle: r.listingStyle ?? d.listingStyle,
              }
            : d,
        );
      },
    });
  };
  const showResults = (cred: Credential, checks: EndpointCheck[]) => {
    const checked = withChecks(cred, checks);
    // The results are the form's own screen: a dialog that shows a model's page has its title back.
    open(null);
    setSaved({ cred: checked, checks });
    const models = checked.endpoint?.models.filter((m) => pendingAttachments(m).length).map((m) => m.id);
    if (models?.length) testAttachments(cred.id, models);
  };
  const save = () => {
    const models = endpointModelsOf(draft);
    if (!models) return;
    if (editing && credential) {
      change.mutate(
        { credentialId: credential.id, models, listingStyle: draft.listingStyle },
        {
          onSuccess: (r) =>
            showResults(
              {
                ...credential,
                ...(credential.endpoint
                  ? {
                      endpoint: {
                        ...credential.endpoint,
                        ...(draft.listingStyle ? { listingStyle: draft.listingStyle } : {}),
                        models: r.models,
                      },
                    }
                  : {}),
              },
              r.checks,
            ),
        },
      );
      return;
    }
    add.mutate(
      {
        provider: CUSTOM_PROVIDER,
        label: draft.name.trim(),
        apiKey: draft.apiKey.trim(),
        endpoint: {
          style: draft.style,
          ...(draft.listingStyle ? { listingStyle: draft.listingStyle } : {}),
          baseURL: draft.baseURL.trim(),
          models,
        },
      },
      { onSuccess: ({ checks, ...cred }) => showResults(cred, checks ?? []) },
    );
  };
  const saving = add.isPending || change.isPending;
  const locked = saving || list.isPending;
  const resultModels = saved?.cred.endpoint?.models ?? [];
  const current = openModel === null ? undefined : draft.models.find((m) => m.id === openModel);
  const ready = editing ? endpointModelsOf(draft) !== null : endpointReady(draft);
  const unpriced = draft.models.some((m) => m.on && modelUnpricedInDraft(m));

  const Body = onCancel ? DialogBody : FormStack;
  const Foot = onCancel ? DialogFooter : FormActions;

  if (saved) {
    const testingModels = new Set(probe.isPending ? probe.variables.models : []);
    return (
      <>
        <Body>
          {saved.cred.reused && (
            <SettingNote icon="check" live>
              {t("settings.keyResaved")}
            </SettingNote>
          )}
          <b>{t("endpoint.results")}</b>
          <ul className="ac-iconlist endpoint-checks">
            {checksInOrder(draft, saved.checks).map((c) => {
              const view = CHECK_VIEW[c.check];
              return (
                <li key={c.model} className="ac-iconline">
                  <Icon name={view.tone === "ok" ? "check" : "alert"} size={14} />
                  <span>
                    <b>{c.model}</b> · {t(view.key, { error: c.error ?? "" })}
                  </span>
                </li>
              );
            })}
          </ul>
          <div className="endpoint-attachments">
            {resultModels.map((model) => {
              const testing = probe.isPending && testingModels.has(model.id);
              const pending = new Set(testing ? pendingAttachments(model, probe.variables.force) : []);
              return (
                <SettingRow
                  key={model.id}
                  title={model.id}
                  fit
                  sub={
                    <span aria-live="polite">
                      {ENDPOINT_ATTACHMENTS.map(
                        (field) =>
                          `${t(`endpoint.capabilities.${field}`)} · ${t(
                            pending.has(field)
                              ? "endpoint.capabilities.testing"
                              : attachmentLabel(attachmentValue(model, field)),
                          )}`,
                      ).join(" · ")}
                    </span>
                  }
                >
                  <Button
                    size="sm"
                    disabled={probe.isPending || pendingAttachments(model, true).length === 0}
                    onClick={() => testAttachments(saved.cred.id, [model.id], true)}
                  >
                    {t("endpoint.capabilities.retest")}
                  </Button>
                </SettingRow>
              );
            })}
          </div>
          {probe.isError && <SettingNote icon="alert">{t("endpoint.capabilities.failed")}</SettingNote>}
        </Body>
        <Foot className="ai-endpoint__foot">
          <Button
            loading={closing}
            disabled={closing}
            onClick={async () => {
              setClosing(true);
              await finallyDo(
                () => onDone(saved.cred),
                () => setClosing(false),
              );
            }}
          >
            {t("endpoint.done")}
          </Button>
        </Foot>
      </>
    );
  }

  return (
    <>
      <Locked when={locked}>
        <Body>
          {current ? (
            <>
              {!controlled && (
                <div className="endpoint-page__head">
                  <Button
                    variant="ghost"
                    size="sm"
                    iconOnly
                    icon="chevronLeft"
                    aria-label={t("common.back")}
                    onClick={() => open(null)}
                  />
                  <b>{current.id}</b>
                </div>
              )}
              <EndpointModelPage
                pageRef={pageBox}
                model={current}
                style={draft.style}
                ids={ids}
                onChange={(patch) => setModel(current.id, patch)}
                {...(current.typed ? { onRemove: () => remove(current.id) } : {})}
              />
            </>
          ) : (
            <>
              {lead}
              {!editing && (
                <>
                  <Field label={t("endpoint.name")} id={`${ids}-name`}>
                    <Input
                      value={draft.name}
                      maxLength={80}
                      placeholder={t("endpoint.namePlaceholder")}
                      onChange={(e) => set({ name: e.target.value })}
                    />
                  </Field>
                  <Field
                    label={t("endpoint.address")}
                    id={`${ids}-url`}
                    example={t("endpoint.addressHelp", { example: endpointBaseExample(draft.style) })}
                  >
                    <Input
                      value={draft.baseURL}
                      inputMode="url"
                      autoComplete="off"
                      spellCheck={false}
                      placeholder={endpointBaseExample(draft.style)}
                      onChange={(e) => setDraft((d) => withEndpointAddress(d, e.target.value))}
                    />
                  </Field>
                  <Field
                    label={t("endpoint.key")}
                    id={`${ids}-key`}
                    hint={{ name: t("common.about", { label: t("endpoint.key") }), text: t("endpoint.keyHelp") }}
                  >
                    <Input
                      type="password"
                      autoComplete="off"
                      spellCheck={false}
                      value={draft.apiKey}
                      onChange={(e) => set({ apiKey: e.target.value })}
                    />
                  </Field>
                </>
              )}
              {(list.data?.error || list.error) && (
                <SettingNote icon="alert">
                  {t("endpoint.listFailed", { error: list.data?.error ?? list.error?.message ?? "" })}
                </SettingNote>
              )}
              {/* Fetching from the provider is the way in, so it heads the list. Typing an id is the fallback under it. */}
              <fieldset ref={listBox} className="endpoint-models" aria-labelledby={`${ids}-choose`}>
                <div className="ac-field__label-row">
                  <span className="ac-field__label" id={`${ids}-choose`}>
                    {t("endpoint.choose")}
                  </span>
                  <Button
                    variant="link"
                    loading={list.isPending}
                    disabled={locked || (!editing && !endpointAddressLooksValid(draft.baseURL))}
                    onClick={fetchModels}
                  >
                    {t("endpoint.fetch")}
                  </Button>
                </div>
                {listedNew > 0 && (
                  <p className="small muted" role="status">
                    {t("endpoint.listedNew", { count: listedNew })}
                  </p>
                )}
                {searching && (
                  <SearchField
                    aria-label={t("endpoint.search")}
                    placeholder={t("endpoint.search")}
                    value={query}
                    onChange={(e) => search(e.target.value)}
                    onClear={() => search("")}
                    clearLabel={t("filters.clearSearch")}
                  />
                )}
                {searching && shown.length === 0 && (
                  <SettingNote icon="search">{t("endpoint.noMatch", { query: query.trim() })}</SettingNote>
                )}
                <SettingRows inset>
                  {shown.map((m) => (
                    <SettingRow
                      key={m.id}
                      title={m.id}
                      sub={modelSummary(m, t, i18n.language)}
                      pick={{
                        checked: m.on,
                        onChange: (on) => setModel(m.id, { on }),
                        label: m.id,
                      }}
                      onOpen={() => {
                        setModel(m.id, { on: true });
                        open(m.id);
                      }}
                    />
                  ))}
                </SettingRows>
              </fieldset>
              <Field
                label={t("endpoint.addModel")}
                id={`${ids}-typed`}
                error={typedWrong ? t("endpoint.modelInvalid") : undefined}
              >
                <AffixInput
                  ref={typedBox}
                  value={typed}
                  spellCheck={false}
                  autoComplete="off"
                  placeholder={t("endpoint.modelPlaceholder")}
                  invalid={typedWrong}
                  action={
                    <Button
                      variant="ghost"
                      size="sm"
                      iconOnly
                      icon="plus"
                      aria-label={t("endpoint.add")}
                      disabled={!typed.trim()}
                      onClick={addTyped}
                    />
                  }
                  onChange={(e) => {
                    setTyped(e.target.value);
                    setTypedWrong(false);
                  }}
                  onKeyDown={(e) => {
                    if (e.key !== "Enter") return;
                    e.preventDefault();
                    addTyped();
                  }}
                />
              </Field>

              {unpriced && <SettingNote icon="info">{t("endpoint.unpriced")}</SettingNote>}
            </>
          )}
        </Body>
      </Locked>
      {(onCancel || ready || saving) && (
        <Foot className="ai-endpoint__foot" note={saving ? t("endpoint.testing") : undefined}>
          {onCancel && (
            <Button onClick={onCancel} disabled={saving}>
              {t("common.cancel")}
            </Button>
          )}
          <Button variant="primary" loading={saving} disabled={!ready || locked} onClick={save}>
            {t(editing ? "endpoint.saveModels" : "endpoint.save")}
          </Button>
        </Foot>
      )}
    </>
  );
}

/**
 * A saved endpoint's models in a dialog of their own: the list, then each model on its own page in the same dialog,
 * its name for the title, the endpoint's under it, ‹ and Esc going back to the list, as an account's pages do in the
 * AI hub.
 */
export function EndpointModelsDialog({
  open,
  orgId,
  credential,
  onCancel,
  onDone,
}: {
  open: boolean;
  orgId: string;
  credential: Credential;
  onCancel: () => void;
  onDone: (saved: Credential) => void | Promise<void>;
}) {
  const { t } = useTranslation();
  const [model, setModel] = useState<string | null>(null);
  useEffect(() => {
    if (!open) setModel(null);
  }, [open]);
  const name = t("endpoint.modelsTitle", { name: credential.label });
  return (
    <Dialog
      open={open}
      onOpenChange={(o) => !o && onCancel()}
      title={model ?? name}
      subtitle={model ? name : undefined}
      leading={
        model ? (
          <Button
            variant="ghost"
            size="sm"
            iconOnly
            icon="chevronLeft"
            aria-label={t("common.back")}
            onClick={() => setModel(null)}
          />
        ) : undefined
      }
      onEscapeKeyDown={(e) => {
        if (model === null) return;
        e.preventDefault();
        setModel(null);
      }}
      closeLabel={t("common.close")}
    >
      {open && (
        <EndpointForm
          orgId={orgId}
          credential={credential}
          model={model}
          onModel={setModel}
          onCancel={onCancel}
          onDone={onDone}
        />
      )}
    </Dialog>
  );
}
