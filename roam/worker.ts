import { type Api, defineFacet, type Model, type Provider } from "@earendil-works/pi-roam/v1";
import {
  type AssistantMessageEvent,
  type AssistantMessageEventStream,
  anthropicMessagesApi,
  getCurrentTools,
  openAICompletionsApi,
  openAIResponsesApi,
  type ProviderStreams,
  type SimpleStreamOptions,
  type StreamOptions,
  type TranscriptContext,
} from "@earendil-works/pi-roam/v1/worker";
import { thingHarness } from "@earendil-works/pi-roam/v1/worker/harness";
import { ModelProviderCode } from "@earendil-works/pi-roam/v1/worker/providers";
import { createLiteLLMClassifierApis, LITELLM_DECISIONS_API, type LiteLLMClassifierModel } from "../src/classifiers.js";
import { createLiteLLMImageApis, LITELLM_IMAGES_API, type LiteLLMImageModel } from "../src/images.js";
import { normalizeThinkTags, prepareLiteLLMRequestPayload } from "../src/request-policy.js";
import type { LiteLLMApi, LiteLLMModel } from "../src/types.js";
import { LiteLLMProvider } from "./contract.ts";
import {
  LITELLM_APIS,
  LITELLM_PROVIDER_NAME,
  LITELLM_PROVIDER_TYPE,
  type RedactionSecrets,
  redacted,
  SECRET_MIN,
  type SecretBearingOptions,
  secretsOf,
  toLiteLLMApi,
  UNSENDABLE_TEXT,
  WITHHELD_TEXT,
  withoutSecretsStream,
} from "./own.ts";

export {
  type RedactionSecrets,
  redacted,
  SECRET_MIN,
  type SecretBearingOptions,
  secretsOf,
  UNSENDABLE_TEXT,
  WITHHELD_TEXT,
};

const CHAT_TOOL_CAP = 128;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

class LiteLLMStreams {
  readonly #streams = new Map<LiteLLMApi, ProviderStreams>();

  of(api: LiteLLMApi): ProviderStreams {
    let stream = this.#streams.get(api);
    if (stream === undefined) {
      switch (api) {
        case "anthropic-messages":
          stream = anthropicMessagesApi();
          break;
        case "openai-completions":
          stream = openAICompletionsApi();
          break;
        case "openai-responses":
          stream = openAIResponsesApi();
          break;
      }
      this.#streams.set(api, stream);
    }
    return stream;
  }
}

function withLiteLLMPayloadPolicy<O extends StreamOptions | SimpleStreamOptions | undefined>(
  model: LiteLLMModel,
  options: O,
): O {
  const userOnPayload = options?.onPayload;
  const onPayload: NonNullable<StreamOptions["onPayload"]> = (payload, payloadModel) => {
    let next = payload;
    if (isRecord(next)) {
      const prepared = prepareLiteLLMRequestPayload(next, model, model.litellmPolicy);
      if (prepared !== undefined) next = prepared;
    }
    if (userOnPayload === undefined) return next;
    return userOnPayload(next, payloadModel);
  };
  return { ...options, onPayload } as O;
}

function wrapThinkTagStream(inner: AssistantMessageEventStream, model: LiteLLMModel): AssistantMessageEventStream {
  if (model.api !== "openai-completions" || !model.litellmPolicy?.normalizeThinkTags) {
    return inner;
  }
  const providerSet = new Set([model.provider]);
  const normalize = (event: AssistantMessageEvent): AssistantMessageEvent => {
    if (event.type !== "done") return event;
    const normalized = normalizeThinkTags(event.message, providerSet, model);
    return normalized === undefined ? event : { ...event, message: normalized };
  };
  return {
    [Symbol.asyncIterator]: () => {
      const iterator = inner[Symbol.asyncIterator]();
      return {
        next: async () => {
          const step = await iterator.next();
          if (step.done) return step;
          return { done: false, value: normalize(step.value) };
        },
        return: iterator.return?.bind(iterator),
        throw: iterator.throw?.bind(iterator),
      };
    },
    result: async () => {
      const message = await inner.result();
      return normalizeThinkTags(message, providerSet, model) ?? message;
    },
  } as AssistantMessageEventStream;
}

/**
 * Wraps an `AssistantMessageEventStream` so every secret in `secrets` (plus any `Bearer <token>` pattern)
 * is redacted from error messages yielded by both the async iterator and `.result()`.
 */
export function withoutSecrets(
  inner: AssistantMessageEventStream,
  secrets: RedactionSecrets,
): AssistantMessageEventStream {
  return withoutSecretsStream(inner, secrets);
}

