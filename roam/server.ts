import { homedir } from "node:os";
import {
  type Api,
  BACKGROUND_CONTEXT,
  bool,
  type Context,
  type Ctx,
  callerKeyOf,
  defineFacet,
  type EpochMs,
  type FacetHost,
  forbidden,
  invalid,
  type JsonValue,
  type Model,
  method,
  nul,
  obj,
  type PiRoamPrincipal,
  PluginError,
  type Reference,
  Translations,
  withAbortSignal,
} from "@earendil-works/pi-roam/v1";
import { flowOf } from "@earendil-works/pi-roam/v1/auth";
import {
  BUILT_IN_PROVIDERS,
  DEFAULT_PROMPT_CACHE,
  type HeaderShown,
  type KeyProblem,
  type LoginSourceInfo,
  type ModelProviderInfo,
  type ModelsRefreshedAt,
  type PromptCache,
  type RequestAuth,
} from "@earendil-works/pi-roam/v1/providers";
import { admitOwner, loadProvider, OwnerAccess, thingServer } from "@earendil-works/pi-roam/v1/server";
import { type CredentialFlow, CredentialFlows, saveSignInCredential } from "@earendil-works/pi-roam/v1/server/auth";
import {
  CheckSchedule,
  type ModelDefinitionSource,
  ModelDefinitions,
  ModelRows,
  modelDefinition,
  modelInfo,
  modelRows,
  typedModelInfo,
} from "@earendil-works/pi-roam/v1/server/providers";
import { Secrets, withSecret } from "@earendil-works/pi-roam/v1/server/secrets";
import { type ProgramFailed, type ProgramTexts, runProgram } from "@earendil-works/pi-roam/v1/server/shell-env";
import { setBuiltinModelCatalog } from "../src/catalog.js";
import type { LiteLLMClassifierModel } from "../src/classifiers.js";
import { discoverModels } from "../src/discover-core.js";
import type { LiteLLMImageModel } from "../src/images.js";
import type { LiteLLMModel } from "../src/types.js";
import { isConfigReference, parseConfigValue, resolveTemplate, variablesOf } from "./config-value.ts";
import { LiteLLMProvider, LiteLLMProviderId } from "./contract.ts";
import { messages } from "./messages.ts";
import { proxyV1BaseUrl, resolveModelBaseUrl } from "./own.node.ts";
import {
  canonicalizeLiteLLMUrl,
  HEADER_NAME_PATTERN,
  isReservedHeaderName,
  LITELLM_PROVIDER_NAME,
  LITELLM_PROVIDER_TYPE,
  LiteLLMKeys,
  type RedactionSecrets,
  redacted,
  secretsOf,
  UNSENDABLE_HEADER_VALUE,
} from "./own.ts";
import { litellmPlugin } from "./plugin.ts";
import {
  fromModelInfo,
  fromTypedModelInfo,
  hasOwnerRefs,
  LiteLLMStore,
  type SecretHeaderRef,
  type StoredCatalog,
  type StoredModelInfo,
  type StoredProviderConfig,
  type StoredTypedModelInfo,
  serveStore,
  toEpochMs,
  toModelInfo,
  toRequestProblem,
  toTypedModelInfo,
} from "./store.ts";

const REFRESH_INTERVAL_MS = 4 * 60 * 60 * 1000;
const REFRESH_RETRY_MS = 15 * 60 * 1000;
const COMMAND_TIMEOUT_MS = 10_000;
const COMMAND_MAX_BYTES = 64 * 1024;
const DISCOVERY_TIMEOUT_MS = 15_000;
const HTTP_STATUS_PATTERN = /^\/[^\s]+\s+returned\s+(\d{3})\b/;

const COMMAND_TEXTS: ProgramTexts = {
  start: "litellm: key command could not start",
  long: "litellm: key command took too long",
  much: "litellm: key command printed too much",
  stopped: "litellm: key command was stopped",
};

function litellmError(code: string, message: ReturnType<typeof messages.message>, detail = ""): PluginError {
  return new PluginError(litellmPlugin.id(code), detail || code, { message });
}

class SafeDiscoveryError extends Error {
  readonly safeDetail: string;

  constructor(safeDetail: string) {
    super(safeDetail);
    this.name = "SafeDiscoveryError";
    this.safeDetail = safeDetail;
  }
}

// Per-provider FIFO queue (abort-aware) so concurrent authorize() calls never stampede `!command` executions.
class ProviderTurns {
  readonly #waiting = new Map<string, (() => void)[]>();

  run<T>(key: string, fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    if (signal?.aborted === true) return Promise.reject(signal.reason);
    return new Promise<T>((resolve, reject) => {
      const go = () => {
        signal?.removeEventListener("abort", abandon);
        fn()
          .then(resolve, reject)
          .finally(() => this.#next(key));
      };
      const abandon = () => {
        const queue = this.#waiting.get(key);
        const at = queue?.indexOf(go) ?? -1;
        if (at < 0) return;
        queue!.splice(at, 1);
        reject(signal!.reason);
      };
      const queue = this.#waiting.get(key);
      if (queue === undefined) {
        this.#waiting.set(key, []);
        go();
        return;
      }
      queue.push(go);
      signal?.addEventListener("abort", abandon, { once: true });
    });
  }

  #next(key: string): void {
    const queue = this.#waiting.get(key);
    const start = queue?.shift();
    if (start === undefined) this.#waiting.delete(key);
    else start();
  }
}

