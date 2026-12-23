import {
  arr,
  bool,
  type EpochMs,
  type FacetHost,
  forbidden,
  invalid,
  keyed,
  map,
  method,
  nul,
  num,
  obj,
  oneOf,
  opt,
  type PiRoamPrincipal,
  PluginError,
  type Static,
  str,
  union,
  uuidv7,
} from "@earendil-works/pi-roam/v1";
import {
  DEFAULT_PROMPT_CACHE,
  HeaderName,
  type ModelId,
  type ModelInfo,
  PromptCache,
  RequestProblem,
  type TypedModelInfo,
  TypedModelType,
} from "@earendil-works/pi-roam/v1/providers";
import { Secrets } from "@earendil-works/pi-roam/v1/server/secrets";
import { ShellVariableFollowers } from "@earendil-works/pi-roam/v1/server/shell-env";
import { DiscoverySourceSchema, LiteLLMProviderId } from "./contract.ts";
import { messages } from "./messages.ts";
import { canonicalizeLiteLLMUrl } from "./own.ts";
import { litellmPlugin } from "./plugin.ts";

export const SecretHeaderRef = obj({
  token: str(),
  variables: arr(str()),
  command: bool(),
});
export type SecretHeaderRef = Static<typeof SecretHeaderRef>;

export const StoredProviderConfig = obj({
  configured: bool(),
  revision: str(),
  baseUrl: str(),
  allowInsecureHttp: bool(),
  keyKind: oneOf("none", "stored", "config-value"),
  keyToken: union([str(), nul()]),
  keyVariables: arr(str()),
  keyCommand: bool(),
  plainHeaders: map(str()),
  secretHeaders: map(SecretHeaderRef),
  promptCache: PromptCache,
});
export type StoredProviderConfig = Static<typeof StoredProviderConfig>;

export const StoredModelInfo = obj({
  model: str(),
  name: str(),
  reasoning: bool(),
  contextWindow: num(),
  cost: obj({ input: num(), output: num(), cacheRead: num(), cacheWrite: num() }),
});
export type StoredModelInfo = Static<typeof StoredModelInfo>;

export const StoredTypedModelInfo = obj({
  type: TypedModelType,
  model: str(),
  name: str(),
  input: arr(str()),
  output: union([arr(str()), nul()]),
});
export type StoredTypedModelInfo = Static<typeof StoredTypedModelInfo>;

export const StoredCatalog = obj({
  chatInfos: arr(StoredModelInfo),
  typedInfos: arr(StoredTypedModelInfo),
  definitionsJson: str(),
  catalogError: union([str(), nul()]),
  discoverySource: union([DiscoverySourceSchema, nul()]),
  refreshedAt: union([num(), nul()]),
});
export type StoredCatalog = Static<typeof StoredCatalog>;

export const StoredKeyProblem = obj({
  in: oneOf("key", "header"),
  header: union([HeaderName, nul()]),
  kind: oneOf("missing", "failed", "stopped"),
  variables: arr(str()),
});
export type StoredKeyProblem = Static<typeof StoredKeyProblem>;

export const StoredProblem = obj({
  problem: union([StoredKeyProblem, nul()]),
});
export type StoredProblem = Static<typeof StoredProblem>;

export function hasOwnerRefs(config: Pick<StoredProviderConfig, "keyKind" | "secretHeaders">): boolean {
  return config.keyKind === "config-value" || Object.keys(config.secretHeaders).length > 0;
}

export function activeTokensOf(config: Pick<StoredProviderConfig, "keyToken" | "secretHeaders">): string[] {
  const tokens: string[] = [];
  if (config.keyToken !== null) tokens.push(config.keyToken);
  for (const name of Object.keys(config.secretHeaders)) {
    if (Object.hasOwn(config.secretHeaders, name)) {
      const ref = config.secretHeaders[name];
      if (ref !== undefined) tokens.push(ref.token);
    }
  }
  return tokens;
}

export function toModelInfo(stored: StoredModelInfo): ModelInfo {
  return {
    model: stored.model as ModelId,
    name: stored.name,
    reasoning: stored.reasoning,
    contextWindow: stored.contextWindow,
    cost: { ...stored.cost },
  };
}

export function fromModelInfo(info: ModelInfo): StoredModelInfo {
  return {
    model: info.model,
    name: info.name,
    reasoning: info.reasoning,
    contextWindow: info.contextWindow,
    cost: { ...info.cost },
  };
}

