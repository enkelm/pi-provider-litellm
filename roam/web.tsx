import { Button, CodeSnippet, Collapsible, CopyButton, Notice, Stack, Text } from "@earendil-works/elanor-react";
import { type Context, defineFacet, type InputOf, type MessageData, Translations } from "@earendil-works/pi-roam/v1";
import { type AttemptId, flowOf } from "@earendil-works/pi-roam/v1/auth";
import type { HeaderShown, KeyProblem, LoginSourceInfo } from "@earendil-works/pi-roam/v1/providers";
import {
  ErrorLine,
  InputRow,
  KeyIcon,
  LinkIcon,
  type MakeProps,
  NeurologyIcon,
  PickRow,
  RefreshIcon,
  RowHeading,
  RowList,
  RowNote,
  RowSheet,
  SwitchRow,
  type ThingSettingsProps,
  thingPage,
  useAction,
  useHeld,
  useMe,
  useMessages,
  useMessageText,
  useWatch,
  ValueRow,
} from "@earendil-works/pi-roam/v1/web";
import { SignInForm } from "@earendil-works/pi-roam/v1/web/auth";
import { ModelsRefreshedRow, ModelsRow, PromptCacheSettings } from "@earendil-works/pi-roam/v1/web/providers";
import { useEffect, useState } from "react";
import { isConfigReference } from "./config-value.ts";
import { LiteLLMProvider, type LiteLLMProviderId } from "./contract.ts";
import { messages } from "./messages.ts";
import { hostOfLiteLLMUrl, LiteLLMKeys } from "./own.ts";
import styles from "./web.module.css";

const LITELLM_FLOW = flowOf(LiteLLMProvider);
const STATUS_READ = ["info", "source", "problem"] as const;
const SETTINGS_READ = [
  "info",
  "models",
  "modelsRefreshedAt",
  "promptCache",
  "source",
  "discoverySource",
  "typedCount",
] as const;
const NOTHING_READ = [] as const;

type KeyMode = "sign-in" | "ref";

function LiteLLMMake({ onState, blocked, prefill }: MakeProps<InputOf<typeof LiteLLMProvider>>) {
  const { t } = useMessages(messages);
  const me = useMe();
  const owner = me?.kind === "person" && me.owner;
  const [address, setAddress] = useState(prefill?.baseUrl ?? "");
  const [allowInsecureHttp, setAllowInsecureHttp] = useState(prefill?.allowInsecureHttp ?? false);
  const [mode, setMode] = useState<KeyMode>("sign-in");
  const [attempt, setAttempt] = useState<AttemptId | undefined>(undefined);
  const [keyRef, setKeyRef] = useState("");
  const host = hostOfLiteLLMUrl(address, allowInsecureHttp);

  useEffect(() => {
    if (host === undefined) {
      onState({ kind: "missing", line: t("checkAddress") });
      return;
    }
    if (mode === "ref" && owner) {
      const trimmed = keyRef.trim();
      if (!isConfigReference(trimmed)) {
        onState({ kind: "missing", line: t("invalidKeyRef") });
        return;
      }
      onState({
        kind: "ready",
        input: { baseUrl: address.trim(), allowInsecureHttp, keyValue: trimmed },
        name: host,
      });
      return;
    }
    if (attempt === undefined) {
      onState({ kind: "missing", line: t("finishSignIn") });
      return;
    }
    onState({
      kind: "ready",
      input: { baseUrl: address.trim(), allowInsecureHttp, attempt },
      name: host,
    });
  }, [address, allowInsecureHttp, attempt, host, keyRef, mode, onState, owner, t]);

  return (
    <div data-litellm-make={blocked ? "blocked" : ""} inert={blocked}>
      <RowList>
        <InputRow
          data={{ "data-litellm-make-address": "" }}
          label={t("address")}
          onChange={setAddress}
          placeholder={t("addressPlaceholder")}
          value={address}
        />
        <SwitchRow
          checked={allowInsecureHttp}
          data={{ "data-litellm-make-insecure": "" }}
          label={t("allowInsecureHttp")}
          onChange={setAllowInsecureHttp}
        />
        {owner ? (
          <PickRow
            data={{ "data-litellm-make-key-mode": mode }}
            label={t("key")}
            onPick={(value) => setMode(value as KeyMode)}
            options={[
              { value: "sign-in", label: t("keyModeSignIn") },
              { value: "ref", label: t("keyModeRef") },
            ]}
            presentation="dropdown"
            value={mode}
          />
        ) : null}
        {owner && mode === "ref" ? (
          <InputRow
            data={{ "data-litellm-make-key-ref": "" }}
            label={t("keyRefLabel")}
            onChange={setKeyRef}
            placeholder={t("keyRefPlaceholder")}
            value={keyRef}
          />
        ) : null}
      </RowList>
      {owner && mode === "ref" ? (
        <RowNote>{t("keyRefHint")}</RowNote>
      ) : (
        <SignInForm
          flow={LITELLM_FLOW}
          name={t("providerTitle")}
          onDone={setAttempt}
          onUndone={() => setAttempt(undefined)}
          press="choices"
        />
      )}
    </div>
  );
}