function collectSecretsForModel(
  model: { readonly headers?: Record<string, string> },
  options: SecretBearingOptions | undefined,
): RedactionSecrets {
  const mergedHeaders: Record<string, string | null | undefined> = {};
  if (model.headers !== undefined) {
    for (const key of Object.keys(model.headers)) {
      if (Object.hasOwn(model.headers, key)) mergedHeaders[key] = model.headers[key];
    }
  }
  if (options?.headers !== undefined) {
    for (const key of Object.keys(options.headers)) {
      if (Object.hasOwn(options.headers, key)) mergedHeaders[key] = options.headers[key];
    }
  }
  return secretsOf({ apiKey: options?.apiKey, headers: mergedHeaders });
}

function prepareChatModel(model: Model<Api>, context: TranscriptContext): LiteLLMModel {
  const api = toLiteLLMApi(model.api);
  if (api === undefined) {
    throw new Error(
      `LiteLLM model ${model.id} declares unsupported protocol "${String(model.api)}"; ` +
        `supported protocols are ${LITELLM_APIS.join(", ")}`,
    );
  }
  const litellmModel = { ...model, api } as LiteLLMModel;
  const toolCount =
    api === "openai-completions" && litellmModel.litellmBackendFamily === "openai"
      ? getCurrentTools(context.messages).length
      : 0;
  if (toolCount > CHAT_TOOL_CAP) {
    throw new Error(
      `LiteLLM model ${model.id} uses Chat Completions with ${toolCount} tools, exceeding the ` +
        `${CHAT_TOOL_CAP}-tool cap; route this model via Responses or reduce enabled tools`,
    );
  }
  return litellmModel;
}

function withNoRedirectFetch(baseFetch: typeof fetch | undefined): typeof fetch {
  const impl = baseFetch ?? fetch;
  return (input, init) => impl(input, { ...init, redirect: "error" });
}

function createWorkerLiteLLMProvider(): Provider {
  const streams = new LiteLLMStreams();
  const imageApis = createLiteLLMImageApis();
  const classifierApis = createLiteLLMClassifierApis();

  return {
    id: LITELLM_PROVIDER_TYPE,
    name: LITELLM_PROVIDER_NAME,
    auth: { apiKey: { name: "LiteLLM API key", resolve: async () => undefined } },
    chatApis: LITELLM_APIS,
    imageApis: [LITELLM_IMAGES_API],
    classifierApis: [LITELLM_DECISIONS_API],
    getModels: () => [],
    stream: (model, context, options) => {
      const secrets = collectSecretsForModel(model, options);
      const prepared = prepareChatModel(model, context);
      const inner = streams.of(prepared.api).stream(prepared, context, withLiteLLMPayloadPolicy(prepared, options));
      return withoutSecrets(wrapThinkTagStream(inner, prepared), secrets);
    },
    streamSimple: (model, context, options) => {
      const secrets = collectSecretsForModel(model, options);
      const prepared = prepareChatModel(model, context);
      const inner = streams
        .of(prepared.api)
        .streamSimple(prepared, context, withLiteLLMPayloadPolicy(prepared, options));
      return withoutSecrets(wrapThinkTagStream(inner, prepared), secrets);
    },
    generateImages: async (model, context, options) => {
      const secrets = collectSecretsForModel(model, options);
      if (model.api !== LITELLM_IMAGES_API) {
        throw new Error(`LiteLLM image model ${model.id} uses unsupported API "${String(model.api)}"`);
      }
      const result = await imageApis[LITELLM_IMAGES_API].generateImages(model as LiteLLMImageModel, context, {
        ...options,
        fetch: withNoRedirectFetch(options?.fetch),
      });
      if (result.errorMessage === undefined) return result;
      const clean = redacted(result.errorMessage, secrets);
      return clean === result.errorMessage ? result : { ...result, errorMessage: clean };
    },
    classify: async (model, context, options) => {
      const secrets = collectSecretsForModel(model, options);
      if (model.api !== LITELLM_DECISIONS_API) {
        throw new Error(`LiteLLM classifier model ${model.id} uses unsupported API "${String(model.api)}"`);
      }
      const result = await classifierApis[LITELLM_DECISIONS_API].classify(model as LiteLLMClassifierModel, context, {
        ...options,
        fetch: withNoRedirectFetch(options?.fetch),
      });
      if (result.errorMessage === undefined) return result;
      const clean = redacted(result.errorMessage, secrets);
      return clean === result.errorMessage ? result : { ...result, errorMessage: clean };
    },
  };
}

export default defineFacet((_host, self) => {
  thingHarness(self, LiteLLMProvider);
  let cachedProvider: Provider | undefined;
  self.contribute(ModelProviderCode, [
    {
      kind: LiteLLMProvider.name,
      load: async () => {
        cachedProvider ??= createWorkerLiteLLMProvider();
        return cachedProvider;
      },
    },
  ]);
});
