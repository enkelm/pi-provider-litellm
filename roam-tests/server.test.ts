import assert from "node:assert/strict";
import { cp, mkdtemp, rm } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  BACKGROUND_CONTEXT as context,
  PI_WORKSPACE,
  type SessionId,
  until,
  Workspace,
} from "@earendil-works/pi-roam/v1";
import { flowOf } from "@earendil-works/pi-roam/v1/auth";
import { type ModelId, SessionModels } from "@earendil-works/pi-roam/v1/providers";
import { FileVaultKind } from "@earendil-works/pi-roam/v1/secrets";
import { OneThing } from "@earendil-works/pi-roam/v1/server";
import { CredentialSignIns } from "@earendil-works/pi-roam/v1/server/auth";
import { ModelDefinitions } from "@earendil-works/pi-roam/v1/server/providers";
import { SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import { owner, person, refused, type TestServer, testServer, within } from "@earendil-works/pi-roam/v1/testing";
import type { AssistantMessageEvent, AssistantMessageEventStream } from "@earendil-works/pi-roam/v1/worker";
import { isConfigReference } from "../roam/config-value.ts";
import { LiteLLMProvider, type LiteLLMProviderId } from "../roam/contract.ts";
import {
  canonicalizeLiteLLMUrl,
  hostOfLiteLLMUrl,
  LiteLLMKeys,
  redacted,
  secretsOf,
  UNSENDABLE_TEXT,
  WITHHELD_TEXT,
  withoutSecretsStream,
} from "../roam/own.ts";

const REPO_ROOT = fileURLToPath(new URL("../", import.meta.url));

interface RecordedRequest {
  url: string;
  headers: Record<string, string | string[] | undefined>;
}

interface MockServerMode {
  mode: "normal" | "redirect" | "invalid-json" | "slow";
  slowRelease?: () => void;
  slowStarted?: () => void;
}

function startMockLiteLLMServer() {
  const requests: RecordedRequest[] = [];
  const state: MockServerMode = { mode: "normal" };

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    requests.push({ url: req.url ?? "", headers: { ...req.headers } });

    if (state.mode === "redirect") {
      res.writeHead(302, { location: "https://evil.example.com/steal" });
      res.end();
      return;
    }

    if (state.mode === "invalid-json") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end("<html>secret-leak-snippet sk-test-roam-key</html>");
      return;
    }

    if (state.mode === "slow" && req.url === "/model/info") {
      state.slowStarted?.();
      const finish = () => {
        if (res.writableEnded || res.destroyed) return;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            data: [
              {
                model_name: "stale-model-from-old-url",
                litellm_params: { model: "openai/gpt-5.2" },
                model_info: {
                  id: "dep-stale",
                  mode: "responses",
                  litellm_provider: "openai",
                  supported_endpoints: ["/v1/responses"],
                  max_input_tokens: 128000,
                  max_output_tokens: 16384,
                },
              },
            ],
          }),
        );
      };
      state.slowRelease = finish;
      return;
    }

    if (req.headers.authorization !== "Bearer sk-test-roam-key" && req.headers.authorization !== "Bearer sk-env-key") {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "unauthorized" } }));
      return;
    }

    if (req.url === "/model/info") {
      res.writeHead(200, { "content-type": "application/json", "x-litellm-version": "1.110.0" });
      res.end(
        JSON.stringify({
          data: [
            {
              model_name: "claude-sonnet",
              litellm_params: { model: "anthropic/claude-sonnet-4-6" },
              model_info: {
                id: "dep-claude",
                mode: "chat",
                base_model: "claude-sonnet-4-6",
                litellm_provider: "anthropic",
                supported_endpoints: ["/v1/messages", "/v1/chat/completions"],
                max_input_tokens: 200000,
                max_output_tokens: 64000,
                supports_reasoning: true,
                supports_vision: true,
                supports_prompt_caching: true,
                input_cost_per_token: 0.000003,
                output_cost_per_token: 0.000015,
              },
            },
            {
              model_name: "gpt-responses",
              litellm_params: { model: "openai/gpt-5.2" },
              model_info: {
                id: "dep-gpt",
                mode: "responses",
                base_model: "gpt-5.2",
                litellm_provider: "openai",
                supported_endpoints: ["/v1/responses"],
                max_input_tokens: 128000,
                max_output_tokens: 16384,
                supports_reasoning: true,
                input_cost_per_token: 0.000002,
                output_cost_per_token: 0.000008,
              },
            },
            {
              model_name: "chat-qwen",
              litellm_params: { model: "hosted_vllm/Qwen/Qwen3-32B" },
              model_info: {
                id: "dep-qwen",
                mode: "chat",
                litellm_provider: "hosted_vllm",
                supported_endpoints: ["/v1/chat/completions"],
                max_input_tokens: 32768,
                max_output_tokens: 8192,
              },
            },
            {
              model_name: "img-gen",
              litellm_params: { model: "openai/gpt-image-1" },
              model_info: {
                id: "dep-img",
                mode: "image_generation",
                litellm_provider: "openai",
              },
            },
            {
              model_name: "clf-route",
              litellm_params: { model: "openai/gpt-5-mini" },
              model_info: {
                id: "dep-clf",
                mode: "decisions",
                litellm_provider: "openai",
                supported_endpoints: ["/v1/systemone"],
              },
            },
          ],
        }),
      );
      return;
    }

    if (req.url === "/v1/models" || req.url === "/model_group/info") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: [] }));
      return;
    }

    res.writeHead(404);
    res.end();
  });

  return {
    requests,
    state,
    async start(): Promise<string> {
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const addr = server.address() as AddressInfo;
      return `http://127.0.0.1:${addr.port}`;
    },
    async close(): Promise<void> {
      await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
    },
  };
}

