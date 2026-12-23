import { map, method, nul, obj, opt, Server, str, union } from "@earendil-works/pi-roam/v1";
import { HeaderName, type ProviderTypeId } from "@earendil-works/pi-roam/v1/providers";
import type { LiteLLMApi } from "../src/types.js";
import { LiteLLMProviderId } from "./contract.ts";
import { litellmPlugin } from "./plugin.ts";

export const LITELLM_PROVIDER_TYPE = "litellm" as ProviderTypeId;
export const LITELLM_PROVIDER_NAME = "LiteLLM";

export const LITELLM_APIS = ["anthropic-messages", "openai-completions", "openai-responses"] as const;

const PROXY_API_ALIASES: Readonly<Record<string, LiteLLMApi>> = {
  "azure-openai-responses": "openai-responses",
};

export function isLiteLLMApi(api: unknown): api is LiteLLMApi {
  return api === "anthropic-messages" || api === "openai-completions" || api === "openai-responses";
}

export function toLiteLLMApi(api: unknown): LiteLLMApi | undefined {
  if (isLiteLLMApi(api)) return api;
  return typeof api === "string" && Object.hasOwn(PROXY_API_ALIASES, api) ? PROXY_API_ALIASES[api] : undefined;
}

const LOOPBACK_IPV4 = /^127(?:\.(?:25[0-5]|2[0-4]\d|1?\d?\d)){3}$/;

function parseAllowedLiteLLMUrl(input: string, allowInsecureHttp = false): URL | undefined {
  const trimmed = input.trim();
  if (trimmed === "" || !URL.canParse(trimmed)) return undefined;
  const url = new URL(trimmed);
  if (!url.host) return undefined;
  if (url.username !== "" || url.password !== "" || url.search !== "" || url.hash !== "") return undefined;
  const hostname = url.hostname.toLowerCase();
  const loopback = hostname === "localhost" || hostname === "[::1]" || LOOPBACK_IPV4.test(hostname);
  if (url.protocol === "https:") return url;
  if (url.protocol === "http:" && (loopback || allowInsecureHttp)) return url;
  return undefined;
}

function stripTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value[end - 1] === "/") end--;
  return value.slice(0, end);
}

/** Browser-safe host extraction matching `canonicalizeLiteLLMUrl`. */
export function hostOfLiteLLMUrl(input: string, allowInsecureHttp = false): string | undefined {
  return parseAllowedLiteLLMUrl(input, allowInsecureHttp)?.host;
}

/** Strict canonical LiteLLM base URL: rejects credentials, query, and hash, and strips trailing slashes and `/v1`. */
export function canonicalizeLiteLLMUrl(input: string, allowInsecureHttp = false): string {
  const url = parseAllowedLiteLLMUrl(input, allowInsecureHttp);
  if (url === undefined) {
    throw new Error("Invalid LiteLLM proxy base URL");
  }
  const cleanPath = stripTrailingSlashes(url.pathname).replace(/\/v1\/?$/i, "");
  return `${url.origin}${cleanPath}`;
}

export const HEADER_NAME_PATTERN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

export const RESERVED_HEADER_NAMES: ReadonlySet<string> = new Set([
  "authorization",
  "proxy-authorization",
  "host",
  "cookie",
  "content-length",
  "transfer-encoding",
  "connection",
  "upgrade",
  "te",
  "trailer",
  "keep-alive",
  "x-api-key",
  "__proto__",
  "constructor",
  "prototype",
]);

export function isReservedHeaderName(name: string): boolean {
  return RESERVED_HEADER_NAMES.has(name.toLowerCase());
}

// biome-ignore lint/suspicious/noControlCharactersInRegex: reject unsendable HTTP header characters.
export const UNSENDABLE_HEADER_VALUE = /[\u0000-\u0008\u000a-\u001f\u007f]|[^\u0000-\u00ff]/;

export const UNSENDABLE_TEXT = "A configured key or header holds a character a request can't carry: nothing was sent.";

export const WITHHELD_TEXT =
  "The provider refused the request. Its answer isn't shown: it could quote a configured key or header.";

export const SECRET_MIN = 4;

