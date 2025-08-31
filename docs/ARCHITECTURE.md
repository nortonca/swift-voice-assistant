# Swift Voice Assistant – Architecture and Operations

This document explains how the Swift voice assistant works end-to-end: request flow, models, tool calling, MCP integration, environment configuration, logging, and extension points.

## High-Level Overview

1. User audio is uploaded to a Next.js API route (`app/api/route.ts`).
2. Audio is transcribed into text using Groq’s Whisper model.
3. The LLM (Kimi K2 Instruct on Groq) generates a response. If real-time data is needed, the LLM may call tools.
4. Tool calls are executed (built-in tools or MCP tools), their results are fed back to the LLM, and a final response is produced.
5. The final response is synthesized to speech using Cartesia Sonic Turbo and streamed back to the client.

## Request Lifecycle

1. Receive multipart form data with either a text input or audio file input.
2. Transcription
   - Uses Groq Audio Transcriptions (`whisper-large-v3-turbo`).
   - Falls back safely if audio is invalid.
3. LLM + Tools (first pass)
   - Model: `moonshotai/kimi-k2-instruct` via Groq Chat Completions.
   - The request includes a system prompt, user/assistant history, the user transcript, and the full tool list.
   - If the model requests tools, the server executes them.
4. Tool execution
   - Built-in tools:
     - `getCurrentWeather(location, unit)` – Open-Meteo (no API key) with geocoding and weather code mapping.
     - `getCurrentTime(timezone)` – Uses JS Date APIs, supports IANA timezone IDs.
   - MCP tools:
     - Discovered dynamically from configured MCP servers (Streaming HTTP).
     - Exposed to the LLM as `serverName::toolName` with schemas.
5. LLM (second pass)
   - The conversation (including tool results) is sent again to generate the final answer.
6. Text-to-Speech
   - Model: `sonic-turbo` via Cartesia.
   - Voice: `9626c31c-bec5-4cca-baa8-f8ba9e84c8bc`.
   - Streams 24kHz raw PCM back to the client.

## Files and Key Components

- `app/api/route.ts`
  - Orchestrates the full flow.
  - Defines built-in tools and integrates MCP tools.
  - Emits structured console logs for tool activity.
- `app/lib/mcp-manager.ts`
  - Manages MCP connections (Streaming HTTP) via `mcp-client`.
  - Discovers tools and exposes a call interface.
  - Defaults to DeepWiki MCP when none configured.

## Models and Providers

- Transcription: `whisper-large-v3-turbo` (Groq)
- LLM: `moonshotai/kimi-k2-instruct` (Groq)
- TTS: `sonic-turbo` (Cartesia), voice `9626c31c-bec5-4cca-baa8-f8ba9e84c8bc`

## Tool Calling

- OpenAI-compatible tool schema sent with each completion.
- The server inspects `responseMessage.tool_calls` and executes requested tools.
- Responses are appended as `role: "tool"` messages, then a second completion generates the final reply.

### Built-in Tools

- `getCurrentWeather(location: string, unit: "celsius" | "fahrenheit")`
  - Geocoding: `https://geocoding-api.open-meteo.com/v1/search`
  - Weather: `https://api.open-meteo.com/v1/forecast`
  - No API key required. Returns temperature, condition (mapped from weather codes), humidity, and unit.
- `getCurrentTime(timezone?: string)`
  - Returns human-readable time, ISO timestamp, Unix timestamp, and the resolved timezone.

### MCP Tools (Streaming HTTP)

- Managed by `mcpManager` using `mcp-client`.
- On startup and per request, the manager connects (if enabled), discovers tools, and registers them with names like `deepwiki::read_wiki_structure`.
- Tools are added to the LLM tool list and handled like built-in tools, with results JSON-stringified when needed.

Default MCP server (when none configured):

- DeepWiki MCP (Streaming HTTP): `https://mcp.deepwiki.com/mcp`
  - Tools: `read_wiki_structure`, `read_wiki_contents`, `ask_question`

## Environment Variables

- Required
  - `GROQ_API_KEY` – Groq key for transcription and LLM.
  - `CARTESIA_API_KEY` – Cartesia TTS key.
- MCP (optional)
  - `MCP_ENABLED` – `true` to enable MCP.
  - `MCP_SERVERS` – JSON array of servers for Streaming HTTP, e.g.
    - `[{"name":"deepwiki","url":"https://mcp.deepwiki.com/mcp"}]`
  - `MCP_CONNECTION_TIMEOUT` – default `5000` (ms)
  - `MCP_MAX_RETRIES` – not currently used, reserved for future retry policy.
- Weather
  - No API key required (Open-Meteo).

## Logging and Debugging

Console logs (visible in server logs):

- `🔧 TOOL CALL DETECTED` – number of tools requested by LLM
- `⚙️  EXECUTING TOOL: <name> (ID: <id>)` – which tool is being executed and its id
- `📝 TOOL ARGS: <json>` – raw function arguments provided by the LLM
- `✅ TOOL SUCCESS: <name> completed` – execution succeeded
- `📄 TOOL RESPONSE: <preview>` – first 100 chars of tool response
- `❌ TOOL FAILED: <name> - <error>` – execution failed; a tool error message is pushed into the conversation
- `🤖 GENERATING FINAL RESPONSE` – second pass to synthesize final answer
- `🎉 FINAL RESPONSE GENERATED` – preview of the final answer
- `💬 NO TOOLS NEEDED` – direct LLM response without tools

## Running Locally

1. Set keys in `.env.local`:
   - `GROQ_API_KEY`, `CARTESIA_API_KEY`
   - Optional MCP (enabled by default with DeepWiki):
     - `MCP_ENABLED=true`
     - `MCP_SERVERS=[{"name":"deepwiki","url":"https://mcp.deepwiki.com/mcp"}]`
2. Install deps: `pnpm install`
3. Start dev: `pnpm dev`

## Extending the System

### Add a New Built-In Tool

1. Implement a function in `app/api/route.ts`.
2. Add it to `availableTools` and its JSON schema to `builtinTools`.
3. The LLM will now see and use it when appropriate.

### Add an MCP Server

1. Add to `.env.local`:
   - `MCP_ENABLED=true`
   - `MCP_SERVERS=[{"name":"my-server","url":"https://example.com/mcp"}]`
2. The server will connect on next request, discover tools, and expose them as `my-server::toolName`.

## Notes and Considerations

- Tool inputs/outputs should be concise, structured JSON.
- Keep LLM temperature low (≈0.3) to improve tool call reliability.
- Avoid leaking secrets in logs; tool responses are previewed (truncated).
- Text output is optimized for TTS (no Markdown or emojis in responses).

## Quick Reference

- LLM: `moonshotai/kimi-k2-instruct`
- ASR: `whisper-large-v3-turbo`
- TTS: `sonic-turbo`, voice `9626c31c-bec5-4cca-baa8-f8ba9e84c8bc`
- Built-in Tools: `getCurrentWeather`, `getCurrentTime`
- Default MCP: DeepWiki (Streaming HTTP) `https://mcp.deepwiki.com/mcp`
- Main entrypoint: `app/api/route.ts`