function problemMessage(problem: KeyProblem): MessageData {
  const varsText = problem.variables.map((v) => `$${v}`).join(", ");
  if (problem.in === "key") {
    if (problem.kind === "missing") return messages.message("problemMissingKey", varsText);
    if (problem.kind === "stopped") return messages.message("problemStoppedKey");
    return messages.message("problemFailedKey");
  }
  const header = problem.header ?? "";
  if (problem.kind === "missing") return messages.message("problemMissingHeader", header, varsText);
  if (problem.kind === "stopped") return messages.message("problemStoppedHeader", header);
  return messages.message("problemFailedHeader", header);
}

function LiteLLMStatus({ held }: ThingSettingsProps<typeof LiteLLMProvider, typeof STATUS_READ>) {
  const { t } = useMessages(messages);
  const text = useMessageText();
  const { info, source, problem } = held.data;
  const line =
    info.status === "signInAgain"
      ? t("signInNeeded")
      : source.kind === "config-value"
        ? t("signedInRef")
        : t("signedInApiKey");
  return (
    <Stack gap="xxSmall">
      <Text data-litellm-status={info.status}>
        <span className={styles.dot} data-ok={info.status === "signedIn" ? "" : undefined} />
        {line}
      </Text>
      {problem === null ? null : (
        <Text className={styles.error} data-litellm-problem={problem.kind}>
          {text(problemMessage(problem))}
        </Text>
      )}
    </Stack>
  );
}

function SourceText({ source }: { readonly source: LoginSourceInfo }) {
  const { t } = useMessages(messages);
  switch (source.kind) {
    case "stored":
      return t("keyStored");
    case "none":
      return t("keyNone");
    case "config-value":
      return source.command ? t("fromCommand") : t("fromVariables", source.variables.map((v) => `$${v}`).join(", "));
  }
}

