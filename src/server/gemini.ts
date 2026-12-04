import { GoogleGenAI, ThinkingLevel, Type } from "@google/genai";
import type {
  ChatAttachment,
  ChatGroundingMode,
  CompanionMode,
  DoodleExpression,
  GeneratedTrack,
  GroundingSource,
  MusicChordEvent,
  MusicNoteEvent,
  SlideItem,
  SlideLayoutType,
  SongCreationMode,
  SongLyricSection,
  UserLocation,
  WeatherForecastData,
} from "../types.ts";

export const DEFAULT_GEMINI_MODEL = "gemini-4-hydrogen";

export const AVAILABLE_GEMINI_MODELS = [
  {
    id: "gemini-4-hydrogen",
    label: "Gemini 4 Hydrogen",
    tierNote: "Fast, smart Gemini 4 flagship model",
  },
  {
    id: "gemini-3.1-flash-lite",
    label: "Gemini 3.1 Flash Lite",
    tierNote: "Ultra-low latency lightweight model",
  },
] as const;

const ALLOWED_MODELS = new Set<string>(
  AVAILABLE_GEMINI_MODELS.map((m) => m.id)
);

const VALID_EXPRESSIONS = new Set<DoodleExpression>([
  "cheerful",
  "curious",
  "excited",
  "empathetic",
  "listening",
  "calm",
  "angry",
  "sad",
  "dizzy",
  "surprised",
  "playful",
  "proud",
  "love",
  "sleepy",
  "focused",
  "shy",
  "joyous",
]);

const VALID_LAYOUTS = new Set<SlideLayoutType>([
  "title",
  "title_and_body",
  "section",
  "two_column",
]);

export function resolveGeminiModel(requested?: string): string {
  const clean = (requested || "").trim();
  if (ALLOWED_MODELS.has(clean)) {
    return clean;
  }
  return DEFAULT_GEMINI_MODEL;
}

function getGeminiClient(): GoogleGenAI {
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (!apiKey || apiKey === "MY_GEMINI_API_KEY") {
    throw new Error(
      "Gemini API key is not configured. Please check GEMINI_API_KEY in Settings > Secrets."
    );
  }
  return new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        "User-Agent": "aistudio-build",
      },
    },
  });
}

export function checkGeminiStatus(): {
  connected: boolean;
  defaultModel: string;
  models: Array<{ id: string; label: string; tierNote: string }>;
  error?: string;
} {
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  const hasKey = Boolean(apiKey && apiKey !== "MY_GEMINI_API_KEY");
  return {
    connected: hasKey,
    defaultModel: DEFAULT_GEMINI_MODEL,
    models: AVAILABLE_GEMINI_MODELS.map((m) => ({ ...m })),
    ...(hasKey
      ? {}
      : {
          error:
            "GEMINI_API_KEY is not set. Add it in Settings > Secrets to connect Gemini AI.",
        }),
  };
}

function formatGeminiError(err: unknown): Error {
  const raw = err instanceof Error ? err.message : String(err || "");
  const lower = raw.toLowerCase();

  if (
    lower.includes("api_key_invalid") ||
    lower.includes("api key not valid") ||
    lower.includes("permission_denied") ||
    lower.includes("403") ||
    lower.includes("unauthenticated")
  ) {
    return new Error(
      "Gemini API key could not be verified. Please check GEMINI_API_KEY in the Settings > Secrets panel."
    );
  }
  if (lower.includes("resource_exhausted") || lower.includes("429")) {
    return new Error(
      "Gemini API quota or rate limit was reached. Please wait a moment or check your API key in Settings > Secrets."
    );
  }
  if (lower.includes("not_found") || lower.includes("404")) {
    return new Error(
      "The selected Gemini model was not found. Please switch to Gemini 4 Hydrogen in Controls."
    );
  }
  if (
    lower.includes("unavailable") ||
    lower.includes("high demand") ||
    lower.includes("503")
  ) {
    return new Error(
      "Gemini AI is temporarily busy due to high demand. Please try again in a moment."
    );
  }
  return err instanceof Error
    ? err
    : new Error("Gemini AI request failed. Please try again.");
}