// Lazily loads Pi Roam's built-in pi-ai provider catalogs once on the server so
// `discoverModels` has full access to vendor pricing, limits, and serializer metadata.
let builtinCatalogReady: Promise<void> | undefined;
const builtinModelsByProvider = new Map<string, readonly Model<Api>[]>();
const builtinProviderIds = BUILT_IN_PROVIDERS.map((entry) => entry.providerType);

async function ensureBuiltinCatalogLoaded(): Promise<void> {
  if (builtinCatalogReady === undefined) {
    builtinCatalogReady = (async () => {
      await Promise.all(
        builtinProviderIds.map(async (id) => {
          try {
            const loaded = await loadProvider(id);
            if (loaded !== undefined) builtinModelsByProvider.set(id, loaded.getModels());
          } catch {
            // Individual provider load failures do not block LiteLLM discovery.
          }
        }),
      );
      setBuiltinModelCatalog({
        getProviders: () => builtinProviderIds,
        getModels: (provider) => builtinModelsByProvider.get(provider) ?? [],
      });
    })();
  }
  await builtinCatalogReady;
}

// Tracks login-shell variables followed by Pi Roam's shell-env plugin, with process.env fallback
// ONLY while a variable has not been delivered yet and is not explicitly stopped by shell-env.
class ShellVarCache {
  readonly #values = new Map<string, string | undefined>();
  readonly #notFollowed = new Set<string>();

  set(name: string, value: string | undefined): void {
    this.#notFollowed.delete(name);
    this.#values.set(name, value);
  }

  setNotFollowed(names: readonly string[]): void {
    this.#notFollowed.clear();
    for (const name of names) this.#notFollowed.add(name);
  }

