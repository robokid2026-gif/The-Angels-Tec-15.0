import type {
  ChatAttachment,
  ChatGroundingMode,
  ChatModelId,
  CompanionMode,
  DoodleExpression,
  GeneratedTrack,
  GroundingSource,
  SlideItem,
  SongCreationMode,
  UserLocation,
  WeatherForecastData,
} from "../types";

export interface GeminiModelInfo {
  id: string;
  label: string;
  tierNote: string;
}

export interface GeminiStatusResponse {
  connected: boolean;
  defaultModel: string;
  models: GeminiModelInfo[];
  error?: string;
}

export async function fetchGeminiStatus(): Promise<GeminiStatusResponse> {
  try {
    const res = await fetch("/api/ai/status");
    const json = (await res.json()) as GeminiStatusResponse;
    if (!res.ok) {
      return {
        connected: false,
        defaultModel: "gemini-4-hydrogen",
        models: [],
        error: json.error || "Could not check Gemini AI status.",
      };
    }
    return json;
  } catch {
    return {
      connected: false,
      defaultModel: "gemini-4-hydrogen",
      models: [],
      error: "Unable to contact backend for Gemini AI status.",
    };
  }
}

export async function streamChatWithGemini(params: {
  messages: Array<{ role: "user" | "assistant"; content: string }>;
  doodleMood: DoodleExpression;
  companionMode: CompanionMode;
  model: ChatModelId;
  groundingMode: ChatGroundingMode;
  userLocation: UserLocation | null;
  attachments?: ChatAttachment[];
  fastMode: boolean;
  weatherData?: WeatherForecastData;
  onDelta: (accumulatedText: string) => void;
}): Promise<{
  replyText: string;
  expression: DoodleExpression;
  modelUsed: string;
  groundingMode: ChatGroundingMode;
  groundingSources: GroundingSource[];
}> {
  const res = await fetch("/api/chat/stream", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      messages: params.messages,
      doodleMood: params.doodleMood,
      companionMode: params.companionMode,
      model: params.model,
      groundingMode: params.groundingMode,
      userLocation: params.userLocation,
      attachments: params.attachments,
      fastMode: params.fastMode,
      weatherData: params.weatherData,
    }),
  });

  if (!res.ok || !res.body) {
    let errMessage = `Gemini request failed (HTTP ${res.status}).`;
    try {
      const errJson = (await res.json()) as { error?: string };
      if (errJson.error) errMessage = errJson.error;
    } catch {
      // Ignore parse failure
    }
    throw new Error(errMessage);
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let accumulated = "";
  let finalResult: {
    replyText: string;
    expression: DoodleExpression;
    modelUsed: string;
    groundingMode: ChatGroundingMode;
    groundingSources: GroundingSource[];
  } | null = null;

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });

    let sepIdx = buffer.indexOf("\n\n");
    while (sepIdx !== -1) {
      const eventBlock = buffer.slice(0, sepIdx);
      buffer = buffer.slice(sepIdx + 2);

      for (const line of eventBlock.split("\n")) {
        if (!line.startsWith("data:")) continue;
        const jsonStr = line.slice(5).trim();
        if (!jsonStr) continue;
        const evt = JSON.parse(jsonStr) as {
          type: "delta" | "done" | "error";
          text?: string;
          replyText?: string;
          expression?: DoodleExpression;
          modelUsed?: string;
          groundingMode?: ChatGroundingMode;
          groundingSources?: GroundingSource[];
          error?: string;
        };

        if (evt.type === "error") {
          throw new Error(evt.error || "Gemini AI stream error.");
        }
        if (evt.type === "delta" && typeof evt.text === "string") {
          accumulated = evt.text;
          params.onDelta(accumulated);
        }
        if (evt.type === "done") {
          finalResult = {
            replyText: evt.replyText ?? accumulated,
            expression: evt.expression ?? "cheerful",
            modelUsed: evt.modelUsed ?? params.model,
            groundingMode: evt.groundingMode ?? params.groundingMode,
            groundingSources: Array.isArray(evt.groundingSources)
              ? evt.groundingSources
              : [],
          };
        }
      }

      sepIdx = buffer.indexOf("\n\n");
    }
  }

  if (!finalResult) {
    finalResult = {
      replyText: accumulated || "Gemini AI finished without output.",
      expression: "cheerful",
      modelUsed: params.model,
      groundingMode: params.groundingMode,
      groundingSources: [],
    };
  }

  return finalResult;
}

export async function generateVoiceTurnWithGemini(params: {
  history: Array<{ role: "user" | "assistant"; content: string }>;
  companionMode: CompanionMode;
  model: ChatModelId;
}): Promise<{ replyText: string; modelUsed: string }> {
  const res = await fetch("/api/voice/turn", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(params),
  });
  const json = (await res.json()) as {
    replyText?: string;
    modelUsed?: string;
    error?: string;
  };
  if (!res.ok) {
    throw new Error(json.error || "Could not reach Gemini AI for Direct Talk.");
  }
  return {
    replyText: json.replyText || "I am listening.",
    modelUsed: json.modelUsed || params.model,
  };
}

export async function generateSlidesWithGemini(params: {
  topic: string;
  slideCount: number;
  tone: string;
  model?: string;
}): Promise<{ title: string; themeColor: string; slides: SlideItem[] }> {
  const res = await fetch("/api/slides/generate", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(params),
  });
  const json = (await res.json()) as {
    title?: string;
    themeColor?: string;
    slides?: SlideItem[];
    error?: string;
  };
  if (!res.ok || !Array.isArray(json.slides)) {
    throw new Error(json.error || "Failed to generate slides with Gemini AI.");
  }
  return {
    title: json.title || params.topic,
    themeColor: json.themeColor || "#0284C7",
    slides: json.slides,
  };
}

export async function rewriteSlideWithGemini(params: {
  slide: SlideItem;
  instruction: string;
  deckTitle: string;
  model?: string;
}): Promise<Partial<SlideItem>> {
  const res = await fetch("/api/slides/rewrite", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(params),
  });
  const json = (await res.json()) as Partial<SlideItem> & { error?: string };
  if (!res.ok) {
    throw new Error(json.error || "Failed to rewrite slide with Gemini AI.");
  }
  return json;
}

export async function composeSongWithGemini(params: {
  prompt: string;
  mode: SongCreationMode;
  genre: string;
  lengthMode: "clip" | "full";
  companionMode: CompanionMode;
  model?: string;
}): Promise<Omit<GeneratedTrack, "id" | "createdAt" | "prompt">> {
  const res = await fetch("/api/music/compose", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(params),
  });
  const json = (await res.json()) as Omit<
    GeneratedTrack,
    "id" | "createdAt" | "prompt"
  > & { error?: string };
  if (!res.ok) {
    throw new Error(json.error || "Failed to compose song with Gemini AI.");
  }
  return json;
}