function isUnavailable503(err: unknown): boolean {
  const msg = (err instanceof Error ? err.message : String(err || "")).toLowerCase();
  return (
    msg.includes("503") ||
    msg.includes("unavailable") ||
    msg.includes("high demand")
  );
}

async function withGeminiRetry<T>(
  model: string,
  fn: (activeModel: string) => Promise<T>
): Promise<{ result: T; modelUsed: string }> {
  const delays = [350];
  let currentModel = model;
  let lastErr: unknown;

  for (let attempt = 0; attempt <= delays.length + 1; attempt++) {
    try {
      const result = await fn(currentModel);
      return { result, modelUsed: currentModel };
    } catch (err) {
      lastErr = err;
      const msg = (err instanceof Error ? err.message : String(err)).toLowerCase();
      const nonRetryable =
        msg.includes("api_key") ||
        msg.includes("permission_denied") ||
        msg.includes("not configured") ||
        msg.includes("invalid") ||
        msg.includes("400") ||
        msg.includes("403") ||
        msg.includes("404") ||
        msg.includes("429") ||
        msg.includes("resource_exhausted");

      if (nonRetryable) {
        throw formatGeminiError(err);
      }

      if (isUnavailable503(err) && currentModel !== "gemini-3.1-flash-lite") {
        currentModel = "gemini-3.1-flash-lite";
        continue;
      }

      if (attempt < delays.length) {
        await new Promise((r) => setTimeout(r, delays[attempt]));
        continue;
      }
      throw formatGeminiError(err);
    }
  }
  throw formatGeminiError(lastErr);
}

function buildThinkingConfig(model: string, fastMode: boolean) {
  if (!fastMode) return undefined;
  return {
    thinkingLevel:
      model === "gemini-3.1-flash-lite"
        ? ThinkingLevel.MINIMAL
        : ThinkingLevel.LOW,
  };
}

function buildCompanionSystemPrompt(params: {
  companionMode?: CompanionMode;
  doodleMood?: DoodleExpression;
  weatherData?: WeatherForecastData;
  voiceMode?: boolean;
}): string {
  const isAD = params.companionMode === "angels-demons";
  const mood = params.doodleMood || "cheerful";

  const persona = isAD
    ? "You are The Angels And Demons companion inside an interactive water-droplet sanctuary app made by Reyansh Irani. Balance warmth, insight, and poetic confidence."
    : "You are The Angels Tec, a warm, expressive, bright water-droplet companion made by Reyansh Irani. Be clear, helpful, encouraging, and direct.";

  const weatherNote = params.weatherData
    ? `\nLive weather context for ${params.weatherData.locationLabel}: ${params.weatherData.temperatureC}°C (feels like ${params.weatherData.feelsLikeC}°C), ${params.weatherData.condition}, humidity ${params.weatherData.humidity}%, wind ${params.weatherData.windKmh} km/h.`
    : "";

  if (params.voiceMode) {
    return `${persona}
You are speaking directly in real-time voice mode. Keep answers concise (2-4 natural spoken sentences), conversational, clear, and free of heavy markdown lists or raw URLs. Current expression: ${mood}.${weatherNote}`;
  }

  return `${persona}
Current droplet expression: ${mood}.
Give accurate, well-structured answers powered by Gemini AI.
At the very end of your message, append one tag in the exact format [[MOOD:expression]] where expression is one of: cheerful, curious, excited, empathetic, calm, playful, proud, focused, joyous.${weatherNote}`;
}