  setTracked(names: readonly string[]): void {
    const tracked = new Set(names);
    for (const key of [...this.#values.keys()]) {
      if (!tracked.has(key)) this.#values.delete(key);
    }
  }

  isStopped(name: string): boolean {
    return this.#notFollowed.has(name);
  }

  get(name: string): string | undefined {
    if (this.#notFollowed.has(name)) return undefined;
    if (this.#values.has(name)) return this.#values.get(name);
    return process.env[name];
  }
}

async function runKeyCommand(
  command: string,
  signal: AbortSignal | undefined,
): Promise<{ kind: "value"; value: string } | { kind: "failed" } | { kind: "stopped" }> {
  if (command.trim() === "") return { kind: "failed" };
  const [file, args] =
    process.platform === "win32" ? ["cmd.exe", ["/d", "/s", "/c", command]] : ["/bin/sh", ["-c", command]];
  try {
    const output = await runProgram(file, args, {
      env: process.env,
      cwd: homedir(),
      timeoutMs: COMMAND_TIMEOUT_MS,
      maxBytes: COMMAND_MAX_BYTES,
      ...(signal === undefined ? {} : { signal }),
      texts: COMMAND_TEXTS,
    });
    if (output.code !== 0) return { kind: "failed" };
    const value = output.stdout.toString("utf8").trim();
    return value === "" ? { kind: "failed" } : { kind: "value", value };
  } catch (error) {
    const reason = (error as ProgramFailed | undefined)?.reason;
    return reason === "stopped" ? { kind: "stopped" } : { kind: "failed" };
  }
}

async function readSecretString(
  secrets: Reference<typeof Secrets>,
  provider: LiteLLMProviderId,
  token: string,
  ctx: Context,
): Promise<string | undefined> {
  try {
    return await withSecret(secrets, { thing: provider, token }, (bytes) => Buffer.from(bytes).toString("utf8"), ctx);
  } catch {
    return undefined;
  }
}

async function putSecretString(
  secrets: Reference<typeof Secrets>,
  provider: LiteLLMProviderId,
  value: string,
  ctx: Context,
): Promise<string> {
  const bytes = Buffer.from(value, "utf8");
  try {
    return await secrets.put({ thing: provider, value: bytes }, ctx);
  } finally {
    bytes.fill(0);
  }
}

async function resolveConfigRef(
  raw: string,
  where: "key" | "header",
  headerName: string | undefined,
  shellVars: ShellVarCache,
  signal: AbortSignal | undefined,
): Promise<{ kind: "ok"; value: string } | { kind: "problem"; problem: KeyProblem }> {
  const parsed = parseConfigValue(raw);
  if (parsed.kind === "command") {
    const result = await runKeyCommand(parsed.command, signal);
    if (result.kind === "value") return { kind: "ok", value: result.value };
    return {
      kind: "problem",
      problem: {
        in: where,
        ...(headerName === undefined ? {} : { header: headerName }),
        kind: result.kind === "stopped" ? "stopped" : "failed",
        variables: [],
      },
    };
  }
  const vars = variablesOf(parsed);
  const stopped = vars.filter((name) => shellVars.isStopped(name));
  if (stopped.length > 0) {
    return {
      kind: "problem",
      problem: {
        in: where,
        ...(headerName === undefined ? {} : { header: headerName }),
        kind: "stopped",
        variables: stopped,
      },
    };
  }
  const resolved = resolveTemplate(parsed.parts, (name) => shellVars.get(name));
  if (resolved.kind === "missing") {
    return {
      kind: "problem",
      problem: {
        in: where,
        ...(headerName === undefined ? {} : { header: headerName }),
        kind: "missing",
        variables: [...resolved.names],
      },
    };
  }
  return { kind: "ok", value: resolved.value };
}

function problemToError(problem: KeyProblem): PluginError {
  const varsText = problem.variables.map((v) => `$${v}`).join(", ");
  if (problem.in === "key") {
    if (problem.kind === "missing") {
      return litellmError("key-missing", messages.message("problemMissingKey", varsText));
    }
    if (problem.kind === "stopped") {
      return litellmError("key-stopped", messages.message("problemStoppedKey"));
    }
    return litellmError("key-failed", messages.message("problemFailedKey"));
  }
  const header = problem.header ?? "";
  if (problem.kind === "missing") {
    return litellmError("header-missing", messages.message("problemMissingHeader", header, varsText));
  }
  if (problem.kind === "stopped") {
    return litellmError("header-stopped", messages.message("problemStoppedHeader", header));
  }
  return litellmError("header-failed", messages.message("problemFailedHeader", header));
}

function parseStoredApiKey(raw: string): string | undefined {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (
      typeof parsed === "object" &&
      parsed !== null &&
      (parsed as { type?: unknown }).type === "api_key" &&
      typeof (parsed as { key?: unknown }).key === "string"
    ) {
      return (parsed as { key: string }).key;
    }
  } catch {
    // Fall back to undefined if stored secret is not a valid api_key envelope.
  }
  return undefined;
}

function validateHeaderName(name: string): string {
  const trimmed = name.trim();
  if (!HEADER_NAME_PATTERN.test(trimmed)) {
    throw invalid("args", "litellm: invalid header name", { message: messages.message("invalidHeaderName") });
  }
  if (isReservedHeaderName(trimmed)) {
    throw invalid("args", "litellm: reserved header name", { message: messages.message("reservedHeaderName") });
  }
  return trimmed;
}

function validatePlainHeaderValue(value: string): string {
  if (UNSENDABLE_HEADER_VALUE.test(value)) {
    throw invalid("args", "litellm: invalid header value", { message: messages.message("invalidHeaderValue") });
  }
  if (isConfigReference(value.trim())) {
    throw invalid("args", "litellm: plain header cannot contain $VAR or !command reference", {
      message: messages.message("plainHeaderNoRef"),
    });
  }
  return value;
}

function validateBaseUrl(baseUrl: string, allowInsecureHttp: boolean): string {
  try {
    return canonicalizeLiteLLMUrl(baseUrl, allowInsecureHttp);
  } catch {
    throw invalid("args", "litellm: invalid base URL", { message: messages.message("invalidBaseUrl") });
  }
}

function classifyDiscoveryError(error: unknown, secrets: RedactionSecrets | undefined): string {
  if (error instanceof SafeDiscoveryError) return error.safeDetail;
  const scrub = (text: string): string => redacted(text, secrets ?? { values: [], unsafe: false });
  if (error instanceof SyntaxError) return "Proxy returned invalid JSON";
  if (error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError")) {
    return "Discovery request timed out";
  }
  if (error instanceof PluginError) return scrub(error.message);
  if (error instanceof Error) {
    const statusMatch = HTTP_STATUS_PATTERN.exec(error.message);
    if (statusMatch !== null) return `Proxy returned HTTP ${statusMatch[1]}`;
    const causeMsg = error.cause instanceof Error ? error.cause.message : String(error.cause ?? "");
    if (/redirect/i.test(error.message) || /redirect/i.test(causeMsg)) {
      return "Discovery request was redirected";
    }
  }
  return "Could not reach the LiteLLM proxy";
}

function loginSourceOf(config: StoredProviderConfig): LoginSourceInfo {
  if (config.keyKind === "stored" && config.keyToken !== null) return { kind: "stored" };
  if (config.keyKind === "config-value" && config.keyToken !== null) {
    return {
      kind: "config-value",
      where: "app",
      variables: [...config.keyVariables],
      command: config.keyCommand,
    };
  }
  return { kind: "none" };
}

function headersShownOf(config: StoredProviderConfig): HeaderShown[] {
  const rows: HeaderShown[] = [];
  for (const name of Object.keys(config.plainHeaders)) {
    if (!Object.hasOwn(config.plainHeaders, name)) continue;
    const value = config.plainHeaders[name];
    if (value !== undefined) rows.push({ name, kind: "plain", value });
  }
  for (const name of Object.keys(config.secretHeaders)) {
    if (!Object.hasOwn(config.secretHeaders, name)) continue;
    const ref = config.secretHeaders[name];
    if (ref !== undefined) {
      rows.push({
        name,
        kind: "config-value",
        variables: [...ref.variables],
        command: ref.command,
      });
    }
  }
  return rows.sort((a, b) => a.name.localeCompare(b.name));
}

function hasUsableKey(config: StoredProviderConfig): boolean {
  return config.configured && config.keyKind !== "none" && config.keyToken !== null;
}

function litellmCredentialFlow(): CredentialFlow {
  return {
    flow: flowOf(LiteLLMProvider),
    methods: [{ method: "api_key", label: messages.message("providerKey") }],
    failures: "own",
    run: async (interaction) => {
      const key = await interaction.prompt({
        type: "secret",
        message: "LiteLLM API key",
      });
      const credential: JsonValue = { type: "api_key", key };
      return credential;
    },
  };
}

async function resolveProviderAuth(
  provider: LiteLLMProviderId,
  config: StoredProviderConfig,
  secrets: Reference<typeof Secrets>,
  store: Reference<typeof LiteLLMStore>,
  shellVars: ShellVarCache,
  ctx: Context,
): Promise<RequestAuth> {
  if (!hasUsableKey(config) || config.keyToken === null) {
    throw litellmError("not-signed-in", messages.message("notSignedIn"));
  }
  const secretText = await readSecretString(secrets, provider, config.keyToken, ctx);
  if (secretText === undefined) {
    throw litellmError("not-signed-in", messages.message("notSignedIn"));
  }

  let apiKey: string;
  let source: string;
  if (config.keyKind === "stored") {
    const parsed = parseStoredApiKey(secretText);
    if (parsed === undefined || parsed === "") {
      throw litellmError("not-signed-in", messages.message("notSignedIn"));
    }
    apiKey = parsed;
    source = "API key";
  } else {
    const resolved = await resolveConfigRef(secretText, "key", undefined, shellVars, ctx.abortSignal);
    if (resolved.kind === "problem") {
      await store.setProblem({ provider, problem: resolved.problem }, BACKGROUND_CONTEXT).catch(() => {});
      throw problemToError(resolved.problem);
    }
    apiKey = resolved.value;
    source = config.keyCommand ? "Command" : "Environment";
  }

  if (UNSENDABLE_HEADER_VALUE.test(apiKey)) {
    throw invalid("args", "litellm: API key contains an unsendable character");
  }

  const headers: Record<string, string> = {};
  for (const name of Object.keys(config.plainHeaders)) {
    if (!Object.hasOwn(config.plainHeaders, name)) continue;
    const value = config.plainHeaders[name];
    if (value !== undefined) headers[name] = value;
  }
  for (const name of Object.keys(config.secretHeaders)) {
    if (!Object.hasOwn(config.secretHeaders, name)) continue;
    const ref = config.secretHeaders[name];
    if (ref === undefined) continue;
    const rawHeader = await readSecretString(secrets, provider, ref.token, ctx);
    if (rawHeader === undefined) {
      const problem: KeyProblem = { in: "header", header: name, kind: "failed", variables: [] };
      await store.setProblem({ provider, problem }, BACKGROUND_CONTEXT).catch(() => {});
      throw problemToError(problem);
    }
    const resolved = await resolveConfigRef(rawHeader, "header", name, shellVars, ctx.abortSignal);
    if (resolved.kind === "problem") {
      await store.setProblem({ provider, problem: resolved.problem }, BACKGROUND_CONTEXT).catch(() => {});
      throw problemToError(resolved.problem);
    }
    if (UNSENDABLE_HEADER_VALUE.test(resolved.value)) {
      throw invalid("args", `litellm: resolved header ${name} contains an unsendable character`);
    }
    headers[name] = resolved.value;
  }

  await store.setProblem({ provider, problem: null }, BACKGROUND_CONTEXT).catch(() => {});

  return {
    auth: {
      apiKey,
      ...(Object.keys(headers).length > 0 ? { headers } : {}),
    },
    source,
  };
}

async function discoverAndSaveCatalog(
  provider: LiteLLMProviderId,
  config: StoredProviderConfig,
  secrets: Reference<typeof Secrets>,
  store: Reference<typeof LiteLLMStore>,
  shellVars: ShellVarCache,
  ctx: Context,
): Promise<StoredCatalog> {
  const auth = await resolveProviderAuth(provider, config, secrets, store, shellVars, ctx);
  const headers: Record<string, string> = {};
  if (auth.auth.headers !== undefined) {
    for (const k of Object.keys(auth.auth.headers)) {
      if (!Object.hasOwn(auth.auth.headers, k)) continue;
      const v = auth.auth.headers[k];
      if (typeof v === "string") headers[k] = v;
    }
  }
  const secretValues: Record<string, string> = {};
  for (const secretHeaderName of Object.keys(config.secretHeaders)) {
    if (!Object.hasOwn(config.secretHeaders, secretHeaderName)) continue;
    if (Object.hasOwn(headers, secretHeaderName)) {
      const value = headers[secretHeaderName];
      if (value !== undefined) secretValues[secretHeaderName] = value;
    }
  }
  const redactionSecrets = secretsOf({ apiKey: auth.auth.apiKey, headers: secretValues });

  await ensureBuiltinCatalogLoaded();
  const signal =
    ctx.abortSignal === undefined
      ? AbortSignal.timeout(DISCOVERY_TIMEOUT_MS)
      : AbortSignal.any([ctx.abortSignal, AbortSignal.timeout(DISCOVERY_TIMEOUT_MS)]);

  const noRedirectFetch: typeof fetch = (input, init) => fetch(input, { ...init, redirect: "error" });

  let result: Awaited<ReturnType<typeof discoverModels>>;
  try {
    result = await discoverModels(config.baseUrl, auth.auth.apiKey ?? "", {
      headers: Object.keys(headers).length > 0 ? headers : undefined,
      allowInsecureHttp: config.allowInsecureHttp,
      modelsDev: false,
      timeoutMs: DISCOVERY_TIMEOUT_MS,
      signal,
      fetch: noRedirectFetch,
    });
  } catch (error) {
    throw new SafeDiscoveryError(classifyDiscoveryError(error, redactionSecrets));
  }

  const chatInfos: StoredModelInfo[] = [];
  const typedInfos: StoredTypedModelInfo[] = [];
  const definitions: Record<string, JsonValue> = {};
  const chatIds = new Set<string>();

  for (const discovered of result.models) {
    const model: LiteLLMModel = {
      ...discovered,
      provider: LITELLM_PROVIDER_TYPE,
      baseUrl: resolveModelBaseUrl(config.baseUrl, discovered.api, config.allowInsecureHttp),
    };
    chatIds.add(model.id);
    chatInfos.push(fromModelInfo(modelInfo(model)));
    definitions[model.id] = modelDefinition(model);
  }

  const v1Url = proxyV1BaseUrl(config.baseUrl, config.allowInsecureHttp);
  for (const img of result.imageModels ?? []) {
    if (chatIds.has(img.id)) continue;
    const model: LiteLLMImageModel = { ...img, provider: LITELLM_PROVIDER_TYPE, baseUrl: v1Url };
    typedInfos.push(fromTypedModelInfo(typedModelInfo(model)));
    definitions[model.id] = modelDefinition(model);
  }

  for (const clf of result.classifierModels ?? []) {
    if (chatIds.has(clf.id) || Object.hasOwn(definitions, clf.id)) continue;
    const model: LiteLLMClassifierModel = { ...clf, provider: LITELLM_PROVIDER_TYPE, baseUrl: v1Url };
    typedInfos.push(fromTypedModelInfo(typedModelInfo(model)));
    definitions[model.id] = modelDefinition(model);
  }

  const stored: StoredCatalog = {
    chatInfos,
    typedInfos,
    definitionsJson: JSON.stringify(definitions),
    catalogError: null,
    discoverySource: result.source,
    refreshedAt: Date.now() as EpochMs,
  };
  await store.setCatalog({ provider, expectedRevision: config.revision, catalog: stored }, BACKGROUND_CONTEXT);
  return stored;
}

function personIdOf(caller: { readonly kind: string; readonly person?: unknown }): string {
  if (caller.kind !== "person" || typeof caller.person !== "string") {
    throw invalid("args", "litellm: a person must sign in");
  }
  return caller.person;
}

async function isOwner(
  caller: { readonly kind: string; readonly person?: unknown },
  ctx: Ctx<PiRoamPrincipal>,
): Promise<boolean> {
  if (caller.kind !== "person" || typeof caller.person !== "string") return false;
  return (await ctx.get(OwnerAccess, { callerKey: callerKeyOf({ kind: "person", person: caller.person as never }) }))
    .owner.value;
}

function serveKeysRemote(host: FacetHost<PiRoamPrincipal>): void {
  host.serve(
    LiteLLMKeys,
    (_params, _principal, _admitted, self) => {
      const store = self.get(LiteLLMStore, {});
      const secrets = self.get(Secrets, {});

      const rescheduleProvider = async (provider: LiteLLMProviderId, ctx: Ctx<PiRoamPrincipal>, dueNow: boolean) => {
        const offered = await ctx.get(LiteLLMModelsOffered, { provider });
        await offered.reschedule({ dueNow }, BACKGROUND_CONTEXT).catch(() => {});
      };

      const requireConfigured = async (provider: LiteLLMProviderId, ctx: Context): Promise<StoredProviderConfig> => {
        const config = await store.configs.get(provider, ctx);
        if (config === undefined || !config.configured) {
          throw invalid("args", `litellm: unknown provider ${provider}`);
        }
        return config;
      };

      return {
        values: async ({ provider }, ctx) => {
          const config = await requireConfigured(provider, ctx);
          let key: string | undefined;
          if (config.keyKind === "config-value" && config.keyToken !== null) {
            key = await readSecretString(secrets, provider, config.keyToken, ctx);
          }
          const headers: Record<string, string> = {};
          for (const name of Object.keys(config.secretHeaders)) {
            if (!Object.hasOwn(config.secretHeaders, name)) continue;
            const ref = config.secretHeaders[name];
            if (ref === undefined) continue;
            const raw = await readSecretString(secrets, provider, ref.token, ctx);
            if (raw !== undefined) headers[name] = raw;
          }
          return {
            ...(key === undefined ? {} : { key }),
            headers,
          };
        },
        setKey: async ({ provider, value }, ctx) => {
          await requireConfigured(provider, ctx);
          if (value === null) {
            const { displacedToken } = await store.setKeyRef({ provider, ref: null }, ctx);
            if (displacedToken !== null) {
              await secrets.remove({ thing: provider, token: displacedToken }, ctx).catch(() => {});
            }
            await rescheduleProvider(provider, ctx, false);
            return null;
          }
          const trimmed = value.trim();
          if (!isConfigReference(trimmed)) {
            throw invalid("args", "litellm: key reference must use $VAR or !command", {
              message: messages.message("invalidKeyRef"),
            });
          }
          const parsed = parseConfigValue(trimmed);
          const token = await putSecretString(secrets, provider, trimmed, ctx);
          let displacedToken: string | null;
          try {
            ({ displacedToken } = await store.setKeyRef(
              {
                provider,
                ref: {
                  token,
                  variables: variablesOf(parsed),
                  command: parsed.kind === "command",
                },
              },
              ctx,
            ));
          } catch (error) {
            await secrets.remove({ thing: provider, token }, BACKGROUND_CONTEXT).catch(() => {});
            throw error;
          }
          if (displacedToken !== null) {
            await secrets.remove({ thing: provider, token: displacedToken }, ctx).catch(() => {});
          }
          await rescheduleProvider(provider, ctx, true);
          return null;
        },
        setHeader: async ({ provider, name, value }, ctx) => {
          await requireConfigured(provider, ctx);
          const headerName = validateHeaderName(name);
          if (value === null) {
            const { displacedToken } = await store.setSecretHeader({ provider, name: headerName, ref: null }, ctx);
            if (displacedToken !== null) {
              await secrets.remove({ thing: provider, token: displacedToken }, ctx).catch(() => {});
            }
            await rescheduleProvider(provider, ctx, true);
            return null;
          }
          const trimmed = value.trim();
          if (!isConfigReference(trimmed)) {
            throw invalid("args", "litellm: secret header must use $VAR or !command", {
              message: messages.message("invalidKeyRef"),
            });
          }
          const parsed = parseConfigValue(trimmed);
          const token = await putSecretString(secrets, provider, trimmed, ctx);
          const ref: SecretHeaderRef = {
            token,
            variables: variablesOf(parsed),
            command: parsed.kind === "command",
          };
          let displacedToken: string | null;
          try {
            ({ displacedToken } = await store.setSecretHeader({ provider, name: headerName, ref }, ctx));
          } catch (error) {
            await secrets.remove({ thing: provider, token }, BACKGROUND_CONTEXT).catch(() => {});
            throw error;
          }
          if (displacedToken !== null) {
            await secrets.remove({ thing: provider, token: displacedToken }, ctx).catch(() => {});
          }
          await rescheduleProvider(provider, ctx, true);
          return null;
        },
      };
    },
    { admit: admitOwner, untraced: true },
  );
}

const LITELLM_MODEL_DEFINITIONS: ModelDefinitionSource = {
  kind: LiteLLMProvider.name,
  definition: async (provider, model, ctx) => {
    const store = await ctx.get(LiteLLMStore, {});
    const catalog = await store.catalogs.get(provider as LiteLLMProviderId, ctx);
    if (catalog === undefined) return undefined;
    let parsed: Record<string, JsonValue>;
    try {
      parsed = JSON.parse(catalog.definitionsJson) as Record<string, JsonValue>;
    } catch {
      return undefined;
    }
    return Object.hasOwn(parsed, model) ? parsed[model] : undefined;
  },
  typed: async (provider, ctx) => {
    const store = await ctx.get(LiteLLMStore, {});
    const catalog = await store.catalogs.get(provider as LiteLLMProviderId, ctx);
    return (catalog?.typedInfos ?? []).map(toTypedModelInfo);
  },
};

const LiteLLMModelsOffered = litellmPlugin.local("models-offered", {
  version: 1,
  params: { provider: LiteLLMProviderId },
  members: {
    rows: ModelRows,
    refresh: method(obj({}), nul()),
    reschedule: method(obj({ dueNow: bool() }), nul()),
    abort: method(obj({}), nul()),
  },
});

interface InFlightRefresh {
  readonly revision: string;
  readonly controller: AbortController;
  readonly promise: Promise<StoredCatalog>;
}

function awaitWithSignal<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (signal === undefined) return promise;
  if (signal.aborted) return Promise.reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

export default defineFacet((host, self) => {
  const shellVars = new ShellVarCache();
  serveStore(host, shellVars);
  const authTurns = new ProviderTurns();

  // Singleton per-provider object: owns the model rows, the one periodic CheckSchedule,
  // and the coalesced, revision-fenced in-flight refresh for this provider.
  host.serve(LiteLLMModelsOffered, ({ provider }, offeredSelf) => {
    const store = offeredSelf.get(LiteLLMStore, {});
    const secrets = offeredSelf.get(Secrets, {});
    const configW = store.configs.at(provider);
    const catalogW = store.catalogs.at(provider);
    const schedule = new CheckSchedule();
    let inFlight: InFlightRefresh | undefined;

    const abortInFlight = () => {
      if (inFlight !== undefined) {
        inFlight.controller.abort(new DOMException("Provider configuration changed", "AbortError"));
        inFlight = undefined;
      }
    };

    const runRefresh = (
      config: StoredProviderConfig,
      callerSignal: AbortSignal | undefined,
    ): Promise<StoredCatalog> => {
      if (inFlight !== undefined && inFlight.revision === config.revision && !inFlight.controller.signal.aborted) {
        return awaitWithSignal(inFlight.promise, callerSignal);
      }
      abortInFlight();

      const controller = new AbortController();
      const refreshCtx = withAbortSignal(controller.signal, BACKGROUND_CONTEXT);
      const promise = discoverAndSaveCatalog(provider, config, secrets, store, shellVars, refreshCtx).finally(() => {
        if (inFlight?.promise === promise) inFlight = undefined;
      });
      inFlight = { revision: config.revision, controller, promise };
      return awaitWithSignal(promise, callerSignal);
    };

    offeredSelf.open(
      async () => {},
      () => {
        abortInFlight();
      },
    );

    offeredSelf.onLive(async (ctx) => {
      const cfg = configW.value;
      const cat = catalogW.value;
      if (hasUsableKey(cfg)) {
        if (cat.refreshedAt === null) {
          schedule.dueAt(0);
        } else {
          schedule.dueAt(cat.refreshedAt + REFRESH_INTERVAL_MS);
        }
      } else {
        schedule.dueAt(Number.POSITIVE_INFINITY);
      }

      await schedule.run(async (runCtx) => {
        const latestConfig = configW.value;
        if (!hasUsableKey(latestConfig)) {
          schedule.dueAt(Number.POSITIVE_INFINITY);
          return;
        }
        try {
          await runRefresh(latestConfig, runCtx.abortSignal);
          schedule.dueIn(REFRESH_INTERVAL_MS);
        } catch (error) {
          if (runCtx.abortSignal?.aborted || configW.value.revision !== latestConfig.revision) return;
          const details = classifyDiscoveryError(error, undefined);
          const current = catalogW.value;
          await store
            .setCatalog(
              {
                provider,
                expectedRevision: latestConfig.revision,
                catalog: {
                  ...current,
                  catalogError: current.chatInfos.length > 0 ? null : details,
                },
              },
              BACKGROUND_CONTEXT,
            )
            .catch(() => {});
          schedule.dueIn(REFRESH_RETRY_MS);
        }
      }, ctx);
    });

    return {
      rows: modelRows(
        offeredSelf,
        offeredSelf.derive([catalogW], ([cat]) => cat.chatInfos.map(toModelInfo)),
      ),
      refresh: async (_args, ctx) => {
        const config = configW.value;
        if (!hasUsableKey(config)) {
          throw litellmError("not-signed-in", messages.message("notSignedIn"));
        }
        try {
          await runRefresh(config, ctx.abortSignal);
          schedule.dueIn(REFRESH_INTERVAL_MS);
          return null;
        } catch (error) {
          const details = classifyDiscoveryError(error, undefined);
          throw litellmError("refresh-failed", messages.message("refreshFailed"), details);
        }
      },
      reschedule: async ({ dueNow }) => {
        abortInFlight();
        schedule.dueAt(dueNow ? 0 : Number.POSITIVE_INFINITY);
        return null;
      },
      abort: async () => {
        abortInFlight();
        schedule.dueAt(Number.POSITIVE_INFINITY);
        return null;
      },
    };
  });

  serveKeysRemote(host);

  self.contribute(CredentialFlows, [litellmCredentialFlow()]);
  self.contribute(ModelDefinitions, [LITELLM_MODEL_DEFINITIONS]);
  self.contribute(Translations, messages.translations);

  thingServer(host, LiteLLMProvider, {
    policy: { restrict: {} },
    implement: ({ thing: provider, caller, self: objSelf }) => {
      const store = objSelf.get(LiteLLMStore, {});
      const secrets = objSelf.get(Secrets, {});
      const configW = store.configs.at(provider);
      const catalogW = store.catalogs.at(provider);
      const problemW = store.problems.at(provider);
      const offered = objSelf.get(LiteLLMModelsOffered, { provider });

      const performSignIn = async (
        attempt: Parameters<typeof saveSignInCredential>[0]["attempt"],
        expectedRevision: string | undefined,
        ctx: Ctx<PiRoamPrincipal>,
      ): Promise<null> => {
        const person = personIdOf(caller);
        const ownerFlag = await isOwner(caller, ctx);
        const currentConfig = configW.value;
        if (expectedRevision !== undefined && currentConfig.revision !== expectedRevision) {
          throw litellmError("stale", messages.message("staleRevision"));
        }
        if (hasOwnerRefs(currentConfig) && !ownerFlag) {
          throw forbidden("litellm: only owners may modify a provider with key or header references", {
            message: messages.message("ownerOnlyRef"),
          });
        }
        const flow = flowOf(LiteLLMProvider);
        const saved = await saveSignInCredential(
          { person: person as never, attempt, flow, thing: provider, binding: "unbound" },
          (credential) => ({ value: credential, metadata: undefined }),
          ctx,
        );
        let displacedToken: string | null;
        try {
          ({ displacedToken } = await store.signIn(
            {
              provider,
              owner: ownerFlag,
              token: saved.token,
              ...(expectedRevision === undefined ? {} : { expectedRevision }),
            },
            ctx,
          ));
        } catch (error) {
          await secrets.remove({ thing: provider, token: saved.token }, BACKGROUND_CONTEXT).catch(() => {});
          throw error;
        }
        if (displacedToken !== null && displacedToken !== saved.token) {
          await secrets.remove({ thing: provider, token: displacedToken }, ctx).catch(() => {});
        }
        await offered.reschedule({ dueNow: true }, BACKGROUND_CONTEXT).catch(() => {});
        return null;
      };

      return {
        info: objSelf.derive(
          [configW, catalogW],
          ([config, cat]): ModelProviderInfo => ({
            providerType: LITELLM_PROVIDER_TYPE,
            providerName: LITELLM_PROVIDER_NAME,
            method: "api_key",
            status: hasUsableKey(config) ? "signedIn" : "signInAgain",
            catalog:
              cat.catalogError === null
                ? { kind: "listed" }
                : { kind: "failed", message: messages.message("refreshFailed"), details: cat.catalogError },
          }),
        ),
        models: objSelf.list("models", offered.rows).value,
        modelsRefreshedAt: objSelf.derive([configW, catalogW], ([config, cat]): ModelsRefreshedAt => {
          if (!hasUsableKey(config)) return { kind: "none" };
          return cat.refreshedAt === null ? { kind: "never" } : { kind: "refreshed", at: toEpochMs(cat.refreshedAt) };
        }),
        promptCache: objSelf.derive([configW], ([config]): PromptCache => config.promptCache),
        baseUrl: () => objSelf.derive([configW], ([config]) => config.baseUrl),
        allowInsecureHttp: () => objSelf.derive([configW], ([config]) => config.allowInsecureHttp),
        source: objSelf.derive([configW], ([config]) => loginSourceOf(config)),
        headers: () => objSelf.derive([configW], ([config]) => headersShownOf(config)),
        problem: objSelf.derive([problemW], ([p]) => toRequestProblem(p.problem)),
        discoverySource: objSelf.derive([catalogW], ([cat]) => cat.discoverySource),
        typedCount: objSelf.derive([catalogW], ([cat]) => {
          let image = 0;
          let classifier = 0;
          for (const item of cat.typedInfos) {
            if (item.type === "image") image++;
            else if (item.type === "classifier") classifier++;
          }
          return { image, classifier };
        }),
        revision: () => objSelf.derive([configW], ([config]) => config.revision),
        authorize: async (_args, ctx) => {
          const budget = AbortSignal.any([
            AbortSignal.timeout(15_000),
            ...(ctx.abortSignal === undefined ? [] : [ctx.abortSignal]),
          ]);
          return authTurns.run(
            provider,
            () => resolveProviderAuth(provider, configW.value, secrets, store, shellVars, withAbortSignal(budget, ctx)),
            budget,
          );
        },
        signInAgain: async ({ attempt }, ctx) => performSignIn(attempt, undefined, ctx),
        signInAt: async ({ attempt, revision }, ctx) => performSignIn(attempt, revision, ctx),
        refreshModels: async (_args, ctx) => offered.refresh({}, ctx),
        setPromptCache: async (change, ctx) => {
          const current = configW.value.promptCache;
          const next: PromptCache = {
            retention: change.retention ?? current.retention,
            warm: change.warm ?? current.warm,
          };
          await store.setPromptCache({ provider, promptCache: next }, ctx);
          return next;
        },
        setConnection: async ({ baseUrl, allowInsecureHttp }, ctx) => {
          const ownerFlag = await isOwner(caller, ctx);
          const result = await store.setConnection(
            {
              provider,
              owner: ownerFlag,
              baseUrl,
              ...(allowInsecureHttp === undefined ? {} : { allowInsecureHttp }),
            },
            ctx,
          );
          if (result.displacedToken !== null) {
            await secrets.remove({ thing: provider, token: result.displacedToken }, ctx).catch(() => {});
          }
          await offered.reschedule({ dueNow: result.hasUsableKey }, BACKGROUND_CONTEXT).catch(() => {});
          return null;
        },
        setHeader: async ({ name, value }, ctx) => {
          const headerName = validateHeaderName(name);
          const checked = value === null ? null : validatePlainHeaderValue(value);
          const ownerFlag = await isOwner(caller, ctx);
          const { displacedToken } = await store.setPlainHeader(
            { provider, owner: ownerFlag, name: headerName, value: checked },
            ctx,
          );
          if (displacedToken !== null) {
            await secrets.remove({ thing: provider, token: displacedToken }, ctx).catch(() => {});
          }
          await offered.reschedule({ dueNow: hasUsableKey(configW.value) }, BACKGROUND_CONTEXT).catch(() => {});
          return null;
        },
      };
    },
    making: async ({ thing: provider, input, by }, ctx) => {
      const store = await ctx.get(LiteLLMStore, {});
      const secrets = await ctx.get(Secrets, {});
      const allowInsecureHttp = input.allowInsecureHttp ?? false;
      const baseUrl = validateBaseUrl(input.baseUrl, allowInsecureHttp);

      // Validate all headers before touching Secrets or Auth.
      const plainHeaders: Record<string, string> = {};
      if (input.headers !== undefined) {
        for (const rawName of Object.keys(input.headers)) {
          if (!Object.hasOwn(input.headers, rawName)) continue;
          const rawValue = input.headers[rawName];
          if (rawValue === undefined) continue;
          const name = validateHeaderName(rawName);
          const checked = validatePlainHeaderValue(rawValue);
          const lower = name.toLowerCase();
          for (const existing of Object.keys(plainHeaders)) {
            if (Object.hasOwn(plainHeaders, existing) && existing.toLowerCase() === lower) {
              delete plainHeaders[existing];
            }
          }
          plainHeaders[name] = checked;
        }
      }

      // Validate credential inputs and ownership before storing any secret.
      let keyKind: StoredProviderConfig["keyKind"] = "none";
      let keyToken: string | null = null;
      let keyVariables: string[] = [];
      let keyCommand = false;

      if (input.attempt !== undefined) {
        const person = personIdOf(by);
        const flow = flowOf(LiteLLMProvider);
        const saved = await saveSignInCredential(
          { person: person as never, attempt: input.attempt, flow, thing: provider, binding: "unbound" },
          (credential) => ({ value: credential, metadata: undefined }),
          ctx,
        );
        keyKind = "stored";
        keyToken = saved.token;
      } else if (input.keyValue !== undefined) {
        if (!(await isOwner(by, ctx))) {
          throw forbidden("litellm: only owners may set key references", {
            message: messages.message("ownerOnlyRef"),
          });
        }
        const trimmed = input.keyValue.trim();
        if (!isConfigReference(trimmed)) {
          throw invalid("args", "litellm: key reference must use $VAR or !command", {
            message: messages.message("invalidKeyRef"),
          });
        }
        const parsed = parseConfigValue(trimmed);
        keyKind = "config-value";
        keyToken = await putSecretString(secrets, provider, trimmed, ctx);
        keyVariables = variablesOf(parsed);
        keyCommand = parsed.kind === "command";
      } else {
        throw invalid("args", "litellm: sign in with an API key or set an owner key reference", {
          message: messages.message("finishSignIn"),
        });
      }

      try {
        await store.putConfig(
          {
            provider,
            config: {
              configured: true,
              revision: "",
              baseUrl,
              allowInsecureHttp,
              keyKind,
              keyToken,
              keyVariables,
              keyCommand,
              plainHeaders,
              secretHeaders: {},
              promptCache: { ...DEFAULT_PROMPT_CACHE },
            },
          },
          ctx,
        );
      } catch (error) {
        if (keyToken !== null) {
          await secrets.remove({ thing: provider, token: keyToken }, BACKGROUND_CONTEXT).catch(() => {});
        }
        throw error;
      }
    },
    deleted: async (provider, ctx) => {
      const offered = await ctx.get(LiteLLMModelsOffered, { provider });
      await offered.abort({}, BACKGROUND_CONTEXT).catch(() => {});
      const store = await ctx.get(LiteLLMStore, {});
      await store.clear({ provider }, ctx);
    },
  });
});