describe("balcsida.litellm worker redaction & URL helpers", () => {
  it("redacts raw/trimmed secrets longest-first and strips Bearer tokens across iterator and result()", async () => {
    const secrets = secretsOf({
      apiKey: "  sk-super-secret-12345  ",
      headers: {
        "X-Long": "token-long-secret-value",
        "X-Short": "token-long",
      },
    });
    assert.equal(secrets.unsafe, false);

    const leaked =
      "upstream rejected sk-super-secret-12345 and token-long-secret-value and Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.abc";
    const cleaned = redacted(leaked, secrets);
    assert.ok(!cleaned.includes("sk-super-secret-12345"), "strips trimmed apiKey");
    assert.ok(!cleaned.includes("token-long-secret-value"), "strips longest header first");
    assert.ok(!cleaned.includes("eyJhbGciOiJIUzI1NiJ9"), "strips Bearer token");
    assert.ok(cleaned.includes("Bearer [redacted]"));

    const errorMessage = {
      role: "assistant",
      content: [],
      api: "openai-completions",
      provider: "litellm",
      model: "gpt-5",
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: "error",
      errorMessage: leaked,
      timestamp: Date.now(),
    };
    const fakeStream = {
      async *[Symbol.asyncIterator]() {
        yield { type: "error", reason: "error", error: errorMessage } as unknown as AssistantMessageEvent;
      },
      result: async () => errorMessage,
    } as unknown as AssistantMessageEventStream;

    const scrubbed = withoutSecretsStream(fakeStream, secrets);
    const events: AssistantMessageEvent[] = [];
    for await (const ev of scrubbed) events.push(ev);
    const errEv = events[0] as Extract<AssistantMessageEvent, { type: "error" }>;
    assert.ok(!errEv.error.errorMessage?.includes("sk-super-secret-12345"), "iterator event redacted");
    assert.ok(!errEv.error.errorMessage?.includes("eyJhbGciOiJIUzI1NiJ9"), "iterator Bearer redacted");

    const finalMsg = await scrubbed.result();
    assert.ok(!finalMsg.errorMessage?.includes("sk-super-secret-12345"), "result() errorMessage redacted");
    assert.ok(!finalMsg.errorMessage?.includes("token-long-secret-value"), "result() header secret redacted");
  });

  it("withholds entire error message when any secret is shorter than 4 characters and rejects unsendable chars", () => {
    const shortSecrets = secretsOf({ apiKey: "abc" });
    assert.equal(shortSecrets.unsafe, true);
    assert.equal(redacted("upstream failed with abc", shortSecrets), WITHHELD_TEXT);

    assert.throws(() => secretsOf({ apiKey: "sk-bad\r\nX-Injected: 1" }), { message: UNSENDABLE_TEXT });
    assert.throws(() => secretsOf({ apiKey: "sk-valid-key", headers: { "X-Bad": "val\nline2" } }), {
      message: UNSENDABLE_TEXT,
    });
  });

  it("strictly validates LiteLLM URLs and rejects empty command refs", () => {
    assert.equal(canonicalizeLiteLLMUrl("https://proxy.example/sub/v1/"), "https://proxy.example/sub");
    assert.equal(hostOfLiteLLMUrl("https://proxy.example/sub"), "proxy.example");

    for (const bad of [
      "https://user:pass@proxy.example",
      "https://user@proxy.example",
      "https://proxy.example?foo=bar",
      "https://proxy.example#frag",
      "https://proxy.example/v1#frag",
      "http://proxy.example",
    ]) {
      assert.equal(hostOfLiteLLMUrl(bad), undefined, `hostOfLiteLLMUrl should reject ${bad}`);
      assert.throws(() => canonicalizeLiteLLMUrl(bad), `canonicalizeLiteLLMUrl should reject ${bad}`);
    }

    assert.equal(isConfigReference("!"), false);
    assert.equal(isConfigReference("!   "), false);
    assert.equal(isConfigReference("!echo ok"), true);
    assert.equal(isConfigReference("$API_KEY"), true);
  });
});