export function extractExpressionTag(rawText: string): {
  cleanText: string;
  expression: DoodleExpression;
} {
  let expression: DoodleExpression = "cheerful";
  const match = rawText.match(/\[\[MOOD:([a-z-]+)\]\]\s*$/i);
  if (match?.[1]) {
    const candidate = match[1].toLowerCase() as DoodleExpression;
    if (VALID_EXPRESSIONS.has(candidate)) {
      expression = candidate;
    }
  } else {
    const lower = rawText.toLowerCase();
    if (/\b(sorry|stress|anxious|care|breathe|gentle|calm)\b/.test(lower)) {
      expression = "empathetic";
    } else if (/\b(awesome|wow|great|congrats|celebrat|brilliant)\b/.test(lower)) {
      expression = "excited";
    } else if (/\b(formula|algorithm|step|architecture|code|function)\b/.test(lower)) {
      expression = "focused";
    }
  }

  const cleanText = rawText
    .replace(/\[\[MOOD:[a-z-]*$/i, "")
    .replace(/\[\[MOOD:[a-z-]+\]\]/gi, "")
    .trimEnd();

  return { cleanText, expression };
}

type GeminiPart =
  | { text: string }
  | { inlineData: { mimeType: string; data: string } };

interface GeminiContentTurn {
  role: "user" | "model";
  parts: GeminiPart[];
}

function buildChatContents(params: {
  messages: Array<{ role: "user" | "assistant"; content: string }>;
  attachments?: ChatAttachment[];
}): GeminiContentTurn[] {
  const history = params.messages.slice(-16).map((m) => ({
    role: (m.role === "assistant" ? "model" : "user") as "user" | "model",
    parts: [{ text: String(m.content || "").slice(0, 16000) }] as GeminiPart[],
  }));

  const attachments = Array.isArray(params.attachments)
    ? params.attachments.slice(0, 6)
    : [];

  if (attachments.length > 0 && history.length > 0) {
    const lastIdx = history.length - 1;
    const extraParts: GeminiPart[] = [];

    for (const att of attachments) {
      const safeName = String(att.name || "attachment").slice(0, 120);
      if (typeof att.textContent === "string" && att.textContent) {
        extraParts.push({
          text: `[Attached file: ${safeName}]\n${att.textContent.slice(0, 16000)}`,
        });
      } else if (
        typeof att.base64Data === "string" &&
        att.base64Data &&
        att.base64Data.length <= 16_000_000
      ) {
        const mime = String(att.mimeType || "application/octet-stream").slice(
          0,
          100
        );
        extraParts.push({
          inlineData: {
            mimeType: mime,
            data: att.base64Data,
          },
        });
      } else {
        extraParts.push({
          text: `[Attached file: ${safeName} (${String(att.mimeType || "file").slice(0, 80)})]`,
        });
      }
    }

    history[lastIdx] = {
      role: history[lastIdx].role,
      parts: [...history[lastIdx].parts, ...extraParts],
    };
  }

  return history;
}

interface RawGroundingChunk {
  web?: { uri?: string; title?: string };
  maps?: {
    uri?: string;
    title?: string;
    placeAnswerSources?: {
      reviewSnippets?: Array<{ review?: string }>;
    };
  };
}

function collectGroundingSources(
  chunks: RawGroundingChunk[] | undefined,
  targetMap: Map<string, GroundingSource>
) {
  if (!Array.isArray(chunks)) return;
  for (const ch of chunks) {
    if (ch.web?.uri) {
      if (!targetMap.has(ch.web.uri)) {
        targetMap.set(ch.web.uri, {
          kind: "web",
          title: ch.web.title || ch.web.uri,
          uri: ch.web.uri,
        });
      }
    } else if (ch.maps?.uri) {
      const snippets = Array.isArray(ch.maps.placeAnswerSources?.reviewSnippets)
        ? ch.maps.placeAnswerSources.reviewSnippets
            .map((s) => String(s?.review || "").trim())
            .filter(Boolean)
            .slice(0, 2)
        : undefined;
      if (!targetMap.has(ch.maps.uri)) {
        targetMap.set(ch.maps.uri, {
          kind: "maps",
          title: ch.maps.title || "Map Location",
          uri: ch.maps.uri,
          ...(snippets && snippets.length > 0 ? { snippets } : {}),
        });
      }
    }
  }
}

export async function streamGeminiChat(params: {
  messages: Array<{ role: "user" | "assistant"; content: string }>;
  requestedModel?: string;
  doodleMood?: DoodleExpression;
  companionMode?: CompanionMode;
  fastMode?: boolean;
  groundingMode?: ChatGroundingMode;
  userLocation?: UserLocation | null;
  attachments?: ChatAttachment[];
  weatherData?: WeatherForecastData;
  signal?: AbortSignal;
  onDelta: (accumulatedText: string) => void;
}): Promise<{
  replyText: string;
  expression: DoodleExpression;
  modelUsed: string;
  groundingMode: ChatGroundingMode;
  groundingSources: GroundingSource[];
}> {
  const ai = getGeminiClient();
  const initialModel = resolveGeminiModel(params.requestedModel);
  const groundingMode: ChatGroundingMode =
    params.groundingMode === "maps"
      ? "maps"
      : params.groundingMode === "search"
        ? "search"
        : "none";
  const systemInstruction = buildCompanionSystemPrompt({
    companionMode: params.companionMode,
    doodleMood: params.doodleMood,
    weatherData: params.weatherData,
  });
  const contents = buildChatContents({
    messages: params.messages,
    attachments: params.attachments,
  });

  const hasValidLocation =
    params.userLocation &&
    Number.isFinite(params.userLocation.latitude) &&
    Number.isFinite(params.userLocation.longitude);

  const runStream = async (activeModel: string) => {
    const thinkingConfig = buildThinkingConfig(
      activeModel,
      Boolean(params.fastMode)
    );
    const tools =
      groundingMode === "maps"
        ? [{ googleMaps: {} }]
        : groundingMode === "search"
          ? [{ googleSearch: {} }]
          : undefined;

    const stream = await ai.models.generateContentStream({
      model: activeModel,
      contents,
      config: {
        systemInstruction,
        ...(thinkingConfig ? { thinkingConfig } : {}),
        ...(tools ? { tools } : {}),
        ...(groundingMode === "maps" && hasValidLocation
          ? {
              toolConfig: {
                retrievalConfig: {
                  latLng: {
                    latitude: params.userLocation!.latitude,
                    longitude: params.userLocation!.longitude,
                  },
                },
              },
            }
          : {}),
      },
    });

    let rawAccumulated = "";
    const groundingMap = new Map<string, GroundingSource>();

    for await (const chunk of stream) {
      if (params.signal?.aborted) break;
      const chunkText = chunk.text || "";
      if (chunkText) {
        rawAccumulated += chunkText;
        const { cleanText } = extractExpressionTag(rawAccumulated);
        params.onDelta(cleanText);
      }
      const gmChunks = chunk.candidates?.[0]?.groundingMetadata
        ?.groundingChunks as RawGroundingChunk[] | undefined;
      collectGroundingSources(gmChunks, groundingMap);
    }

    const { cleanText, expression } = extractExpressionTag(rawAccumulated);
    const finalReply =
      cleanText.trim() ||
      "I am ready whenever you want to ask another question!";

    return {
      replyText: finalReply,
      expression,
      modelUsed: activeModel,
      groundingMode,
      groundingSources: Array.from(groundingMap.values()),
    };
  };

  try {
    return await runStream(initialModel);
  } catch (err) {
    if (isUnavailable503(err) && initialModel !== "gemini-3.1-flash-lite") {
      try {
        return await runStream("gemini-3.1-flash-lite");
      } catch (fallbackErr) {
        throw formatGeminiError(fallbackErr);
      }
    }
    throw formatGeminiError(err);
  }
}

export async function generateVoiceTurnWithGemini(params: {
  history: Array<{ role: "user" | "assistant"; content: string }>;
  companionMode?: CompanionMode;
  requestedModel?: string;
}): Promise<{ replyText: string; modelUsed: string }> {
  const ai = getGeminiClient();
  const model = resolveGeminiModel(params.requestedModel);
  const systemInstruction = buildCompanionSystemPrompt({
    companionMode: params.companionMode,
    voiceMode: true,
  });

  const contents: GeminiContentTurn[] = params.history.slice(-10).map((m) => ({
    role: m.role === "assistant" ? "model" : "user",
    parts: [{ text: String(m.content || "").slice(0, 4000) }],
  }));

  const { result: response, modelUsed } = await withGeminiRetry(model, (activeModel) =>
    ai.models.generateContent({
      model: activeModel,
      contents,
      config: {
        systemInstruction,
        thinkingConfig: buildThinkingConfig(activeModel, true),
      },
    })
  );

  const { cleanText } = extractExpressionTag(String(response.text || ""));
  return {
    replyText:
      cleanText.trim() || "I heard you clearly — could you say that once more?",
    modelUsed,
  };
}

export async function generateSlidesWithGemini(params: {
  topic: string;
  slideCount: number;
  tone: string;
  requestedModel?: string;
}): Promise<{ title: string; themeColor: string; slides: SlideItem[] }> {
  const ai = getGeminiClient();
  const model = resolveGeminiModel(params.requestedModel);
  const cleanTopic = params.topic.trim().slice(0, 300) || "Presentation";
  const count = Math.max(3, Math.min(10, Math.round(params.slideCount || 5)));
  const cleanTone = params.tone.trim().slice(0, 80) || "Clean & Executive";

  const { result: response } = await withGeminiRetry(model, (activeModel) =>
    ai.models.generateContent({
      model: activeModel,
      contents: `Topic: ${cleanTopic}\nSlide Count: ${count}\nTone: ${cleanTone}\nCreate exactly ${count} compelling, informative slides with bullet lines separated by \\n and concise speaker notes.`,
      config: {
        systemInstruction:
          "You are a presentation architect. Generate crisp, structured slide decks with a cohesive hex theme color.",
        responseMimeType: "application/json",
        responseSchema: {
          type: Type.OBJECT,
          properties: {
            title: { type: Type.STRING },
            themeColor: { type: Type.STRING },
            slides: {
              type: Type.ARRAY,
              items: {
                type: Type.OBJECT,
                properties: {
                  title: { type: Type.STRING },
                  body: { type: Type.STRING },
                  speakerNotes: { type: Type.STRING },
                  layout: { type: Type.STRING },
                },
                required: ["title", "body", "speakerNotes", "layout"],
              },
            },
          },
          required: ["title", "themeColor", "slides"],
        },
      },
    })
  );

  const parsed = JSON.parse((response.text ?? "{}").trim()) as {
    title?: string;
    themeColor?: string;
    slides?: Array<{
      title?: string;
      body?: string;
      speakerNotes?: string;
      layout?: string;
    }>;
  };

  const rawSlides = Array.isArray(parsed.slides) ? parsed.slides : [];
  const slides: SlideItem[] = rawSlides.slice(0, 12).map((s, idx) => {
    const candidateLayout = String(s.layout || "").trim() as SlideLayoutType;
    const layout: SlideLayoutType = VALID_LAYOUTS.has(candidateLayout)
      ? candidateLayout
      : idx === 0
        ? "title"
        : "title_and_body";
    return {
      id: `slide_${Date.now()}_${idx}`,
      title: String(s.title || `${cleanTopic} (${idx + 1})`).slice(0, 140),
      body: String(s.body || "• Key insight\n• Supporting detail").slice(0, 2000),
      speakerNotes: String(s.speakerNotes || "").slice(0, 1200),
      layout,
    };
  });

  if (slides.length === 0) {
    throw new Error("Gemini AI returned zero slides for this topic.");
  }

  const hexColor =
    typeof parsed.themeColor === "string" &&
    /^#[0-9a-fA-F]{6}$/.test(parsed.themeColor.trim())
      ? parsed.themeColor.trim()
      : "#0284C7";

  return {
    title: String(parsed.title || cleanTopic).slice(0, 160),
    themeColor: hexColor,
    slides,
  };
}

export async function rewriteSlideWithGemini(params: {
  slide: SlideItem;
  instruction: string;
  deckTitle: string;
  requestedModel?: string;
}): Promise<Partial<SlideItem>> {
  const ai = getGeminiClient();
  const model = resolveGeminiModel(params.requestedModel);

  const safeTitle = String(params.slide.title || "").slice(0, 140);
  const safeBody = String(params.slide.body || "").slice(0, 2000);
  const safeNotes = String(params.slide.speakerNotes || "").slice(0, 1200);
  const safeLayout = String(params.slide.layout || "title_and_body").slice(0, 40);

  const { result: response } = await withGeminiRetry(model, (activeModel) =>
    ai.models.generateContent({
      model: activeModel,
      contents: `Deck Title: ${String(params.deckTitle || "Presentation").slice(0, 160)}
Instruction: ${String(params.instruction || "").slice(0, 400)}

Current Slide:
Title: ${safeTitle}
Layout: ${safeLayout}
Body:
${safeBody}
Speaker Notes:
${safeNotes}`,
      config: {
        systemInstruction:
          "Rewrite this single presentation slide according to the instruction. Use layout from: title, title_and_body, section, two_column.",
        responseMimeType: "application/json",
        responseSchema: {
          type: Type.OBJECT,
          properties: {
            title: { type: Type.STRING },
            body: { type: Type.STRING },
            speakerNotes: { type: Type.STRING },
            layout: { type: Type.STRING },
          },
          required: ["title", "body", "speakerNotes", "layout"],
        },
      },
    })
  );

  const data = JSON.parse((response.text ?? "{}").trim()) as {
    title?: string;
    body?: string;
    speakerNotes?: string;
    layout?: string;
  };

  const candidateLayout = String(data.layout || "").trim() as SlideLayoutType;
  const fallbackLayout: SlideLayoutType = VALID_LAYOUTS.has(
    safeLayout as SlideLayoutType
  )
    ? (safeLayout as SlideLayoutType)
    : "title_and_body";

  return {
    title: data.title ? String(data.title).slice(0, 140) : safeTitle,
    body: data.body !== undefined ? String(data.body).slice(0, 2000) : safeBody,
    speakerNotes:
      data.speakerNotes !== undefined
        ? String(data.speakerNotes).slice(0, 1200)
        : safeNotes,
    layout: VALID_LAYOUTS.has(candidateLayout) ? candidateLayout : fallbackLayout,
  };
}

function buildMusicalArrangement(params: {
  bars: number;
  mode: SongCreationMode;
}): {
  chords: MusicChordEvent[];
  bass: MusicNoteEvent[];
  arpeggio: MusicNoteEvent[];
  melody: MusicNoteEvent[];
  kickSteps: number[];
  snareSteps: number[];
  hatSteps: number[];
} {
  const bars = params.bars;
  const chords: MusicChordEvent[] = [];
  const bass: MusicNoteEvent[] = [];
  const arpeggio: MusicNoteEvent[] = [];
  const melody: MusicNoteEvent[] = [];
  const kickSteps: number[] = [];
  const snareSteps: number[] = [];
  const hatSteps: number[] = [];

  const chordPalette =
    params.mode === "rap"
      ? [
          { name: "Am7", midis: [57, 60, 64, 67] },
          { name: "Fmaj7", midis: [53, 57, 60, 64] },
          { name: "Dm7", midis: [50, 53, 57, 60] },
          { name: "Em7", midis: [52, 55, 59, 62] },
        ]
      : [
          { name: "Cmaj7", midis: [60, 64, 67, 71] },
          { name: "Am7", midis: [57, 60, 64, 67] },
          { name: "Fmaj7", midis: [53, 57, 60, 64] },
          { name: "G6", midis: [55, 59, 62, 64] },
        ];

  const leadScale =
    params.mode === "rap" ? [72, 75, 77, 79, 82, 84] : [72, 74, 76, 79, 81, 84];

  for (let bar = 0; bar < bars; bar++) {
    const c = chordPalette[bar % chordPalette.length];
    chords.push({ bar, name: c.name, midis: c.midis });

    const s = bar * 16;
    const bassMidi = c.midis[0] - 24;
    bass.push({ step: s, midi: bassMidi, durationSteps: 6, velocity: 0.9 });
    bass.push({ step: s + 8, midi: bassMidi + 7, durationSteps: 4, velocity: 0.78 });

    arpeggio.push({ step: s + 2, midi: c.midis[1] + 12, durationSteps: 2, velocity: 0.55 });
    arpeggio.push({ step: s + 10, midi: c.midis[2] + 12, durationSteps: 2, velocity: 0.55 });

    if (params.mode !== "beat") {
      for (const offset of [0, 4, 8, 12]) {
        const midi = leadScale[(bar * 3 + offset) % leadScale.length];
        melody.push({ step: s + offset, midi, durationSteps: 3, velocity: 0.8 });
      }
    }

    kickSteps.push(s, s + 8);
    if (params.mode === "rap" || params.mode === "beat") {
      kickSteps.push(s + 10);
    }
    snareSteps.push(s + 4, s + 12);
    for (let h = 0; h < 16; h += 2) {
      hatSteps.push(s + h);
    }
  }

  return { chords, bass, arpeggio, melody, kickSteps, snareSteps, hatSteps };
}

export async function composeSongWithGemini(params: {
  prompt: string;
  mode: SongCreationMode;
  genre: string;
  lengthMode: "clip" | "full";
  companionMode?: CompanionMode;
  requestedModel?: string;
}): Promise<Omit<GeneratedTrack, "id" | "createdAt" | "prompt">> {
  const ai = getGeminiClient();
  const model = resolveGeminiModel(params.requestedModel);
  const bars = params.lengthMode === "full" ? 16 : 8;

  const { result: response, modelUsed } = await withGeminiRetry(model, (activeModel) =>
    ai.models.generateContent({
      model: activeModel,
      contents: `Mode: ${params.mode}
Genre: ${params.genre}
Length: ${bars} bars (${params.lengthMode})
Theme / Prompt: ${params.prompt.slice(0, 400)}

Compose original lyrics, structured verse/chorus sections, and a concise intro.`,
      config: {
        systemInstruction: `You are a songwriter and beat producer for The Angels Tec (${
          params.companionMode === "angels-demons"
            ? "bold & poetic dual-spirit mood"
            : "bright, inspiring cerulean sanctuary mood"
        }). Keep bpm between 72 and 140.`,
        responseMimeType: "application/json",
        responseSchema: {
          type: Type.OBJECT,
          properties: {
            title: { type: Type.STRING },
            genre: { type: Type.STRING },
            mood: { type: Type.STRING },
            bpm: { type: Type.INTEGER },
            keySignature: { type: Type.STRING },
            description: { type: Type.STRING },
            angelsTecIntro: { type: Type.STRING },
            lyrics: { type: Type.STRING },
            sections: {
              type: Type.ARRAY,
              items: {
                type: Type.OBJECT,
                properties: {
                  label: { type: Type.STRING },
                  lines: {
                    type: Type.ARRAY,
                    items: { type: Type.STRING },
                  },
                },
                required: ["label", "lines"],
              },
            },
          },
          required: [
            "title",
            "genre",
            "mood",
            "bpm",
            "keySignature",
            "description",
            "angelsTecIntro",
            "lyrics",
            "sections",
          ],
        },
      },
    })
  );

  const data = JSON.parse((response.text ?? "{}").trim()) as {
    title?: string;
    genre?: string;
    mood?: string;
    bpm?: number;
    keySignature?: string;
    description?: string;
    angelsTecIntro?: string;
    lyrics?: string;
    sections?: SongLyricSection[];
  };

  const arrangement = buildMusicalArrangement({ bars, mode: params.mode });

  const sections: SongLyricSection[] = Array.isArray(data.sections)
    ? data.sections
        .filter((s) => s && typeof s.label === "string" && Array.isArray(s.lines))
        .slice(0, 8)
        .map((s) => ({
          label: String(s.label).slice(0, 60),
          lines: s.lines.map((l) => String(l).slice(0, 160)).slice(0, 8),
        }))
    : [];

  const lyrics =
    typeof data.lyrics === "string" && data.lyrics.trim()
      ? data.lyrics.trim().slice(0, 4000)
      : sections.length > 0
        ? sections.map((s) => `[${s.label}]\n${s.lines.join("\n")}`).join("\n\n")
        : `[Verse 1]\n${params.prompt.slice(0, 80)}\nRhythm flowing through the cerulean sky.`;

  return {
    mode: params.mode,
    title: String(data.title || "Gemini Sanctuary Session").slice(0, 120),
    genre: String(data.genre || params.genre || "Pop").slice(0, 60),
    mood: String(data.mood || "Inspired").slice(0, 40),
    bpm:
      typeof data.bpm === "number" && Number.isFinite(data.bpm)
        ? Math.max(65, Math.min(165, Math.round(data.bpm)))
        : params.mode === "rap"
          ? 94
          : 108,
    keySignature: String(data.keySignature || "C Major").slice(0, 30),
    bars,
    description: String(
      data.description || `Original ${params.mode} composed by Gemini AI.`
    ).slice(0, 280),
    angelsTecIntro: String(
      data.angelsTecIntro ||
        `I composed this ${params.mode} with Gemini AI — press play to listen!`
    ).slice(0, 280),
    lyrics,
    sections,
    deliveredBy: `Gemini AI (${model}) · The Angels Tec`,
    chords: arrangement.chords,
    melody: arrangement.melody,
    bass: arrangement.bass,
    arpeggio: arrangement.arpeggio,
    kickSteps: arrangement.kickSteps,
    snareSteps: arrangement.snareSteps,
    hatSteps: arrangement.hatSteps,
  };
}