function OwnerKeySheet({ provider, onClose }: { readonly provider: LiteLLMProviderId; readonly onClose: () => void }) {
  const { t } = useMessages(messages);
  const hold = useHeld(LiteLLMKeys, {}, NOTHING_READ);
  const keys = hold.kind === "ready" ? hold.held.plain : undefined;
  const reading = useAction();
  const saving = useAction();
  const [loaded, setLoaded] = useState<{ key?: string; headers: Record<string, string> } | undefined>();
  const [keyDraft, setKeyDraft] = useState("");
  const [newHeaderName, setNewHeaderName] = useState("");
  const [newHeaderVal, setNewHeaderVal] = useState("");

  useEffect(() => {
    if (keys === undefined) return;
    let active = true;
    void reading
      .overlap((ctx) => keys.values({ provider }, ctx))
      .then((res) => {
        if (active && res.kind === "done") {
          setLoaded(res.value);
          setKeyDraft(res.value.key ?? "");
        }
      });
    return () => {
      active = false;
    };
  }, [keys, provider, reading.overlap]);

  const reload = async () => {
    if (keys === undefined) return;
    const res = await reading.run((ctx) => keys.values({ provider }, ctx));
    if (res.kind === "done") {
      setLoaded(res.value);
      setKeyDraft(res.value.key ?? "");
    }
  };

  return (
    <RowSheet Icon={KeyIcon} line={null} onClose={onClose} title={t("key")}>
      {() => (
        <Stack align="stretch" gap="small">
          <RowNote>{t("keyRefHint")}</RowNote>
          {keys === undefined || (loaded === undefined && reading.pending) ? (
            <RowNote>{t("loading")}</RowNote>
          ) : loaded === undefined ? null : (
            <>
              <RowList>
                <InputRow
                  label={t("keyRefLabel")}
                  onChange={setKeyDraft}
                  placeholder={t("keyRefPlaceholder")}
                  value={keyDraft}
                />
              </RowList>
              <Stack direction="row" gap="small">
                <Button
                  disabled={saving.pending || keyDraft.trim() === "" || keyDraft.trim() === (loaded.key ?? "")}
                  onClick={() =>
                    void saving.run(async (ctx) => {
                      await keys.setKey({ provider, value: keyDraft.trim() }, ctx);
                      await reload();
                    })
                  }
                >
                  {t("save")}
                </Button>
                {loaded.key !== undefined ? (
                  <Button
                    disabled={saving.pending}
                    hierarchy="secondary"
                    onClick={() =>
                      void saving.run(async (ctx) => {
                        await keys.setKey({ provider, value: null }, ctx);
                        await reload();
                      })
                    }
                  >
                    {t("clear")}
                  </Button>
                ) : null}
              </Stack>
              <RowHeading>{t("secretHeadersHeading")}</RowHeading>
              <RowNote>{t("ownerSecretHeaderHint")}</RowNote>
              {Object.entries(loaded.headers).length > 0 ? (
                <RowList>
                  {Object.entries(loaded.headers).map(([name, val]) => (
                    <ValueRow
                      key={name}
                      label={name}
                      onChoose={() =>
                        void saving.run(async (ctx) => {
                          await keys.setHeader({ provider, name, value: null }, ctx);
                          await reload();
                        })
                      }
                      value={`${val} (${t("headerRemove")})`}
                    />
                  ))}
                </RowList>
              ) : null}
              <RowList>
                <InputRow
                  label={t("headerName")}
                  onChange={setNewHeaderName}
                  placeholder="X-Custom-Auth"
                  value={newHeaderName}
                />
                <InputRow
                  label={t("headerValue")}
                  onChange={setNewHeaderVal}
                  placeholder="$HEADER_SECRET or !cmd"
                  value={newHeaderVal}
                />
              </RowList>
              <Button
                disabled={saving.pending || newHeaderName.trim() === "" || newHeaderVal.trim() === ""}
                hierarchy="secondary"
                onClick={() =>
                  void saving.run(async (ctx) => {
                    await keys.setHeader({ provider, name: newHeaderName.trim(), value: newHeaderVal.trim() }, ctx);
                    setNewHeaderName("");
                    setNewHeaderVal("");
                    await reload();
                  })
                }
              >
                {t("headerAdd")}
              </Button>
            </>
          )}
          <ErrorLine text={reading.error ?? saving.error} />
        </Stack>
      )}
    </RowSheet>
  );
}

function AddressSheet({
  baseUrl,
  allowInsecureHttp,
  onSave,
  onClose,
}: {
  readonly baseUrl: string;
  readonly allowInsecureHttp: boolean;
  readonly onSave: (nextUrl: string, nextInsecure: boolean, ctx: Context) => Promise<void>;
  readonly onClose: () => void;
}) {
  const { t } = useMessages(messages);
  const [urlDraft, setUrlDraft] = useState(baseUrl);
  const [insecureDraft, setInsecureDraft] = useState(allowInsecureHttp);
  const saving = useAction();
  const valid = hostOfLiteLLMUrl(urlDraft, insecureDraft) !== undefined;
  const dirty = urlDraft.trim() !== baseUrl || insecureDraft !== allowInsecureHttp;

  return (
    <RowSheet Icon={LinkIcon} line={null} onClose={onClose} title={t("address")}>
      {() => (
        <Stack align="stretch" gap="small">
          <RowList>
            <InputRow
              label={t("address")}
              onChange={setUrlDraft}
              placeholder={t("addressPlaceholder")}
              value={urlDraft}
            />
            <SwitchRow checked={insecureDraft} label={t("allowInsecureHttp")} onChange={setInsecureDraft} />
          </RowList>
          <RowNote>{t("allowInsecureHttpNote")}</RowNote>
          <Button
            disabled={saving.pending || !valid || !dirty}
            onClick={() =>
              void saving.run(async (ctx) => {
                await onSave(urlDraft.trim(), insecureDraft, ctx);
                onClose();
              })
            }
          >
            {t("save")}
          </Button>
          <ErrorLine text={saving.error} />
        </Stack>
      )}
    </RowSheet>
  );
}

