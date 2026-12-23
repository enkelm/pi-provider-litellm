import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { BACKGROUND_CONTEXT as context, type EpochMs } from "@earendil-works/pi-roam/v1";
import type {
  HeaderShown,
  LoginSourceInfo,
  ModelId,
  ModelInfo,
  ModelProviderInfo,
  ModelsRefreshedAt,
  PromptCache,
  RequestProblem,
} from "@earendil-works/pi-roam/v1/providers";
import { ids } from "@earendil-works/pi-roam/v1/testing";
import {
  type PageStandIns,
  pageStandIns,
  type StandInValue,
  standIn,
  standInValue,
} from "@earendil-works/pi-roam/v1/testing/page";
import { PageView, usePageView } from "@earendil-works/pi-roam/v1/web";
import { waitFor } from "@testing-library/dom";
import { type DiscoverySourceValue, LiteLLMProvider, type TypedModelCounts } from "../roam/contract.ts";
import { litellmPlugin } from "../roam/plugin.ts";
import litellmWeb from "../roam/web.tsx";

const pi = ids.workspace("pi");
const providerThing = ids.thing("litellm-1", LiteLLMProvider);

function Page() {
  return <PageView current page={usePageView()} />;
}

describe("balcsida.litellm page facet", () => {
  let page: PageStandIns;
  let infoVal: StandInValue<ModelProviderInfo>;
  let refreshedVal: StandInValue<ModelsRefreshedAt>;
  let promptCacheVal: StandInValue<PromptCache>;
  let baseUrlVal: StandInValue<string>;
  let allowInsecureVal: StandInValue<boolean>;
  let sourceVal: StandInValue<LoginSourceInfo>;
  let headersVal: StandInValue<HeaderShown[]>;
  let problemVal: StandInValue<RequestProblem>;
  let discoverySourceVal: StandInValue<DiscoverySourceValue | null>;
  let typedCountVal: StandInValue<TypedModelCounts>;
  let revisionVal: StandInValue<string>;
  let refreshCalls: number;

  const sampleModels: ModelInfo[] = [
    {
      model: "claude-sonnet" as ModelId,
      name: "Claude Sonnet 4.6",
      reasoning: true,
      contextWindow: 200000,
      cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
    },
  ];

  async function mountWithTicks(ticks: readonly string[]) {
    page = await pageStandIns(
      {
        tree: {
          workspace: pi,
          kind: ids.kind("pi.things.pi"),
          name: "Global",
          things: [
            {
              thing: providerThing,
              kind: LiteLLMProvider.name,
              name: "Company LiteLLM",
              ticks: [...ticks],
            },
          ],
        },
        serve: [
          standIn(LiteLLMProvider, ({ self }) => ({
            info: infoVal.watch(self),
            models: standInValue({
              rows: sampleModels,
              moreBefore: false,
              moreAfter: false,
            }).watch(self),
            modelsRefreshedAt: refreshedVal.watch(self),
            promptCache: promptCacheVal.watch(self),
            baseUrl: () => baseUrlVal.watch(self),
            allowInsecureHttp: () => allowInsecureVal.watch(self),
            source: sourceVal.watch(self),
            headers: () => headersVal.watch(self),
            problem: problemVal.watch(self),
            discoverySource: discoverySourceVal.watch(self),
            typedCount: typedCountVal.watch(self),
            revision: () => revisionVal.watch(self),
            authorize: async () => ({ auth: { apiKey: "sk-test" }, source: "API key" }),
            refreshModels: async () => {
              refreshCalls += 1;
              return null;
            },
            signInAgain: async () => null,
            signInAt: async () => null,
            setPromptCache: async (patch) => {
              const next = {
                retention: patch.retention ?? promptCacheVal.value.retention,
                warm: patch.warm ?? promptCacheVal.value.warm,
              };
              promptCacheVal.set(next);
              return next;
            },
            setConnection: async ({ baseUrl, allowInsecureHttp }) => {
              baseUrlVal.set(baseUrl);
              if (allowInsecureHttp !== undefined) allowInsecureVal.set(allowInsecureHttp);
              revisionVal.set(`rev-${Date.now()}`);
              return null;
            },
            setHeader: async () => null,
          })),
        ],
        facets: [{ name: litellmPlugin.name, facet: litellmWeb }],
        builtIns: ["things", "providers", "auth"],
        address: `/w/${pi}/t/${providerThing}/settings`,
      },
      context,
    );
    page.render(<Page />);
  }

  beforeEach(async () => {
    refreshCalls = 0;
    infoVal = standInValue<ModelProviderInfo>({
      providerType: "litellm" as ModelProviderInfo["providerType"],
      providerName: "LiteLLM",
      method: "api_key",
      status: "signedIn",
      catalog: { kind: "listed" },
    });
    refreshedVal = standInValue<ModelsRefreshedAt>({
      kind: "refreshed",
      at: Date.now() as EpochMs,
    });
    promptCacheVal = standInValue<PromptCache>({ retention: "short", warm: true });
    baseUrlVal = standInValue("https://litellm.example.com");
    allowInsecureVal = standInValue(false);
    sourceVal = standInValue<LoginSourceInfo>({ kind: "stored" });
    headersVal = standInValue<HeaderShown[]>([{ name: "X-Team", kind: "plain", value: "platform" }]);
    problemVal = standInValue<RequestProblem>(null);
    discoverySourceVal = standInValue<DiscoverySourceValue | null>("model_info");
    typedCountVal = standInValue<TypedModelCounts>({ image: 1, classifier: 2 });
    revisionVal = standInValue("rev-1");
  });

  afterEach(async () => {
    if (page !== undefined) await page.close(context);
  });

  it("renders LiteLLM settings with proxy address, key source, headers, and discovery summary for configure callers", async () => {
    await mountWithTicks(["read", "manage", "configure"]);

    await waitFor(() => {
      assert.ok(document.querySelector("[data-litellm-settings]"), "renders settings root");
      assert.ok(document.querySelector("[data-litellm-address]"), "renders address row for configure tick");
    });

    const text = document.body.textContent ?? "";
    assert.ok(text.includes("https://litellm.example.com"), "shows proxy baseUrl");
    assert.ok(text.includes("Stored API key"), "shows key source");
    assert.ok(text.includes("1 header"), "shows configured header count");
    assert.ok(text.includes("model_info"), "shows discovery source");
    assert.ok(text.includes("1 image model · 2 classifier models"), "shows image and classifier summary");
    assert.equal(refreshCalls, 0);
  });

  it("hides configure-gated proxy address and headers when caller only has read tick", async () => {
    await mountWithTicks(["read"]);

    await waitFor(() => {
      assert.ok(document.querySelector("[data-litellm-settings]"), "renders settings root");
    });

    assert.equal(document.querySelector("[data-litellm-address]"), null, "hides address row");
    assert.equal(document.querySelector("[data-litellm-headers]"), null, "hides headers row");
    const text = document.body.textContent ?? "";
    assert.ok(!text.includes("https://litellm.example.com"), "does not leak proxy baseUrl");
  });
});
