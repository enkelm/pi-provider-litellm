import type { LiteLLMApi } from "../src/types.js";
import { canonicalizeLiteLLMUrl } from "./own.ts";

export function resolveModelBaseUrl(baseUrl: string, api: LiteLLMApi, allowInsecureHttp = false): string {
  const root = canonicalizeLiteLLMUrl(baseUrl, allowInsecureHttp);
  return api === "anthropic-messages" ? root : `${root}/v1`;
}

export function proxyV1BaseUrl(baseUrl: string, allowInsecureHttp = false): string {
  return `${canonicalizeLiteLLMUrl(baseUrl, allowInsecureHttp)}/v1`;
}