function HeadersSheet({
  headers,
  onSet,
  onClose,
}: {
  readonly headers: readonly HeaderShown[];
  readonly onSet: (name: string, value: string | null, ctx: Context) => Promise<void>;
  readonly onClose: () => void;
}) {
  const { t } = useMessages(messages);
  const [name, setName] = useState("");
  const [value, setValue] = useState("");
  const saving = useAction();
  const plainHeaders = headers.filter((h): h is Extract<HeaderShown, { kind: "plain" }> => h.kind === "plain");

  return (
    <RowSheet Icon={LinkIcon} line={null} onClose={onClose} title={t("headers")}>
      {() => (
        <Stack align="stretch" gap="small">
          <RowNote>{t("headerHint")}</RowNote>
          {plainHeaders.length > 0 ? (
            <RowList>
              {plainHeaders.map((h) => (
                <ValueRow
                  key={h.name}
                  label={h.name}
                  onChoose={() => void saving.run((ctx) => onSet(h.name, null, ctx))}
                  value={`${h.value} (${t("headerRemove")})`}
                />
              ))}
            </RowList>
          ) : null}
          <RowList>
            <InputRow label={t("headerName")} onChange={setName} placeholder="X-LiteLLM-Team" value={name} />
            <InputRow label={t("headerValue")} onChange={setValue} placeholder="platform" value={value} />
          </RowList>
          <Button
            disabled={saving.pending || name.trim() === "" || value === ""}
            onClick={() =>
              void saving.run(async (ctx) => {
                await onSet(name.trim(), value, ctx);
                setName("");
                setValue("");
              })
            }
          >
            {t("headerAdd")}
          </Button>
          <ErrorLine text={saving.error} />
        </Stack>
      )}
    </RowSheet>
  );
}

