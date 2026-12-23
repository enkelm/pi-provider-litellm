# LiteLLM

LiteLLM proxy model provider for Pi Roam with live model discovery, multi-protocol routing (`anthropic-messages`, `openai-completions`, `openai-responses`), image generation, and classifier models.

## Features

- **Live model discovery**: queries `/model/info`, `/model_group/info`, `/v1/models`, and `/health` on your LiteLLM proxy, enriching models with Pi's built-in catalog metadata and refreshing periodically (or on demand from Settings).
- **Multi-protocol routing**: automatically routes Claude/Anthropic deployments through native Messages (`<proxy>`) and OpenAI/other deployments through Completions or Responses (`<proxy>/v1`) from a single provider.
- **Image & classifier models**: discovers `image_generation` and `evaluation`/`decisions` routes and exposes them to Pi Roam's `TypedModels` tools.
- **Secrets & dynamic references**: stores API keys in Pi Roam Secrets, and lets Pi owners configure `$ENV` / `${ENV}` or `!command` references for the API key and custom headers.
- **LiteLLM request policies**: applies deployment-evidenced request/response normalizations (Moonshot strict tool messages, `<think>` tag unwrapping, Gemini reasoning effort casing, and GPT-5.5+/6 Chat tool-reasoning handling).

## Setup

In any place's **Settings → + New → Model provider → LiteLLM**:

1. Enter your LiteLLM proxy URL (e.g. `https://litellm.example.com`).
2. Sign in with your LiteLLM API key (or, as an owner, enter a `$LITELLM_API_KEY` or `!command` reference).
3. Choose **Make** — Pi Roam discovers your proxy's models automatically.