const BEARER_TOKEN_PATTERN = /\bBearer\s+\S+/gi;

export type RedactionSecrets = {
  readonly values: readonly string[];
  readonly unsafe: boolean;
};

export type SecretBearingOptions = {
  readonly apiKey?: string;
  readonly headers?: Record<string, string | null | undefined>;
};

export function secretsOf(options: SecretBearingOptions | undefined): RedactionSecrets {
  const given: string[] = [];
  if (options?.apiKey !== undefined) given.push(options.apiKey);
  if (options?.headers !== undefined) {
    for (const key of Object.keys(options.headers)) {
      if (!Object.hasOwn(options.headers, key)) continue;
      const value = options.headers[key];
      if (typeof value === "string") given.push(value);
    }
  }
  for (const value of given) {
    if (UNSENDABLE_HEADER_VALUE.test(value)) throw new Error(UNSENDABLE_TEXT);
  }
  const values = new Set<string>();
  let unsafe = false;
  for (const value of given) {
    for (const form of [value, value.trim()]) {
      if (form.length < SECRET_MIN) unsafe = true;
      else values.add(form);
    }
  }
  return { values: [...values].sort((a, b) => b.length - a.length), unsafe };
}

export function redacted(text: string, secrets: RedactionSecrets): string {
  if (secrets.unsafe) return WITHHELD_TEXT;
  let clean = text;
  for (const secret of secrets.values) clean = clean.replaceAll(secret, "[redacted]");
  return clean.replace(BEARER_TOKEN_PATTERN, "Bearer [redacted]");
}

export type StreamErrorEventLike = {
  readonly type: string;
  readonly error?: { readonly errorMessage?: string };
};

export type StreamResultLike = {
  readonly errorMessage?: string;
};

/**
 * Wraps an event stream so every secret in `secrets` (plus any `Bearer <token>` pattern)
 * is redacted from error messages yielded by both the async iterator and `.result()`.
 */
export function withoutSecretsStream<
  E extends StreamErrorEventLike,
  M extends StreamResultLike,
  S extends AsyncIterable<E> & { result(): Promise<M> },
>(inner: S, secrets: RedactionSecrets): S {
  const scrubEvent = (event: E): E => {
    if (event.type !== "error" || event.error?.errorMessage === undefined) return event;
    const clean = redacted(event.error.errorMessage, secrets);
    return clean === event.error.errorMessage
      ? event
      : ({ ...event, error: { ...event.error, errorMessage: clean } } as E);
  };
  return {
    [Symbol.asyncIterator]: () => {
      const iterator = inner[Symbol.asyncIterator]();
      return {
        next: async () => {
          const step = await iterator.next();
          if (step.done) return step;
          return { done: false, value: scrubEvent(step.value) };
        },
        return: iterator.return?.bind(iterator),
        throw: iterator.throw?.bind(iterator),
      };
    },
    result: async () => {
      const message = await inner.result();
      if (message.errorMessage === undefined) return message;
      const clean = redacted(message.errorMessage, secrets);
      return clean === message.errorMessage ? message : ({ ...message, errorMessage: clean } as M);
    },
  } as S;
}

export const LiteLLMKeyValues = obj({
  key: opt(str()),
  headers: map(str()),
});

/**
 * Owner-only management of `$VAR` / `!command` key and header references for a LiteLLM provider.
 * Plaintext values and commands are kept in Secrets and never exposed to non-owners or agents.
 */
export const LiteLLMKeys = litellmPlugin.remote("keys", {
  version: 1,
  params: {},
  hostAddress: () => Server(),
  admission: obj({}),
  state: {},
  methods: {
    values: method(obj({ provider: LiteLLMProviderId }), LiteLLMKeyValues),
    setKey: method(
      obj({
        provider: LiteLLMProviderId,
        value: union([str({ min: 1, max: 4000 }), nul()]),
      }),
      nul(),
    ),
    setHeader: method(
      obj({
        provider: LiteLLMProviderId,
        name: HeaderName,
        value: union([str({ min: 1, max: 8000 }), nul()]),
      }),
      nul(),
    ),
  },
});
