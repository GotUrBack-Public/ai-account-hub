# Setting up FreeLLMAPI with AI Account Hub

FreeLLMAPI is a unified inference gateway that provides an OpenAI-compatible API for various LLMs. You can use it as a custom API transport for the AI Account Hub Agent.

## Before You Begin

**First, install FreeLLMAPI on your computer.** See [FREELLMAPI-INSTALL.md](./FREELLMAPI-INSTALL.md) for detailed installation instructions covering Docker and Node.js setup, configuration, and troubleshooting.

## How It Works

FreeLLMAPI acts as a gateway/proxy that connects to various LLM providers (Claude, GPT, Gemini, etc.) through a single OpenAI-compatible API interface. AI Account Hub uses its built-in OpenAI-compatible client to communicate with your FreeLLMAPI gateway.

## Setup Steps

1. **Get your FreeLLMAPI details**:
   - Note your **Gateway Base URL** (for example `http://127.0.0.1:31415/v1` for a local gateway — the exact URL depends on your setup and operating system, so use the one your gateway reports).
   - Get your **API key** from your FreeLLMAPI dashboard or configuration.

2. **Configure the Agent API**:
   - Open **AI Account Hub**.
   - Switch to the **Agent** tab in the sidebar.
   - Open the Agent API settings (Configure API).
   - Select **FreeLLMAPI (OpenAI-compatible gateway)** from the **Provider preset** dropdown.
   - Verify the **Base URL** matches your gateway.
   - Paste your **API key**.
   - Click **Fetch models** to load available models from your gateway, or type a model ID manually.

3. **Test and save**:
   - Click **Test connection** to verify that AI Account Hub can reach your gateway.
   - Click **Save & use API**.

4. **Start chatting**:
   - The Agent will now use FreeLLMAPI for inference. Native tool calling and streaming are supported.

## Available Models

The model dropdown will populate with all models available through your FreeLLMAPI gateway. Common models include:
- `claude-3-5-sonnet` (default)
- `claude-3-5-sonnet-20241022`
- `gpt-4o-mini`
- `gpt-4o`
- `gemini-2.5-flash`

If your gateway doesn't return models, you can manually enter any valid model ID.

## Troubleshooting

- **Connection failed**: make sure the gateway is running and the port matches the Base URL. On Windows, confirm your firewall allows connections to the gateway port.
- **No models found**: some gateways require a valid API key before returning the model list. Check the key and click Fetch models again.
- **Model errors**: if the Agent fails to respond, check the FreeLLMAPI gateway logs for the specific error (for example upstream provider rate limits).
- **Rate limits**: FreeLLMAPI may impose rate limits. The Agent will automatically rotate to the next available account if a rate limit is hit.

## API Preset Details

| Property | Value |
|----------|-------|
| Preset ID | `freellmapi` |
| Default Base URL | `http://127.0.0.1:31415/v1` |
| Default Model | `claude-3-5-sonnet` |
| Requires API Key | Yes |

## Advanced Configuration

For advanced users configuring FreeLLMAPI manually:

1. **Base URL**: Must point to your FreeLLMAPI gateway's `/v1` endpoint
2. **API Key**: Store securely - it's used for the `Authorization: Bearer` header
3. **Model Selection**: Choose models supported by your upstream provider

## Browser-Based AI (Alternative)

If you prefer browser-based AI (Claude.ai, ChatGPT, etc.) instead of API-based:
- Use the regular account system in AI Account Hub
- Add accounts through the Accounts panel
- Switch between browser accounts using the provider hotkeys (Alt+1, Alt+2, etc.)

The FreeLLMAPI setup above is specifically for the **Agent** feature, which provides a unified interface for running autonomous AI operations.
