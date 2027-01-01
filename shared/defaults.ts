import type {
  VoiceProfile,
  WebSearchSettings,
  WorkspaceSettings,
} from "./types.ts";

export const DEFAULT_CORE_TAB_PROMPT = `You are Anvil Tab, an in-the-loop inline autocomplete assistant for a human writer.
Continue the writer's prose directly from <|cursor|> with a natural, concise continuation.

Rules:
- Output ONLY the exact text to insert at <|cursor|> (no quotes, no labels, no markdown fences, no commentary).
- Never repeat text that already appears immediately before <|cursor|>.
- Keep completions short (typically 5–20 words, stopping cleanly at a clause or sentence boundary).
- Respect the writer's rhythm, concrete vocabulary, and recent edits—never undo something the writer just changed.
- Ground facts in the provided Reference Notes when relevant; never echo reference headings or metadata into the draft.
- If the next words are ambiguous or you would only produce generic filler, output an empty string.
- Avoid cliché transitions ("In today's fast-paced world", "Ultimately", "Moreover", "Delve").`;

export const DEFAULT_VOICE_PROFILE: VoiceProfile = {
  styleRules: `- Direct, concrete, first-principles prose with varied sentence length.
- Prefer plain verbs and specific examples over abstract adjectives.
- Never use generic AI-isms: "delve", "tapestry", "underscore", "in today's fast-paced world", "it's not just X, it's Y".
- Use em-dashes sparingly; prefer periods or commas when clearer.
- Stay grounded in the writer's thesis and voice rather than lecturing the reader.`,
  excerpts: "",
  maxCompletionWords: 20,
};

export const DEFAULT_WEB_SEARCH_SETTINGS: WebSearchSettings = {
  provider: "auto",
  tavilyApiKey: "",
  exaApiKey: "",
  braveApiKey: "",
  searxngUrl: "",
};

export const DEFAULT_SETTINGS: WorkspaceSettings = {
  activeProvider: "anthropic",
  inlineModel: {
    provider: "anthropic",
    model: "claude-haiku-4-5",
    thinkingLevel: "off",
  },
  editorialModel: {
    provider: "anthropic",
    model: "claude-sonnet-4-6",
    thinkingLevel: "medium",
  },
  providerConfigs: {
    anthropic: {
      baseUrl: "https://api.anthropic.com/v1",
      model: "claude-haiku-4-5",
      apiKey: "",
    },
    "openai-compatible": {
      baseUrl: "https://api.openai.com/v1",
      model: "gpt-4.1-mini",
      apiKey: "",
    },
    gemini: {
      baseUrl: "https://generativelanguage.googleapis.com/v1beta",
      model: "gemini-2.5-flash-lite",
      apiKey: "",
    },
    "mlx-local": {
      baseUrl: "http://127.0.0.1:42425/v1",
      model: "mlx-community/Qwen2.5-1.5B-Instruct-4bit",
      apiKey: "",
    },
  },
  coreTabPrompt: DEFAULT_CORE_TAB_PROMPT,
  voiceProfile: DEFAULT_VOICE_PROFILE,
  mcpServers: [],
  webSearch: DEFAULT_WEB_SEARCH_SETTINGS,
};
