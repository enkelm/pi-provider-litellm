import {
  arr,
  bool,
  editor,
  type IdOf,
  map,
  method,
  nul,
  num,
  obj,
  oneOf,
  opt,
  type Static,
  str,
  union,
} from "@earendil-works/pi-roam/v1";
import { AttemptId } from "@earendil-works/pi-roam/v1/auth";
import {
  HeaderName,
  HeaderShown,
  LoginSourceInfo,
  ModelProvider,
  RequestProblem,
} from "@earendil-works/pi-roam/v1/providers";
import { messages } from "./messages.ts";
import { litellmPlugin } from "./plugin.ts";

export { messages } from "./messages.ts";

export const DiscoverySourceSchema = oneOf("model_info", "models_list", "health");
export type DiscoverySourceValue = Static<typeof DiscoverySourceSchema>;

export const TypedModelCounts = obj({
  image: num(),
  classifier: num(),
});
export type TypedModelCounts = Static<typeof TypedModelCounts>;

export const LiteLLMInput = obj({
  baseUrl: str({ min: 1, max: 2000 }),
  allowInsecureHttp: opt(bool()),
  attempt: opt(AttemptId),
  keyValue: opt(str({ min: 1, max: 4000 })),
  headers: opt(map(str({ max: 8000 }))),
});
export type LiteLLMInput = Static<typeof LiteLLMInput>;

export const LiteLLMProvider = litellmPlugin.thing("provider", {
  implements: ModelProvider,
  version: 1,
  make: { atLeast: editor, for: "people" },
  input: LiteLLMInput,
  state: {
    baseUrl: str(),
    allowInsecureHttp: bool(),
    source: LoginSourceInfo,
    headers: arr(HeaderShown),
    problem: RequestProblem,
    discoverySource: union([DiscoverySourceSchema, nul()]),
    typedCount: TypedModelCounts,
    revision: str({ max: 64 }),
  },
  methods: {
    setConnection: method(
      obj({
        baseUrl: str({ min: 1, max: 2000 }),
        allowInsecureHttp: opt(bool()),
      }),
      nul(),
    ),
    setHeader: method(
      obj({
        name: HeaderName,
        value: union([str({ max: 8000 }), nul()]),
      }),
      nul(),
    ),
    signInAt: method(
      obj({
        attempt: AttemptId,
        revision: str({ max: 64 }),
      }),
      nul(),
    ),
  },
  ticks: {
    configure: {
      label: messages.message("tickConfigure"),
      for: "people",
      gives: ["read", "baseUrl", "allowInsecureHttp", "headers", "revision", "setConnection", "setHeader", "signInAt"],
    },
  },
});

export type LiteLLMProviderId = IdOf<typeof LiteLLMProvider>;
export const LiteLLMProviderId = str<LiteLLMProviderId>();
