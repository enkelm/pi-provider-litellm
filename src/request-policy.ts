import type { AssistantMessage } from "@earendil-works/pi-ai";
import { isGpt6OrNewerModel, isGpt55OrNewerModel } from "./discover-core.js";
import type { LiteLLMModel, LiteLLMModelPolicy } from "./types.js";

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isReasoningItem(item: unknown): boolean {
  return typeof item === "object" && item !== null && (item as { type?: unknown }).type === "reasoning";
}

// Returns the original array reference when no normalization is needed.
function normalizeStrictToolMessages(messages: any[]): any[] {
  const normalized: any[] = [];
  let imageParts: any[] = [];
  let changed = false;
  const flushImages = (): void => {
    if (imageParts.length === 0) return;
    normalized.push({
      role: "user",
      content: [{ type: "text", text: "Attached image(s) from tool result:" }, ...imageParts],
    });
    imageParts = [];
  };

  for (const message of messages) {
    if (message.role !== "tool") flushImages();
    if (
      message.role === "assistant" &&
      Array.isArray(message.tool_calls) &&
      message.tool_calls.length > 0 &&
      message.content == null
    ) {
      normalized.push({ ...message, content: "" });
      changed = true;
    } else if (message.role === "tool" && Array.isArray(message.content)) {
      const previousImageCount = imageParts.length;
      const content = message.content
        .map((part: any) => {
          if (typeof part === "string") return part;
          if (part?.type === "text") return part.text || "";
          if (part?.type === "image_url") imageParts.push(part);
          return "";
        })
        .join("");
      normalized.push({
        ...message,
        content: content || (imageParts.length > previousImageCount ? "(see attached image)" : "(no tool output)"),
      });
      changed = true;
    } else {
      normalized.push(message);
    }
  }
  flushImages();
  return changed ? normalized : messages;
}

// Visibility fields suppress duplicate Kimi reasoning without changing the
// model-specific generation control selected by pi-ai.
const REASONING_VISIBILITY_DEFAULTS: Record<string, unknown> = {
  include_reasoning: false,
  reasoning_content: false,
  merge_reasoning_content_in_choices: true,
};
const REASONING_REQUEST_KEYS = [
  "reasoning",
  "reasoning_effort",
  ...Object.keys(REASONING_VISIBILITY_DEFAULTS),
  "thinking",
];