export function toTypedModelInfo(stored: StoredTypedModelInfo): TypedModelInfo {
  return {
    type: stored.type,
    model: stored.model as ModelId,
    name: stored.name,
    input: [...stored.input],
    ...(stored.output === null ? {} : { output: [...stored.output] }),
  };
}

export function fromTypedModelInfo(info: TypedModelInfo): StoredTypedModelInfo {
  return {
    type: info.type,
    model: info.model,
    name: info.name,
    input: [...info.input],
    output: info.output === undefined ? null : [...info.output],
  };
}

export function toEpochMs(value: number): EpochMs {
  return value as EpochMs;
}

export function toRequestProblem(stored: StoredProblem["problem"]): Static<typeof RequestProblem> {
  if (stored === null) return null;
  return {
    in: stored.in,
    ...(stored.header === null ? {} : { header: stored.header }),
    kind: stored.kind,
    variables: [...stored.variables],
  };
}

export function fromRequestProblem(problem: Static<typeof RequestProblem>): StoredProblem["problem"] {
  if (problem === null) return null;
  return {
    in: problem.in,
    header: problem.header ?? null,
    kind: problem.kind,
    variables: [...problem.variables],
  };
}

const EMPTY_CONFIG: StoredProviderConfig = {
  configured: false,
  revision: "",
  baseUrl: "",
  allowInsecureHttp: false,
  keyKind: "none",
  keyToken: null,
  keyVariables: [],
  keyCommand: false,
  plainHeaders: {},
  secretHeaders: {},
  promptCache: DEFAULT_PROMPT_CACHE,
};

const EMPTY_CATALOG: StoredCatalog = {
  chatInfos: [],
  typedInfos: [],
  definitionsJson: "{}",
  catalogError: null,
  discoverySource: null,
  refreshedAt: null,
};

const ConfigsDoc = litellmPlugin.document("configs", {
  schema: StoredProviderConfig,
  version: 1,
  keyed: true,
  persist: true,
  initial: () => ({
    ...EMPTY_CONFIG,
    keyVariables: [],
    plainHeaders: {},
    secretHeaders: {},
    promptCache: { ...DEFAULT_PROMPT_CACHE },
  }),
  checkpointWhen: () => true,
});

const CatalogsDoc = litellmPlugin.document("catalogs", {
  schema: StoredCatalog,
  version: 1,
  keyed: true,
  persist: true,
  initial: () => ({
    ...EMPTY_CATALOG,
    chatInfos: [],
    typedInfos: [],
  }),
  checkpointWhen: () => true,
});

const ProblemsDoc = litellmPlugin.document("problems", {
  schema: StoredProblem,
  version: 1,
  keyed: true,
  initial: () => ({ problem: null }),
});

export type ShellVarListener = {
  set(name: string, value: string | undefined): void;
  setNotFollowed(names: readonly string[]): void;
  setTracked(names: readonly string[]): void;
};

const TokenResult = obj({
  displacedToken: union([str(), nul()]),
  revision: str(),
});

const ConnectionResult = obj({
  displacedToken: union([str(), nul()]),
  urlChanged: bool(),
  hasUsableKey: bool(),
  revision: str(),
});

export const LiteLLMStore = litellmPlugin.local("store", {
  version: 1,
  params: {},
  members: {
    configs: keyed(StoredProviderConfig),
    catalogs: keyed(StoredCatalog),
    problems: keyed(StoredProblem),
    putConfig: method(obj({ provider: LiteLLMProviderId, config: StoredProviderConfig }), obj({ revision: str() })),
    setConnection: method(
      obj({
        provider: LiteLLMProviderId,
        owner: bool(),
        baseUrl: str(),
        allowInsecureHttp: opt(bool()),
      }),
      ConnectionResult,
    ),
    setPlainHeader: method(
      obj({
        provider: LiteLLMProviderId,
        owner: bool(),
        name: HeaderName,
        value: union([str(), nul()]),
      }),
      TokenResult,
    ),
    signIn: method(
      obj({
        provider: LiteLLMProviderId,
        owner: bool(),
        token: str(),
        expectedRevision: opt(str()),
      }),
      TokenResult,
    ),
    setKeyRef: method(
      obj({
        provider: LiteLLMProviderId,
        ref: union([SecretHeaderRef, nul()]),
      }),
      TokenResult,
    ),
    setSecretHeader: method(
      obj({
        provider: LiteLLMProviderId,
        name: HeaderName,
        ref: union([SecretHeaderRef, nul()]),
      }),
      TokenResult,
    ),
    setPromptCache: method(obj({ provider: LiteLLMProviderId, promptCache: PromptCache })),
    setCatalog: method(obj({ provider: LiteLLMProviderId, expectedRevision: str(), catalog: StoredCatalog }), bool()),
    setProblem: method(obj({ provider: LiteLLMProviderId, problem: RequestProblem })),
    clear: method(obj({ provider: LiteLLMProviderId })),
  },
});