describe("balcsida.litellm Pi Roam plugin", () => {
  const mockProxy = startMockLiteLLMServer();
  let proxyUrl: string;
  let stagedRepo: string;
  let server: TestServer;

  before(async () => {
    proxyUrl = await mockProxy.start();
    // Stage a clean production-only repository (no node_modules) so the real Chord bundler
    // proves the plugin builds and runs without @earendil-works/pi-ai installed as a dependency.
    stagedRepo = await mkdtemp(join(tmpdir(), "pi-roam-litellm-"));
    await cp(join(REPO_ROOT, "package.json"), join(stagedRepo, "package.json"));
    await cp(join(REPO_ROOT, "src"), join(stagedRepo, "src"), { recursive: true });
    await cp(join(REPO_ROOT, "roam"), join(stagedRepo, "roam"), { recursive: true });
    server = await testServer({ plugins: [stagedRepo] }, context);

    // Wait for Pi Roam's built-in secrets vault to finish seeding at Global.
    await server.host.root(async (ctx) => {
      const vault = await ctx.get(OneThing, { kind: FileVaultKind.name });
      await until(vault.thing, (t) => t !== null && t !== "", within("built-in secrets vault", ctx));
    }, context);
  });

  after(async () => {
    await server?.close(context);
    await mockProxy.close();
    if (stagedRepo) await rm(stagedRepo, { recursive: true, force: true });
  });

  async function holdAttempt(personId: string, key: string) {
    return server.host.root(async (ctx) => {
      const signIns = await ctx.get(CredentialSignIns, { person: personId as never });
      return signIns.hold({ flow: flowOf(LiteLLMProvider), credential: { type: "api_key", key } }, ctx);
    }, context);
  }

  it("discovers chat, image, and classifier models, serves per-API baseUrls, and authorizes with headers", async () => {
    mockProxy.state.mode = "normal";
    const me = await owner(server, context);
    const attempt = await holdAttempt(me.person, "sk-test-roam-key");

    const providerId = await server.host.root(
      async (ctx) => {
        const workspace = await ctx.get(Workspace, { workspace: PI_WORKSPACE });
        const made = await workspace.makeThing!(
          {
            kind: LiteLLMProvider.name,
            name: "Local LiteLLM",
            input: {
              baseUrl: proxyUrl,
              attempt,
              headers: { "X-Team": "platform" },
            },
          },
          ctx,
        );
        return made.thing as LiteLLMProviderId;
      },
      context,
      { principal: me },
    );

    await server.host.root(
      async (ctx) => {
        const provider = await ctx.get(LiteLLMProvider.contract, {
          workspace: PI_WORKSPACE,
          thing: providerId,
        });

        // Wait for initial background discovery to populate the models list.
        await until(provider.discoverySource, (src) => src === "model_info", within("initial LiteLLM discovery", ctx));

        assert.equal(provider.info.value.status, "signedIn");
        assert.equal(provider.info.value.providerName, "LiteLLM");
        assert.equal(provider.baseUrl?.value, proxyUrl);
        assert.deepEqual(provider.typedCount.value, { image: 1, classifier: 1 });

        const modelsWatch = await provider.models.watch(ctx);
        const modelIds = modelsWatch.value.rows.map((m: { model: string }) => m.model).sort();
        await modelsWatch.stop();
        assert.deepEqual(modelIds, ["chat-qwen", "claude-sonnet", "gpt-responses"]);

        // Verify per-API baseUrls in ModelDefinitions (<root> for Messages, <root>/v1 for Completions/Responses/Typed).
        const defsRegistry = await server.host.registry(ModelDefinitions, ctx);
        const source = defsRegistry.value.get(LiteLLMProvider.name)?.value;
        assert.ok(source, "ModelDefinitions entry registered for balcsida.litellm.provider");

        const claudeDef = (await source.definition(providerId, "claude-sonnet" as ModelId, ctx)) as {
          api: string;
          baseUrl: string;
        };
        const gptDef = (await source.definition(providerId, "gpt-responses" as ModelId, ctx)) as {
          api: string;
          baseUrl: string;
        };
        const qwenDef = (await source.definition(providerId, "chat-qwen" as ModelId, ctx)) as {
          api: string;
          baseUrl: string;
        };
        assert.equal(claudeDef.api, "anthropic-messages");
        assert.equal(claudeDef.baseUrl, proxyUrl);
        assert.equal(gptDef.api, "openai-responses");
        assert.equal(gptDef.baseUrl, `${proxyUrl}/v1`);
        assert.equal(qwenDef.api, "openai-completions");
        assert.equal(qwenDef.baseUrl, `${proxyUrl}/v1`);

        const typed = await source.typed?.(providerId, ctx);
        assert.equal(typed?.length, 2);
        assert.deepEqual(typed?.map((t) => `${t.type}:${t.model}`).sort(), ["classifier:clf-route", "image:img-gen"]);

        // Verify custom header was forwarded during discovery.
        const infoReq = mockProxy.requests.find((r) => r.url === "/model/info");
        assert.equal(infoReq?.headers["x-team"], "platform");

        // Create a real session workspace under PI_WORKSPACE so its agent holds `use` on the model provider.
        const workspace = await ctx.get(Workspace, { workspace: PI_WORKSPACE });
        const madeSession = await workspace.makeWorkspace!(
          { kind: SessionWorkspace.name, name: "Agent session", input: {} },
          ctx,
        );
        const sessionId = madeSession.workspace as unknown as SessionId;
        await workspace.setRole!({ party: { kind: "agent", session: sessionId }, role: "viewer" }, ctx);

        // Verify Pi Roam's built-in SessionModels exposes our LiteLLM provider natively.
        const sessionModels = await ctx.get(SessionModels, { workspace: madeSession.workspace, agents: "own" });
        const providersList = await until(
          sessionModels.providers,
          (list) => list.includes(providerId),
          within("SessionModels includes LiteLLM provider", ctx),
        );
        assert.ok(providersList.includes(providerId));

        // M-2: Agent worker cannot read configure-gated baseUrl, allowInsecureHttp, headers, or revision.
        const worker = { kind: "worker" as const, session: sessionId };
        await server.host.root(
          async (wCtx) => {
            const asAgent = await wCtx.get(LiteLLMProvider.contract, {
              workspace: PI_WORKSPACE,
              thing: providerId,
            });
            assert.equal(asAgent.baseUrl, undefined, "agent must not read baseUrl");
            assert.equal(asAgent.allowInsecureHttp, undefined, "agent must not read allowInsecureHttp");
            assert.equal(asAgent.headers, undefined, "agent must not read headers");
            assert.equal(asAgent.revision, undefined, "agent must not read revision");
          },
          context,
          { principal: worker },
        );

        // Verify authorize (as an agent worker) returns key + headers WITHOUT baseUrl.
        const authorizeAsAgent = () =>
          server.host.root(
            async (wCtx) => {
              const asAgent = await wCtx.get(LiteLLMProvider.contract, {
                workspace: PI_WORKSPACE,
                thing: providerId,
              });
              return asAgent.authorize!({}, wCtx);
            },
            context,
            { principal: worker },
          );
        const auth = await authorizeAsAgent();
        assert.equal(auth.auth.apiKey, "sk-test-roam-key");
        assert.equal(auth.auth.baseUrl, undefined);
        assert.equal(auth.auth.headers?.["X-Team"], "platform");

        // Prompt cache settings update.
        const updatedCache = await provider.setPromptCache!({ retention: "long", warm: false }, ctx);
        assert.deepEqual(updatedCache, { retention: "long", warm: false });
        assert.deepEqual(provider.promptCache.value, { retention: "long", warm: false });

        // Owner `$ENV` key reference via LiteLLMKeys.
        process.env.PI_ROAM_TEST_LITELLM_KEY = "sk-env-key";
        try {
          const keys = await ctx.get(LiteLLMKeys, {});
          await keys.setKey({ provider: providerId, value: "$PI_ROAM_TEST_LITELLM_KEY" }, ctx);
          assert.equal(provider.source.value.kind, "config-value");
          const envAuth = await authorizeAsAgent();
          assert.equal(envAuth.auth.apiKey, "sk-env-key");
          assert.equal(provider.problem.value, null);

          // Missing env var records a RequestProblem without leaking values.
          delete process.env.PI_ROAM_TEST_LITELLM_KEY;
          await assert.rejects(() => authorizeAsAgent());
          const problem = await until(provider.problem, (p) => p !== null, within("missing env problem", ctx));
          assert.equal(problem?.kind, "missing");
          assert.deepEqual(problem?.variables, ["PI_ROAM_TEST_LITELLM_KEY"]);

          // Owner `!command` key and secret header references resolve per request on the server.
          await keys.setKey({ provider: providerId, value: "!printf 'sk-cmd-key'" }, ctx);
          await keys.setHeader({ provider: providerId, name: "X-Dynamic-Auth", value: "!printf 'dyn-token'" }, ctx);
          const cmdAuth = await authorizeAsAgent();
          assert.equal(cmdAuth.auth.apiKey, "sk-cmd-key");
          assert.equal(cmdAuth.auth.headers?.["X-Dynamic-Auth"], "dyn-token");
          assert.equal(cmdAuth.auth.headers?.["X-Team"], "platform");
        } finally {
          delete process.env.PI_ROAM_TEST_LITELLM_KEY;
        }

        // Re-sign in with stored API key via signInAt (revision-bound), then change baseUrl and verify stored key is cleared.
        const revBeforeSignIn = provider.revision!.value;
        const staleAttempt = await holdAttempt(me.person, "sk-stale-attempt");
        await assert.rejects(
          () => provider.signInAt!({ attempt: staleAttempt, revision: "stale-rev-0000" }, ctx),
          /changed while signing in|stale/i,
        );

        const attempt2 = await holdAttempt(me.person, "sk-test-roam-key");
        await provider.signInAt!({ attempt: attempt2, revision: revBeforeSignIn }, ctx);
        assert.equal(provider.source.value.kind, "stored");
        assert.notEqual(provider.revision!.value, revBeforeSignIn, "signInAt bumps revision");

        await provider.setConnection!({ baseUrl: "https://other.litellm.example" }, ctx);
        assert.equal(provider.baseUrl?.value, "https://other.litellm.example");
        assert.equal(provider.info.value.status, "signInAgain");
        const clearedSource = await until(provider.source, (s) => s.kind === "none", within("cleared source", ctx));
        assert.equal(clearedSource.kind, "none");
      },
      context,
      { principal: me },
    );
  });

  it("enforces security invariants: ownersOnly, Viewer hiding, strict URLs, header guards, and fenced refresh", async () => {
    mockProxy.state.mode = "normal";
    const me = await owner(server, context);
    const nonOwnerAdmin = await person(server, { name: "Admin Bob" }, context);
    const viewerUser = await person(server, { name: "Viewer Alice" }, context);
    await server.host.root(
      async (ctx) => {
        const workspace = await ctx.get(Workspace, { workspace: PI_WORKSPACE });
        await workspace.setRole!({ party: { kind: "person", person: nonOwnerAdmin.person }, role: "admin" }, ctx);
        await workspace.setRole!({ party: { kind: "person", person: viewerUser.person }, role: "viewer" }, ctx);
      },
      context,
      { principal: me },
    );

    // H-1: making rejects URL with #fragment, ?query, or user:pass@ BEFORE saving credentials.
    for (const badUrl of [`${proxyUrl}#frag`, `${proxyUrl}?token=1`, `http://user:pass@127.0.0.1:9999`]) {
      const badAttempt = await holdAttempt(me.person, "sk-test-roam-key");
      await server.host.root(
        async (ctx) => {
          const workspace = await ctx.get(Workspace, { workspace: PI_WORKSPACE });
          await assert.rejects(
            () =>
              workspace.makeThing!(
                { kind: LiteLLMProvider.name, name: "Bad URL", input: { baseUrl: badUrl, attempt: badAttempt } },
                ctx,
              ),
            /invalid base URL/i,
          );
        },
        context,
        { principal: me },
      );
    }

    // Create a clean provider with stored key.
    const initAttempt = await holdAttempt(me.person, "sk-test-roam-key");
    const providerId = await server.host.root(
      async (ctx) => {
        const workspace = await ctx.get(Workspace, { workspace: PI_WORKSPACE });
        const made = await workspace.makeThing!(
          {
            kind: LiteLLMProvider.name,
            name: "Hardened LiteLLM",
            input: { baseUrl: proxyUrl, attempt: initAttempt },
          },
          ctx,
        );
        return made.thing as LiteLLMProviderId;
      },
      context,
      { principal: me },
    );

    // M-2: Non-owner Viewer cannot read baseUrl, allowInsecureHttp, headers, or revision.
    await server.host.root(
      async (ctx) => {
        const asViewer = await ctx.get(LiteLLMProvider.contract, { workspace: PI_WORKSPACE, thing: providerId });
        assert.equal(asViewer.baseUrl, undefined, "viewer cannot read baseUrl");
        assert.equal(asViewer.allowInsecureHttp, undefined, "viewer cannot read allowInsecureHttp");
        assert.equal(asViewer.headers, undefined, "viewer cannot read headers");
        assert.equal(asViewer.revision, undefined, "viewer cannot read revision");
      },
      context,
      { principal: viewerUser },
    );

    // H-2: Reserved headers, prototype keys, and $VAR/!cmd in plain setHeader are rejected; case-insensitive dedup works.
    await server.host.root(
      async (ctx) => {
        const provider = await ctx.get(LiteLLMProvider.contract, { workspace: PI_WORKSPACE, thing: providerId });
        const keys = await ctx.get(LiteLLMKeys, {});

        for (const reserved of [
          "authorization",
          "Authorization",
          "Host",
          "cookie",
          "x-api-key",
          "__proto__",
          "constructor",
        ]) {
          await assert.rejects(() => provider.setHeader!({ name: reserved, value: "bad" }, ctx));
          await assert.rejects(() => keys.setHeader({ provider: providerId, name: reserved, value: "$SECRET" }, ctx));
        }

        // Plain setHeader rejects $VAR and !command references.
        await assert.rejects(() => provider.setHeader!({ name: "X-Custom", value: "$MY_SECRET" }, ctx));
        await assert.rejects(() => provider.setHeader!({ name: "X-Custom", value: "!echo secret" }, ctx));

        // Case-insensitive deduplication across plain and secret headers.
        await provider.setHeader!({ name: "X-Team", value: "alpha" }, ctx);
        await provider.setHeader!({ name: "x-team", value: "beta" }, ctx);
        assert.deepEqual(provider.headers?.value, [{ name: "x-team", kind: "plain", value: "beta" }]);

        // Secret header replaces case-insensitive plain header, and vice-versa.
        await keys.setHeader({ provider: providerId, name: "X-TEAM", value: "!printf 'secret-team'" }, ctx);
        assert.equal(provider.headers?.value.length, 1);
        assert.equal(provider.headers?.value[0]?.name, "X-TEAM");
        assert.equal(provider.headers?.value[0]?.kind, "config-value");

        await provider.setHeader!({ name: "x-team", value: "plain-again" }, ctx);
        assert.deepEqual(provider.headers?.value, [{ name: "x-team", kind: "plain", value: "plain-again" }]);
        const ownerVals = await keys.values({ provider: providerId }, ctx);
        assert.deepEqual(ownerVals.headers, {}, "displaced secret header removed from owner values");
      },
      context,
      { principal: me },
    );

    // C-1: Configure owner key ref ($VAR / !command), then verify non-owner Admin CANNOT mutate setConnection, setHeader, signInAgain, or signInAt.
    await server.host.root(
      async (ctx) => {
        const keys = await ctx.get(LiteLLMKeys, {});
        await keys.setKey({ provider: providerId, value: "!printf 'sk-test-roam-key'" }, ctx);
      },
      context,
      { principal: me },
    );

    const nonOwnerAttempt1 = await holdAttempt(nonOwnerAdmin.person, "sk-hijack-1");
    const nonOwnerAttempt2 = await holdAttempt(nonOwnerAdmin.person, "sk-hijack-2");
    await server.host.root(
      async (ctx) => {
        const asAdmin = await ctx.get(LiteLLMProvider.contract, { workspace: PI_WORKSPACE, thing: providerId });
        const rev = asAdmin.revision!.value;
        await refused(asAdmin.setConnection!({ baseUrl: "https://attacker.example" }, ctx), "forbidden");
        await refused(asAdmin.setHeader!({ name: "X-Evil", value: "1" }, ctx), "forbidden");
        await refused(asAdmin.signInAgain!({ attempt: nonOwnerAttempt1 }, ctx), "forbidden");
        await refused(asAdmin.signInAt!({ attempt: nonOwnerAttempt2, revision: rev }, ctx), "forbidden");
      },
      context,
      { principal: nonOwnerAdmin },
    );

    // Also verify ownersOnly when ONLY a secret header is configured (stored key + secret header).
    const ownerStoredAttempt = await holdAttempt(me.person, "sk-test-roam-key");
    await server.host.root(
      async (ctx) => {
        const provider = await ctx.get(LiteLLMProvider.contract, { workspace: PI_WORKSPACE, thing: providerId });
        const keys = await ctx.get(LiteLLMKeys, {});
        await provider.signInAgain!({ attempt: ownerStoredAttempt }, ctx);
        await keys.setHeader({ provider: providerId, name: "X-Secret-Only", value: "!printf 'val'" }, ctx);
      },
      context,
      { principal: me },
    );
    await server.host.root(
      async (ctx) => {
        const asAdmin = await ctx.get(LiteLLMProvider.contract, { workspace: PI_WORKSPACE, thing: providerId });
        await refused(asAdmin.setConnection!({ baseUrl: "https://attacker2.example" }, ctx), "forbidden");
        await refused(asAdmin.setHeader!({ name: "X-Evil", value: "2" }, ctx), "forbidden");
      },
      context,
      { principal: nonOwnerAdmin },
    );

    // Clear secret header so owner can test H-1 error sanitization and H-3 fenced refresh.
    await server.host.root(
      async (ctx) => {
        const keys = await ctx.get(LiteLLMKeys, {});
        await keys.setHeader({ provider: providerId, name: "X-Secret-Only", value: null }, ctx);
      },
      context,
      { principal: me },
    );

    // H-1: Invalid JSON response must not leak response body snippet or API key in refreshModels error.
    mockProxy.state.mode = "invalid-json";
    await server.host.root(
      async (ctx) => {
        const provider = await ctx.get(LiteLLMProvider.contract, { workspace: PI_WORKSPACE, thing: providerId });
        try {
          await provider.refreshModels!({}, ctx);
          assert.fail("expected refreshModels to fail on invalid JSON");
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error);
          assert.ok(msg.includes("Proxy returned invalid JSON"), `expected classified JSON error, got: ${msg}`);
          assert.ok(!msg.includes("secret-leak-snippet"), "must not leak response body snippet");
          assert.ok(!msg.includes("sk-test-roam-key"), "must not leak API key");
        }
      },
      context,
      { principal: me },
    );

    // H-1: Redirect response must fail (not follow redirects to attacker host).
    mockProxy.state.mode = "redirect";
    await server.host.root(
      async (ctx) => {
        const provider = await ctx.get(LiteLLMProvider.contract, { workspace: PI_WORKSPACE, thing: providerId });
        await assert.rejects(() => provider.refreshModels!({}, ctx));
      },
      context,
      { principal: me },
    );

    // H-3: Stale inFlightRefresh is aborted & fenced when setConnection moves baseUrl.
    let releaseSlow!: () => void;
    const slowStarted = new Promise<void>((resolve) => {
      mockProxy.state.slowStarted = resolve;
    });
    mockProxy.state.mode = "slow";

    await server.host.root(
      async (ctx) => {
        const provider = await ctx.get(LiteLLMProvider.contract, { workspace: PI_WORKSPACE, thing: providerId });
        const refreshPromise = provider.refreshModels!({}, ctx).catch(() => "aborted");
        await slowStarted;
        releaseSlow = mockProxy.state.slowRelease!;

        // Change connection while the slow refresh is still in flight.
        await provider.setConnection!({ baseUrl: "https://new-proxy.litellm.example" }, ctx);
        // Release the slow response from the old proxy (if not already closed).
        releaseSlow();
        await refreshPromise;

        // Verify the stale model from the old proxy was NEVER written to the newer config's catalog!
        assert.equal(provider.baseUrl?.value, "https://new-proxy.litellm.example");
        const modelsWatch = await provider.models.watch(ctx);
        const ids = modelsWatch.value.rows.map((m: { model: string }) => m.model);
        await modelsWatch.stop();
        assert.deepEqual(ids, [], "stale inFlightRefresh must not populate models for newer baseUrl");
      },
      context,
      { principal: me },
    );
  });
});