function LiteLLMSettings({ thing, held, readOnly }: ThingSettingsProps<typeof LiteLLMProvider, typeof SETTINGS_READ>) {
  const { t } = useMessages(messages);
  const text = useMessageText();
  const me = useMe();
  const owner = me?.kind === "person" && me.owner;
  const { info, models, modelsRefreshedAt, promptCache, source, discoverySource, typedCount } = held.data;

  const baseUrl = useWatch(held.can.configure?.baseUrl);
  const allowInsecureHttp = useWatch(held.can.configure?.allowInsecureHttp);
  const headers = useWatch(held.can.configure?.headers);
  const revision = useWatch(held.can.configure?.revision);

  const manage = readOnly ? undefined : held.can.manage;
  const configure = readOnly ? undefined : held.can.configure;
  const refresh = modelsRefreshedAt.kind === "none" ? undefined : manage?.refreshModels;
  const refreshing = useAction(manage);
  const signingIn = useAction(held);

  const signIn = (() => {
    if (readOnly) return undefined;
    if (configure?.signInAt !== undefined) {
      if (revision === undefined) return undefined;
      const rev = revision;
      return {
        revision: rev,
        run: (attempt: AttemptId, ctx: Context) => configure.signInAt({ attempt, revision: rev }, ctx),
      };
    }
    if (manage?.signInAgain !== undefined) {
      return {
        revision: "",
        run: (attempt: AttemptId, ctx: Context) => manage.signInAgain({ attempt }, ctx),
      };
    }
    return undefined;
  })();

  const [addressOpen, setAddressOpen] = useState(false);
  const [keyOpen, setKeyOpen] = useState(false);
  const [headersOpen, setHeadersOpen] = useState(false);

  const extraModelsSummary =
    typedCount.image > 0 || typedCount.classifier > 0
      ? t("discoverySummary", typedCount.image, typedCount.classifier)
      : "";

  return (
    <div className={styles.settings} data-litellm-settings="">
      <RowList>
        <ModelsRow models={models.rows} providerName={info.providerName} />
        <ModelsRefreshedRow
          refresh={
            refresh === undefined
              ? undefined
              : { run: () => void refreshing.run((ctx) => refresh({}, ctx)), pending: refreshing.pending }
          }
          refreshedAt={modelsRefreshedAt}
        />
        {discoverySource !== null ? <ValueRow label={t("discoverySource")} value={discoverySource} /> : null}
      </RowList>
      {extraModelsSummary !== "" ? <RowNote>{extraModelsSummary}</RowNote> : null}
      <ErrorLine text={refreshing.error} />
      {info.catalog.kind === "failed" ? (
        <Notice.Root defaultOpen live={false} semantic="negative">
          <Notice.Icon />
          <Notice.Title>{text(info.catalog.message)}</Notice.Title>
          {info.catalog.details === "" ? null : (
            <Notice.Detail>
              <Collapsible.Root>
                <Collapsible.Trigger data-litellm-catalog-problem="">{t("details")}</Collapsible.Trigger>
                <Collapsible.Panel>
                  <Stack align="start" gap="xxSmall">
                    <CodeSnippet>{info.catalog.details}</CodeSnippet>
                    <CopyButton aria-label={t("details")} copiedLabel={t("copied")} value={info.catalog.details} />
                  </Stack>
                </Collapsible.Panel>
              </Collapsible.Root>
            </Notice.Detail>
          )}
        </Notice.Root>
      ) : null}

      {signIn === undefined ? null : (
        <div className={styles.again} data-litellm-sign-in-again="">
          <SignInForm
            flow={LITELLM_FLOW}
            Icon={RefreshIcon}
            key={signIn.revision}
            label={t("signInAgain")}
            name={info.providerName}
            onDone={(attempt) => void signingIn.run((ctx) => signIn.run(attempt, ctx))}
            press="row"
          />
          <ErrorLine text={signingIn.error} />
        </div>
      )}

      <PromptCacheSettings promptCache={promptCache} provider={thing} set={manage?.setPromptCache} />

      {held.can.configure !== undefined || owner ? (
        <>
          <RowHeading>{t("connectionHeading")}</RowHeading>
          <RowList>
            {baseUrl !== undefined ? (
              <ValueRow
                data={{ "data-litellm-address": "" }}
                label={t("address")}
                onChoose={configure === undefined ? undefined : () => setAddressOpen(true)}
                value={baseUrl}
              />
            ) : null}
            <ValueRow
              data={{ "data-litellm-key": source.kind }}
              label={t("key")}
              onChoose={!readOnly && owner ? () => setKeyOpen(true) : undefined}
              value={<SourceText source={source} />}
            />
            {headers !== undefined ? (
              <ValueRow
                data={{ "data-litellm-headers": "" }}
                label={t("headers")}
                onChoose={configure === undefined ? undefined : () => setHeadersOpen(true)}
                value={t("headersCount", headers.length)}
              />
            ) : null}
          </RowList>
        </>
      ) : null}

      {addressOpen && configure !== undefined && baseUrl !== undefined && allowInsecureHttp !== undefined ? (
        <AddressSheet
          allowInsecureHttp={allowInsecureHttp}
          baseUrl={baseUrl}
          onClose={() => setAddressOpen(false)}
          onSave={async (nextUrl, nextInsecure, ctx) => {
            await configure.setConnection({ baseUrl: nextUrl, allowInsecureHttp: nextInsecure }, ctx);
          }}
        />
      ) : null}
      {keyOpen && owner ? <OwnerKeySheet onClose={() => setKeyOpen(false)} provider={thing} /> : null}
      {headersOpen && configure !== undefined && headers !== undefined ? (
        <HeadersSheet
          headers={headers}
          onClose={() => setHeadersOpen(false)}
          onSet={async (name, value, ctx) => {
            await configure.setHeader({ name, value }, ctx);
          }}
        />
      ) : null}
    </div>
  );
}

export default defineFacet((_host, self) => {
  thingPage(self, LiteLLMProvider, {
    title: messages.message("providerTitle"),
    icon: NeurologyIcon,
    views: [],
    configuration: true,
    make: { component: LiteLLMMake },
    status: { component: LiteLLMStatus, read: STATUS_READ },
    settings: { component: LiteLLMSettings, read: SETTINGS_READ },
  });
  self.contribute(Translations, messages.translations);
});