function deleteHeaderCaseInsensitive<T>(record: Record<string, T>, name: string): T | undefined {
  const target = name.toLowerCase();
  let displaced: T | undefined;
  for (const existing of Object.keys(record)) {
    if (Object.hasOwn(record, existing) && existing.toLowerCase() === target) {
      displaced = record[existing];
      delete record[existing];
    }
  }
  return displaced;
}

function collectVariables(config: Pick<StoredProviderConfig, "keyVariables" | "secretHeaders">): string[] {
  const vars = new Set<string>(config.keyVariables);
  for (const key of Object.keys(config.secretHeaders)) {
    if (!Object.hasOwn(config.secretHeaders, key)) continue;
    const entry = config.secretHeaders[key];
    if (entry === undefined) continue;
    for (const varName of entry.variables) vars.add(varName);
  }
  return [...vars];
}

function ownerOnlyError(): Error {
  return forbidden("litellm: only owners may modify a provider with key or header references", {
    message: messages.message("ownerOnlyRef"),
  });
}

export function serveStore(host: FacetHost<PiRoamPrincipal>, shellVars: ShellVarListener): void {
  host.serve(
    LiteLLMStore,
    (_params, self) => {
      const configs = self.document(ConfigsDoc);
      const catalogs = self.document(CatalogsDoc);
      const problems = self.document(ProblemsDoc);
      const secrets = self.get(Secrets, {});
      const varsByProvider = new Map<string, Set<string>>();
      const latestRevByProvider = new Map<string, string>();
      const trackedVariables = self.writable<string[]>([]);

      // Reconcile tracked shell variables and orphaned secrets once at startup,
      // before serving any RPCs, so concurrent sign-ins/key updates can never race with keepOnly.
      self.open(
        async (ctx) => {
          for await (const key of configs.keys(ctx)) {
            const cfg = await configs.get(key, ctx);
            if (!cfg?.configured) continue;
            latestRevByProvider.set(key, cfg.revision);
            const vars = collectVariables(cfg);
            if (vars.length > 0) varsByProvider.set(key, new Set(vars));
            const tokens = activeTokensOf(cfg);
            await (tokens.length > 0
              ? secrets.keepOnly({ thing: key as LiteLLMProviderId, tokens: tokens as never }, ctx)
              : secrets.keepOnly({ thing: key as LiteLLMProviderId }, ctx)
            ).catch(() => {});
          }
          recomputeTracked();
        },
        () => {},
      );

      self.contribute(ShellVariableFollowers, [
        {
          follower: litellmPlugin.id("shell-vars"),
          names: trackedVariables,
          changed: async (name, value) => {
            shellVars.set(name, value);
          },
          notFollowed: async (names) => {
            shellVars.setNotFollowed(names);
          },
        },
      ]);

      const recomputeTracked = () => {
        const all = new Set<string>();
        for (const set of varsByProvider.values()) {
          for (const name of set) all.add(name);
        }
        const next = [...all].sort();
        const prev = trackedVariables.value;
        if (next.length !== prev.length || next.some((v, i) => v !== prev[i])) {
          trackedVariables.set(next);
          shellVars.setTracked(next);
        }
      };

      const recordProviderVars = (provider: string, vars: readonly string[]) => {
        if (vars.length === 0) varsByProvider.delete(provider);
        else varsByProvider.set(provider, new Set(vars));
        recomputeTracked();
      };

      const copyConfig = (draft: StoredProviderConfig, next: StoredProviderConfig, revision: string) => {
        draft.configured = next.configured;
        draft.revision = revision;
        draft.baseUrl = next.baseUrl;
        draft.allowInsecureHttp = next.allowInsecureHttp;
        draft.keyKind = next.keyKind;
        draft.keyToken = next.keyToken;
        draft.keyVariables = [...next.keyVariables];
        draft.keyCommand = next.keyCommand;
        draft.plainHeaders = { ...next.plainHeaders };
        draft.secretHeaders = Object.fromEntries(
          Object.entries(next.secretHeaders).map(([k, v]) => [k, { ...v, variables: [...v.variables] }]),
        );
        draft.promptCache = { ...next.promptCache };
      };

      return {
        configs,
        catalogs,
        problems,
        putConfig: async ({ provider, config }, ctx) => {
          const revision = uuidv7();
          await configs.change(
            provider,
            (draft) => {
              copyConfig(draft, config, revision);
              latestRevByProvider.set(provider, revision);
            },
            ctx,
          );
          recordProviderVars(provider, collectVariables(config));
          return { revision };
        },
        setConnection: async ({ provider, owner, baseUrl, allowInsecureHttp }, ctx) => {
          let displacedToken: string | null = null;
          let urlChanged = false;
          let hasUsableKeyAfter = false;
          let nextRevision = "";
          let nextVars: string[] = [];

          await configs.change(
            provider,
            (draft) => {
              if (!draft.configured) {
                throw invalid("args", `litellm: unknown provider ${provider}`);
              }
              if (hasOwnerRefs(draft) && !owner) {
                throw ownerOnlyError();
              }
              const nextAllow = allowInsecureHttp ?? draft.allowInsecureHttp;
              let normalized: string;
              try {
                normalized = canonicalizeLiteLLMUrl(baseUrl, nextAllow);
              } catch {
                throw invalid("args", "litellm: invalid base URL", { message: messages.message("invalidBaseUrl") });
              }
              urlChanged = normalized !== draft.baseUrl;
              if (urlChanged && draft.keyKind === "stored") {
                displacedToken = draft.keyToken;
                draft.keyKind = "none";
                draft.keyToken = null;
                draft.keyVariables = [];
                draft.keyCommand = false;
              }
              draft.baseUrl = normalized;
              draft.allowInsecureHttp = nextAllow;
              nextRevision = uuidv7();
              draft.revision = nextRevision;
              hasUsableKeyAfter = draft.configured && draft.keyKind !== "none" && draft.keyToken !== null;
              nextVars = collectVariables(draft);
              latestRevByProvider.set(provider, nextRevision);
            },
            ctx,
          );

          recordProviderVars(provider, nextVars);

          if (urlChanged) {
            await catalogs.change(
              provider,
              (draft) => {
                if (latestRevByProvider.get(provider) !== nextRevision) return;
                draft.chatInfos = [];
                draft.typedInfos = [];
                draft.definitionsJson = "{}";
                draft.catalogError = null;
                draft.discoverySource = null;
                draft.refreshedAt = null;
              },
              ctx,
            );
            await problems.change(
              provider,
              (draft) => {
                draft.problem = null;
              },
              ctx,
            );
          }

          return { displacedToken, urlChanged, hasUsableKey: hasUsableKeyAfter, revision: nextRevision };
        },
        setPlainHeader: async ({ provider, owner, name, value }, ctx) => {
          let displacedToken: string | null = null;
          let nextRevision = "";
          let nextVars: string[] = [];

          await configs.change(
            provider,
            (draft) => {
              if (!draft.configured) {
                throw invalid("args", `litellm: unknown provider ${provider}`);
              }
              if (hasOwnerRefs(draft) && !owner) {
                throw ownerOnlyError();
              }
              deleteHeaderCaseInsensitive(draft.plainHeaders, name);
              if (value !== null) {
                const displacedSecret = deleteHeaderCaseInsensitive(draft.secretHeaders, name);
                if (displacedSecret !== undefined) displacedToken = displacedSecret.token;
                draft.plainHeaders[name] = value;
              }
              nextRevision = uuidv7();
              draft.revision = nextRevision;
              nextVars = collectVariables(draft);
              latestRevByProvider.set(provider, nextRevision);
            },
            ctx,
          );

          recordProviderVars(provider, nextVars);
          return { displacedToken, revision: nextRevision };
        },
        signIn: async ({ provider, owner, token, expectedRevision }, ctx) => {
          let displacedToken: string | null = null;
          let nextRevision = "";
          let nextVars: string[] = [];

          await configs.change(
            provider,
            (draft) => {
              if (!draft.configured) {
                throw invalid("args", `litellm: unknown provider ${provider}`);
              }
              if (expectedRevision !== undefined && draft.revision !== expectedRevision) {
                throw new PluginError(
                  litellmPlugin.id("stale"),
                  "litellm: provider configuration changed while signing in",
                  { message: messages.message("staleRevision") },
                );
              }
              if (hasOwnerRefs(draft) && !owner) {
                throw ownerOnlyError();
              }
              if (draft.keyToken !== null && draft.keyToken !== token) {
                displacedToken = draft.keyToken;
              }
              draft.keyKind = "stored";
              draft.keyToken = token;
              draft.keyVariables = [];
              draft.keyCommand = false;
              nextRevision = uuidv7();
              draft.revision = nextRevision;
              nextVars = collectVariables(draft);
              latestRevByProvider.set(provider, nextRevision);
            },
            ctx,
          );

          recordProviderVars(provider, nextVars);
          await problems.change(
            provider,
            (draft) => {
              draft.problem = null;
            },
            ctx,
          );
          return { displacedToken, revision: nextRevision };
        },
        setKeyRef: async ({ provider, ref }, ctx) => {
          let displacedToken: string | null = null;
          let nextRevision = "";
          let nextVars: string[] = [];

          await configs.change(
            provider,
            (draft) => {
              if (!draft.configured) {
                throw invalid("args", `litellm: unknown provider ${provider}`);
              }
              if (draft.keyToken !== null && draft.keyToken !== (ref?.token ?? null)) {
                displacedToken = draft.keyToken;
              }
              if (ref === null) {
                draft.keyKind = "none";
                draft.keyToken = null;
                draft.keyVariables = [];
                draft.keyCommand = false;
              } else {
                draft.keyKind = "config-value";
                draft.keyToken = ref.token;
                draft.keyVariables = [...ref.variables];
                draft.keyCommand = ref.command;
              }
              nextRevision = uuidv7();
              draft.revision = nextRevision;
              nextVars = collectVariables(draft);
              latestRevByProvider.set(provider, nextRevision);
            },
            ctx,
          );

          recordProviderVars(provider, nextVars);
          await problems.change(
            provider,
            (draft) => {
              draft.problem = null;
            },
            ctx,
          );
          return { displacedToken, revision: nextRevision };
        },
        setSecretHeader: async ({ provider, name, ref }, ctx) => {
          let displacedToken: string | null = null;
          let nextRevision = "";
          let nextVars: string[] = [];

          await configs.change(
            provider,
            (draft) => {
              if (!draft.configured) {
                throw invalid("args", `litellm: unknown provider ${provider}`);
              }
              const displaced = deleteHeaderCaseInsensitive(draft.secretHeaders, name);
              if (displaced !== undefined && displaced.token !== ref?.token) {
                displacedToken = displaced.token;
              }
              if (ref !== null) {
                deleteHeaderCaseInsensitive(draft.plainHeaders, name);
                draft.secretHeaders[name] = { ...ref, variables: [...ref.variables] };
              }
              nextRevision = uuidv7();
              draft.revision = nextRevision;
              nextVars = collectVariables(draft);
              latestRevByProvider.set(provider, nextRevision);
            },
            ctx,
          );

          recordProviderVars(provider, nextVars);
          await problems.change(
            provider,
            (draft) => {
              draft.problem = null;
            },
            ctx,
          );
          return { displacedToken, revision: nextRevision };
        },
        setPromptCache: async ({ provider, promptCache }, ctx) => {
          await configs.change(
            provider,
            (draft) => {
              draft.promptCache = { ...promptCache };
            },
            ctx,
          );
          return null;
        },
        setCatalog: async ({ provider, expectedRevision, catalog }, ctx) => {
          const cfg = await configs.get(provider, ctx);
          if (cfg === undefined || !cfg.configured || cfg.revision !== expectedRevision) {
            return false;
          }
          const latest = latestRevByProvider.get(provider);
          if (latest !== undefined && latest !== expectedRevision) {
            return false;
          }
          let written = false;
          await catalogs.change(
            provider,
            (draft) => {
              const currentLatest = latestRevByProvider.get(provider);
              if (currentLatest !== undefined && currentLatest !== expectedRevision) return;
              draft.chatInfos = [...catalog.chatInfos];
              draft.typedInfos = [...catalog.typedInfos];
              draft.definitionsJson = catalog.definitionsJson;
              draft.catalogError = catalog.catalogError;
              draft.discoverySource = catalog.discoverySource;
              draft.refreshedAt = catalog.refreshedAt;
              written = true;
            },
            ctx,
          );
          return written;
        },
        setProblem: async ({ provider, problem }, ctx) => {
          await problems.change(
            provider,
            (draft) => {
              draft.problem = fromRequestProblem(problem);
            },
            ctx,
          );
          return null;
        },
        clear: async ({ provider }, ctx) => {
          varsByProvider.delete(provider);
          // Sentinel prevents an in-flight setCatalog from committing to a retiring provider.
          latestRevByProvider.set(provider, "");
          recomputeTracked();
          await configs.retire(provider, ctx);
          await catalogs.retire(provider, ctx);
          await problems.retire(provider, ctx);
          return null;
        },
      };
    },
    { untraced: true },
  );
}