export function prepareLiteLLMRequestPayload(
  payload: Record<string, unknown>,
  model: LiteLLMModel | undefined,
  modelPolicy: LiteLLMModelPolicy | undefined,
): Record<string, unknown> | undefined {
  const modelId = model?.id;
  const api = model?.api;
  const openAIApi = api ?? "openai-completions";
  let next: Record<string, unknown> | undefined;
  const update = (key: string, value: unknown): void => {
    if (payload[key] !== undefined) return;
    next ??= { ...payload };
    next[key] = value;
  };

  if (openAIApi === "openai-completions" && modelPolicy?.suppressReasoningVisibility) {
    for (const [key, value] of Object.entries(REASONING_VISIBILITY_DEFAULTS)) update(key, value);
  }

  // GPT-5.5 and later reject reasoning alongside function tools on Chat Completions.
  // Drop it until the gateway serves /v1/responses for the route. Discovery decides
  // from deployment evidence; only a model with no backend evidence uses its route name.
  const routeOnlyId = model?.litellmBackendFamily === undefined ? modelId : undefined;
  if (
    openAIApi === "openai-completions" &&
    (modelPolicy?.dropToolReasoning === true || (routeOnlyId !== undefined && isGpt55OrNewerModel(routeOnlyId))) &&
    Array.isArray(payload.tools) &&
    payload.tools.length > 0
  ) {
    for (const key of REASONING_REQUEST_KEYS) {
      if (payload[key] === undefined) continue;
      next ??= { ...payload };
      delete next[key];
    }
    // Send the model's own off effort when it declares one. GPT-6 also rejects an
    // omitted effort (it falls back to its default), and its error names `none` as
    // the fix, so it gets `none` even without carrier evidence for an off level.
    const declaredOff = model?.thinkingLevelMap?.off;
    const explicitOff =
      modelPolicy?.explicitToolReasoningOff === true || (routeOnlyId !== undefined && isGpt6OrNewerModel(routeOnlyId));
    const off = typeof declaredOff === "string" ? declaredOff : explicitOff ? "none" : undefined;
    if (off !== undefined && (next ?? payload).reasoning_effort !== off) {
      next ??= { ...payload };
      next.reasoning_effort = off;
    }
    const include = (next ?? payload).include;
    if (Array.isArray(include) && include.includes("reasoning.encrypted_content")) {
      next ??= { ...payload };
      const filteredInclude = include.filter((value) => value !== "reasoning.encrypted_content");
      if (filteredInclude.length === 0) delete next.include;
      else next.include = filteredInclude;
    }
    // Prior turns may have replayed reasoning items (with encrypted_content)
    // into the input; they are rejected once reasoning is stripped.
    const input = (next ?? payload).input;
    if (Array.isArray(input) && input.some(isReasoningItem)) {
      next ??= { ...payload };
      next.input = input.filter((item) => !isReasoningItem(item));
    }
  }

  // Moonshot/Kimi applies strict OpenAI schema validation: assistant tool calls
  // must carry string content, and tool results must be plain text. This outbound
  // rewrite requires the deployment-backed policy; route text is not evidence.
  if (openAIApi === "openai-completions" && modelPolicy?.normalizeStrictToolMessages) {
    const messages = (next ?? payload).messages;
    if (Array.isArray(messages)) {
      const normalized = normalizeStrictToolMessages(messages);
      if (normalized !== messages) {
        next ??= { ...payload };
        next.messages = normalized;
      }
    }
  }

  if (
    (openAIApi === "openai-completions" || openAIApi === "openai-responses") &&
    modelPolicy?.normalizeGeminiReasoningEffort
  ) {
    const currentPayload = next ?? payload;
    if (typeof currentPayload.reasoning_effort === "string") {
      const lower = currentPayload.reasoning_effort.toLowerCase();
      if (currentPayload.reasoning_effort !== lower) {
        next ??= { ...payload };
        next.reasoning_effort = lower;
      }
    }

    const reasoningPayload = next ?? payload;
    if (isPlainObject(reasoningPayload.reasoning) && typeof reasoningPayload.reasoning.effort === "string") {
      const lower = reasoningPayload.reasoning.effort.toLowerCase();
      if (reasoningPayload.reasoning.effort !== lower) {
        next ??= { ...payload };
        next.reasoning = {
          ...(next.reasoning as Record<string, unknown>),
          effort: lower,
        };
      }
    }
  }

  return next;
}

export function normalizeThinkTags(
  message: AssistantMessage,
  litellmProviderNames: Set<string>,
  model: LiteLLMModel | undefined,
): AssistantMessage | undefined {
  if (
    !litellmProviderNames.has(message.provider) ||
    (model?.api !== undefined && model.api !== "openai-completions") ||
    !model?.litellmPolicy?.normalizeThinkTags
  )
    return;

  let changed = false;
  const content: AssistantMessage["content"] = [];
  const appendText = (text: string): void => {
    if (!text) return;
    const last = content.at(-1);
    if (last?.type === "text") {
      last.text += text;
      return;
    }
    content.push({ type: "text", text });
  };
  const appendThinking = (thinking: string): void => {
    if (!thinking) return;
    const last = content.at(-1);
    if (last?.type === "thinking") {
      last.thinking += thinking;
      return;
    }
    content.push({ type: "thinking", thinking });
  };

  for (let blockIndex = 0; blockIndex < message.content.length; blockIndex++) {
    const block = message.content[blockIndex];
    if (block.type !== "text") {
      content.push(block);
      continue;
    }

    let index = 0;
    while (index < block.text.length) {
      const start = block.text.indexOf("<think>", index);
      if (start === -1) {
        appendText(block.text.slice(index));
        break;
      }

      changed = true;
      appendText(block.text.slice(index, start));
      const thinkingStart = start + "<think>".length;
      const end = block.text.indexOf("</think>", thinkingStart);
      if (end === -1) {
        const isBeforeNonTextContent = message.content
          .slice(blockIndex + 1)
          .some((nextBlock) => nextBlock.type !== "text");
        if (isBeforeNonTextContent) appendThinking(block.text.slice(thinkingStart));
        else appendText(block.text.slice(thinkingStart));
        index = block.text.length;
        break;
      }

      appendThinking(block.text.slice(thinkingStart, end));
      index = end + "</think>".length;
    }
  }

  if (!changed) return;
  return { ...message, content };
}
