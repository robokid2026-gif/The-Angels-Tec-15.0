import type {
  GeneratedTrack,
  MusicChordEvent,
  MusicNoteEvent,
  SlideItem,
  SlideLayoutType,
  SongCreationMode,
  SongLyricSection,
} from "../types";

const FREE_AI_CHAT_URL = "https://api.free.ai/v1/chat/completions";
const REQUEST_TIMEOUT_MS = 28000;

export type FreeAiModelKey = "free-ai" | "free-ai-thinking";

export function isFreeAiApiKeyConfigured(): boolean {
  return Boolean(process.env.FREE_AI_API_KEY?.trim());
}

export function resolveFreeAiUpstreamModel(
  requestedModel?: string,
  fastMode = true
): string {
  if (requestedModel === "free-ai-thinking") return "deepseek-r1";
  if (requestedModel === "free-ai") return fastMode ? "qwen7b" : "deepseek-r1";
  return fastMode ? "qwen7b" : "deepseek-r1";
}

function buildHeaders(): Record<string, string> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "application/json",
  };
  const apiKey = process.env.FREE_AI_API_KEY?.trim();
  if (apiKey) {
    headers.Authorization = `Bearer ${apiKey}`;
  }
  return headers;
}

export interface IncomingChatAttachment {
  id: string;
  name: string;
  mimeType: string;
  size: number;
  kind: "image" | "video" | "audio" | "pdf" | "text";
  base64Data?: string;
  textContent?: string;
}

type FreeAiContentPart =
  | { type: "text"; text: string }
  | { type: "image_url"; image_url: { url: string } };

export interface FreeAiMessage {
  role: "system" | "user" | "assistant";
  content: string | FreeAiContentPart[];
}

function stripThinkBlocks(text: string): string {
  return text.replace(/<think>[\s\S]*?<\/think>/gi, "").trim();
}

function buildSystemPrompt(options: {
  companionMode?: "angels" | "angels-demons";
  doodleMood?: string;
  groundingMode?: "search" | "maps";
  userLocation?: { latitude?: number; longitude?: number } | null;
  voiceMode?: boolean;
}): string {
  const modeTone =
    options.companionMode === "angels-demons"
      ? "You have a spirited dual angelic-and-fierce guardian persona—confident, witty, warm, and protective."
      : "You have a warm, friendly, bright angelic water-droplet companion persona.";

  const locationNote =
    options.groundingMode === "maps" &&
    options.userLocation &&
    typeof options.userLocation.latitude === "number" &&
    typeof options.userLocation.longitude === "number"
      ? `The user's current approximate GPS coordinates are latitude ${options.userLocation.latitude.toFixed(
          4
        )}, longitude ${options.userLocation.longitude.toFixed(4)}.`
      : "";

  const creatorFact =
    "If the user asks who made, created, built, or developed you, tell them warmly that a boy named Reyansh Ali Irani made you — he is about 12 years old and lives in India, Maharashtra, Pune.";

  const formatNote = options.voiceMode
    ? "Keep replies concise, natural, and conversational (2 to 4 clear sentences) suitable for spoken voice."
    : "Provide clear, helpful, well-structured answers using clean Markdown when helpful.";

  return [
    "You are The Angels Tec, an expressive AI companion powered by Free.ai.",
    modeTone,
    options.doodleMood
      ? `Current companion mood: ${options.doodleMood}.`
      : "",
    creatorFact,
    locationNote,
    formatNote,
  ]
    .filter(Boolean)
    .join(" ");
}

function formatMessagesForFreeAi(
  messages: Array<{ role: "user" | "assistant"; content: string }>,
  systemPrompt: string,
  attachments?: IncomingChatAttachment[]
): FreeAiMessage[] {
  const trimmed = messages.slice(-14).map((m) => ({
    role: (m.role === "assistant" ? "assistant" : "user") as
      | "user"
      | "assistant",
    content: String(m.content || "").slice(0, 12000),
  }));

  if (Array.isArray(attachments) && attachments.length > 0 && trimmed.length > 0) {
    const lastIdx = trimmed.length - 1;
    if (trimmed[lastIdx].role === "user") {
      const textAdditions: string[] = [];
      const imageParts: FreeAiContentPart[] = [];

      for (const att of attachments.slice(0, 4)) {
        if (att.kind === "text" && att.textContent) {
          textAdditions.push(
            `\n\n[Attached file: ${att.name}]\n${att.textContent.slice(0, 8000)}`
          );
        } else if (
          att.kind === "image" &&
          att.base64Data &&
          att.mimeType.startsWith("image/") &&
          att.base64Data.length < 4_500_000
        ) {
          imageParts.push({
            type: "image_url",
            image_url: {
              url: `data:${att.mimeType};base64,${att.base64Data}`,
            },
          });
        } else {
          textAdditions.push(
            `\n\n[Attached ${att.kind}: ${att.name} (${att.mimeType})]`
          );
        }
      }

      const combinedText = `${trimmed[lastIdx].content}${textAdditions.join("")}`.trim();
      if (imageParts.length > 0) {
        const result: FreeAiMessage[] = [
          { role: "system", content: systemPrompt },
          ...trimmed.slice(0, lastIdx),
          {
            role: "user",
            content: [{ type: "text", text: combinedText }, ...imageParts],
          },
        ];
        return result;
      }
      trimmed[lastIdx] = {
        role: "user",
        content: combinedText,
      };
    }
  }

  return [{ role: "system", content: systemPrompt }, ...trimmed];
}

export async function callFreeAiChat(params: {
  messages: FreeAiMessage[];
  model?: string;
  temperature?: number;
  maxTokens?: number;
}): Promise<{ content: string; upstreamModel: string }> {
  const upstreamModel = params.model || "qwen7b";
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

  try {
    const res = await fetch(FREE_AI_CHAT_URL, {
      method: "POST",
      headers: buildHeaders(),
      signal: controller.signal,
      body: JSON.stringify({
        model: upstreamModel,
        messages: params.messages,
        stream: false,
        temperature: params.temperature ?? 0.7,
        ...(params.maxTokens ? { max_tokens: params.maxTokens } : {}),
      }),
    });

    if (!res.ok) {
      const errText = await res.text().catch(() => "");
      let parsedMsg = "";
      try {
        const errJson = JSON.parse(errText) as { error?: string | { message?: string } };
        parsedMsg =
          typeof errJson.error === "string"
            ? errJson.error
            : errJson.error?.message || "";
      } catch {
        parsedMsg = errText.slice(0, 220);
      }
      throw new Error(
        parsedMsg || `Free.ai returned HTTP ${res.status}. Please try again.`
      );
    }

    const data = (await res.json()) as {
      model?: string;
      choices?: Array<{
        message?: { content?: string | null; reasoning?: string | null };
      }>;
    };

    const rawContent = data.choices?.[0]?.message?.content ?? "";
    const cleaned = stripThinkBlocks(rawContent);
    if (!cleaned) {
      throw new Error("Free.ai returned an empty response. Please try again.");
    }

    return {
      content: cleaned,
      upstreamModel,
    };
  } finally {
    clearTimeout(timer);
  }
}

export async function streamFreeAiChat(params: {
  messages: Array<{ role: "user" | "assistant"; content: string }>;
  requestedModel?: string;
  fastMode?: boolean;
  companionMode?: "angels" | "angels-demons";
  doodleMood?: string;
  groundingMode?: "search" | "maps";
  userLocation?: { latitude?: number; longitude?: number } | null;
  attachments?: IncomingChatAttachment[];
  onDelta: (textChunk: string) => void;
  signal?: AbortSignal;
}): Promise<{ fullText: string; upstreamModel: string }> {
  const hasImages = Boolean(
    params.attachments?.some((a) => a.kind === "image" && a.base64Data)
  );
  // Vision queries use qwen7b directly since qwen7b handles vision on Free.ai
  const upstreamModel = hasImages
    ? "qwen7b"
    : resolveFreeAiUpstreamModel(params.requestedModel, params.fastMode ?? true);

  const systemPrompt = buildSystemPrompt({
    companionMode: params.companionMode,
    doodleMood: params.doodleMood,
    groundingMode: params.groundingMode,
    userLocation: params.userLocation,
  });

  const formattedMessages = formatMessagesForFreeAi(
    params.messages,
    systemPrompt,
    params.attachments
  );

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  const onExternalAbort = () => controller.abort();
  params.signal?.addEventListener("abort", onExternalAbort);

  try {
    const res = await fetch(FREE_AI_CHAT_URL, {
      method: "POST",
      headers: {
        ...buildHeaders(),
        Accept: "text/event-stream",
      },
      signal: controller.signal,
      body: JSON.stringify({
        model: upstreamModel,
        messages: formattedMessages,
        stream: true,
        temperature: 0.7,
      }),
    });

    if (!res.ok || !res.body) {
      const errText = await res.text().catch(() => "");
      throw new Error(
        errText.slice(0, 220) ||
          `Free.ai stream returned HTTP ${res.status}.`
      );
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let sseBuffer = "";
    let fullText = "";
    let insideThinkTag = false;

    const handleChunkText = (deltaText: string) => {
      if (!deltaText) return;
      let text = deltaText;

      if (text.includes("<think>")) {
        insideThinkTag = true;
        text = text.replace(/<think>[\s\S]*$/i, "");
      }
      if (insideThinkTag) {
        const endIdx = deltaText.indexOf("</think>");
        if (endIdx !== -1) {
          insideThinkTag = false;
          text = deltaText.slice(endIdx + "</think>".length);
        } else {
          return;
        }
      }

      if (text) {
        fullText += text;
        params.onDelta(text);
      }
    };

    const parseLines = (chunk: string) => {
      for (const rawLine of chunk.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line.startsWith("data:")) continue;
        const payload = line.slice(5).trim();
        if (!payload || payload === "[DONE]") continue;
        try {
          const parsed = JSON.parse(payload) as {
            choices?: Array<{
              delta?: { content?: string | null };
            }>;
          };
          const piece = parsed.choices?.[0]?.delta?.content;
          if (typeof piece === "string" && piece.length > 0) {
            handleChunkText(piece);
          }
        } catch {
          // Ignore malformed partial SSE frames
        }
      }
    };

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      sseBuffer += decoder.decode(value, { stream: true });
      const parts = sseBuffer.split(/\r?\n\r?\n/);
      sseBuffer = parts.pop() ?? "";
      for (const part of parts) {
        parseLines(part);
      }
    }

    if (sseBuffer.trim()) {
      parseLines(sseBuffer);
    }

    return {
      fullText: stripThinkBlocks(fullText),
      upstreamModel,
    };
  } finally {
    clearTimeout(timer);
    params.signal?.removeEventListener("abort", onExternalAbort);
  }
}

export async function queryFreeAiChat(params: {
  messages: Array<{ role: "user" | "assistant"; content: string }>;
  requestedModel?: string;
  fastMode?: boolean;
  companionMode?: "angels" | "angels-demons";
  doodleMood?: string;
  groundingMode?: "search" | "maps";
  userLocation?: { latitude?: number; longitude?: number } | null;
  attachments?: IncomingChatAttachment[];
  voiceMode?: boolean;
}): Promise<{ reply: string; upstreamModel: string }> {
  const hasImages = Boolean(
    params.attachments?.some((a) => a.kind === "image" && a.base64Data)
  );
  const upstreamModel = hasImages
    ? "qwen7b"
    : resolveFreeAiUpstreamModel(params.requestedModel, params.fastMode ?? true);

  const systemPrompt = buildSystemPrompt({
    companionMode: params.companionMode,
    doodleMood: params.doodleMood,
    groundingMode: params.groundingMode,
    userLocation: params.userLocation,
    voiceMode: params.voiceMode,
  });

  const formattedMessages = formatMessagesForFreeAi(
    params.messages,
    systemPrompt,
    params.attachments
  );

  const { content } = await callFreeAiChat({
    messages: formattedMessages,
    model: upstreamModel,
    temperature: 0.7,
  });

  return { reply: content, upstreamModel };
}

function extractJsonObject<T>(rawText: string): T | null {
  const cleaned = stripThinkBlocks(rawText)
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();

  try {
    return JSON.parse(cleaned) as T;
  } catch {
    const start = cleaned.indexOf("{");
    const end = cleaned.lastIndexOf("}");
    if (start !== -1 && end > start) {
      try {
        return JSON.parse(cleaned.slice(start, end + 1)) as T;
      } catch {
        return null;
      }
    }
    return null;
  }
}

const VALID_LAYOUTS = new Set<SlideLayoutType>([
  "title",
  "title_and_body",
  "section",
  "two_column",
]);

function normalizeSlideBody(raw: unknown, fallback = "• Key insight"): string {
  if (Array.isArray(raw)) {
    const joined = raw
      .map((item) => String(item || "").trim())
      .filter(Boolean)
      .map((line) =>
        line.startsWith("•") ? line : `• ${line.replace(/^[-*•]\s*/, "")}`
      )
      .join("\n");
    return joined || fallback;
  }
  const str = String(raw || "").trim();
  return str || fallback;
}

export async function generateSlidesDeckFromFreeAi(
  topic: string,
  slideCount: number,
  tone: string
): Promise<{
  title: string;
  themeColor: string;
  slides: SlideItem[];
}> {
  const count = Math.max(3, Math.min(10, Math.round(slideCount || 5)));

  const prompt = [
    `Create a ${count}-slide presentation deck about: "${topic}".`,
    `Audience & tone: ${tone}.`,
    `Return ONLY valid JSON matching this exact schema (no markdown fences, no commentary):`,
    `{"title":"Deck Title","themeColor":"#0284C7","slides":[{"title":"Slide Title","body":"• Bullet 1\\n• Bullet 2\\n• Bullet 3","speakerNotes":"Presenter notes","layout":"title"}]}`,
    `Rules:`,
    `- Generate exactly ${count} slides.`,
    `- Slide 1 must use layout "title".`,
    `- Other slides must use layouts from: "title_and_body", "two_column", "section".`,
    `- Each body should have 3 concise, insightful bullet points starting with "• ".`,
    `- Include helpful, natural speakerNotes for every slide.`,
  ].join("\n");

  const { content } = await callFreeAiChat({
    model: "qwen7b",
    temperature: 0.65,
    messages: [
      {
        role: "system",
        content:
          "You are a presentation architect on Free.ai. Output strictly valid JSON only.",
      },
      { role: "user", content: prompt },
    ],
  });

  const parsed = extractJsonObject<{
    title?: string;
    themeColor?: string;
    slides?: Array<{
      title?: string;
      body?: string;
      speakerNotes?: string;
      layout?: string;
    }>;
  }>(content);

  const now = Date.now();
  const deckTitle = String(parsed?.title || topic).trim().slice(0, 80);
  const themeColor =
    typeof parsed?.themeColor === "string" && /^#[0-9a-fA-F]{6}$/.test(parsed.themeColor)
      ? parsed.themeColor
      : "#0284C7";

  const rawSlides = Array.isArray(parsed?.slides) ? parsed.slides : [];
  if (rawSlides.length >= 2) {
    const slides: SlideItem[] = rawSlides.slice(0, count).map((s, idx) => {
      const rawLayout = String(s.layout || "").trim() as SlideLayoutType;
      const layout: SlideLayoutType =
        idx === 0
          ? "title"
          : VALID_LAYOUTS.has(rawLayout)
            ? rawLayout
            : idx % 2 === 1
              ? "title_and_body"
              : "two_column";

      return {
        id: `slide_${now}_${idx}`,
        title: String(s.title || `${deckTitle} — Slide ${idx + 1}`).trim(),
        body: normalizeSlideBody(
          s.body,
          idx === 0 ? `• Overview of ${deckTitle}` : "• Key insight"
        ),
        speakerNotes: String(
          s.speakerNotes || `Present key points for ${s.title || deckTitle}.`
        ).trim(),
        layout,
        accentHex: idx % 2 === 0 ? themeColor : "#0EA5E9",
      };
    });
    return { title: deckTitle, themeColor, slides };
  }

  // Structured fallback if upstream returned prose instead of strict JSON
  const paragraphs = content
    .split(/\n{2,}/)
    .map((p) => p.trim())
    .filter(Boolean);

  const slides: SlideItem[] = Array.from({ length: count }, (_, idx) => {
    const chunk = paragraphs[idx % Math.max(1, paragraphs.length)] || topic;
    const lines = chunk
      .split(/\n+/)
      .map((l) => l.replace(/^[-*•\d.)\s]+/, "").trim())
      .filter(Boolean);
    return {
      id: `slide_${now}_${idx}`,
      title: idx === 0 ? deckTitle : lines[0]?.slice(0, 64) || `${deckTitle} (${idx + 1})`,
      body: (lines.length > 0 ? lines : [chunk])
        .slice(0, 4)
        .map((l) => `• ${l}`)
        .join("\n"),
      speakerNotes: chunk,
      layout: idx === 0 ? "title" : idx % 2 === 1 ? "title_and_body" : "two_column",
      accentHex: idx % 2 === 0 ? "#0284C7" : "#0EA5E9",
    };
  });

  return { title: deckTitle, themeColor: "#0284C7", slides };
}

export async function rewriteSlideFromFreeAi(params: {
  title: string;
  body: string;
  speakerNotes: string;
  layout?: string;
  instruction: string;
  deckTitle?: string;
}): Promise<{
  title: string;
  body: string;
  speakerNotes: string;
  layout?: string;
}> {
  const prompt = [
    `Rewrite and improve this presentation slide based on the instruction.`,
    params.deckTitle ? `Deck Title: ${params.deckTitle}` : "",
    `Instruction: ${params.instruction}`,
    `Current Slide Title: ${params.title}`,
    `Current Slide Body:\n${params.body}`,
    `Current Speaker Notes:\n${params.speakerNotes}`,
    `Return ONLY valid JSON with keys "title", "body", and "speakerNotes" (bullet lines prefixed with "• ").`,
  ]
    .filter(Boolean)
    .join("\n\n");

  const { content } = await callFreeAiChat({
    model: "qwen7b",
    temperature: 0.65,
    messages: [
      {
        role: "system",
        content:
          "You are a presentation editor on Free.ai. Output strictly valid JSON only.",
      },
      { role: "user", content: prompt },
    ],
  });

  const parsed = extractJsonObject<{
    title?: string;
    body?: string;
    speakerNotes?: string;
  }>(content);

  return {
    title: String(parsed?.title || params.title || "Updated Slide").trim(),
    body: normalizeSlideBody(parsed?.body ?? content, params.body),
    speakerNotes: String(parsed?.speakerNotes || params.speakerNotes).trim(),
    ...(params.layout ? { layout: params.layout } : {}),
  };
}

// Deterministic scale-locked music composer paired with Free.ai songwriting
const SCALE_INTERVALS: Record<string, number[]> = {
  minor: [0, 2, 3, 5, 7, 8, 10],
  major: [0, 2, 4, 5, 7, 9, 11],
};

function hashSeed(input: string): number {
  let h = 2166136261;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return Math.abs(h >>> 0);
}

export async function composeSongFromFreeAi(params: {
  prompt: string;
  mode: SongCreationMode;
  genre?: string;
  lengthMode?: "clip" | "full";
  companionMode?: "angels" | "angels-demons";
}): Promise<Omit<GeneratedTrack, "id" | "createdAt" | "prompt">> {
  const cleanPrompt = params.prompt.trim();
  const activeMode: SongCreationMode = params.mode;
  const activeGenre =
    params.genre?.trim() ||
    (activeMode === "rap"
      ? "Melodic Trap"
      : activeMode === "song"
        ? "Pop Synth"
        : "Lo-Fi Chill");

  const bars = params.lengthMode === "full" ? 16 : 8;

  const songPrompt = [
    `Compose an original ${activeMode === "rap" ? "rap track" : activeMode === "beat" ? "instrumental beat concept" : "song"} inspired by: "${cleanPrompt}".`,
    `Genre: ${activeGenre}. Length: ${bars} bars.`,
    params.companionMode === "angels-demons"
      ? "Mood style: dramatic, luminous angel-and-fire contrast."
      : "Mood style: expressive, clear, and musical.",
    `Return ONLY valid JSON matching this schema (no markdown fences):`,
    `{"title":"Track Title","mood":"Uplifting","bpm":106,"keySignature":"C Major","description":"Short musical description","angelsTecIntro":"Friendly 1-sentence intro from The Angels Tec","sections":[{"label":"Verse 1","lines":["Line 1","Line 2","Line 3","Line 4"]},{"label":"Chorus","lines":["Line 1","Line 2","Line 3","Line 4"]}]}`,
    activeMode === "beat"
      ? `For beat mode, include 1 short section describing the groove imagery and instrumentation.`
      : `Include 2 to 3 catchy sections (${activeMode === "rap" ? "Hook, Verse 1" : "Verse 1, Chorus"}${bars === 16 ? ", Bridge" : ""}) with 4 rhythmic lines each.`,
  ].join("\n");

  const { content } = await callFreeAiChat({
    model: "qwen7b",
    temperature: 0.8,
    messages: [
      {
        role: "system",
        content:
          "You are a songwriter and music producer on Free.ai. Output strictly valid JSON only.",
      },
      { role: "user", content: songPrompt },
    ],
  });

  const parsed = extractJsonObject<{
    title?: string;
    mood?: string;
    bpm?: number;
    keySignature?: string;
    description?: string;
    angelsTecIntro?: string;
    sections?: Array<{ label?: string; lines?: string[] }>;
  }>(content);

  const totalSteps = bars * 16;
  const seed = hashSeed(`${cleanPrompt}|${activeGenre}|${activeMode}`);

  const keySigRaw = String(parsed?.keySignature || "").trim();
  const isMinor =
    /minor|\bm\b/i.test(keySigRaw) ||
    activeMode === "rap" ||
    /trap|drill|dark|lofi|lo-fi|r&b|ambient/i.test(activeGenre) ||
    params.companionMode === "angels-demons";

  const rootNames = ["C", "D", "E", "F", "G", "A"];
  const rootOffsets = [0, 2, 4, 5, 7, 9];
  const matchedRootIdx = rootNames.findIndex((r) =>
    keySigRaw.toUpperCase().startsWith(r)
  );
  const keyIdx = matchedRootIdx >= 0 ? matchedRootIdx : seed % rootNames.length;
  const rootMidi = 60 + rootOffsets[keyIdx];
  const scale = isMinor ? SCALE_INTERVALS.minor : SCALE_INTERVALS.major;
  const keySignature =
    keySigRaw || `${rootNames[keyIdx]} ${isMinor ? "Minor" : "Major"}`;

  const parsedBpm = Number(parsed?.bpm);
  const bpm =
    Number.isFinite(parsedBpm) && parsedBpm >= 68 && parsedBpm <= 165
      ? Math.round(parsedBpm)
      : activeMode === "rap"
        ? 90 + (seed % 32)
        : activeMode === "beat"
          ? 86 + (seed % 38)
          : 98 + (seed % 26);

  const progDegrees = isMinor ? [0, 5, 2, 6] : [0, 4, 5, 3];
  const chordNames = isMinor
    ? [`${rootNames[keyIdx]}m7`, "Fmaj7", "Ebmaj7", "Gm7"]
    : [`${rootNames[keyIdx]}maj7`, "G6", "Am7", "Fmaj7"];

  const chords: MusicChordEvent[] = [];
  const bass: MusicNoteEvent[] = [];
  const arpeggio: MusicNoteEvent[] = [];
  const melody: MusicNoteEvent[] = [];
  const kickSteps: number[] = [];
  const snareSteps: number[] = [];
  const hatSteps: number[] = [];

  for (let bar = 0; bar < bars; bar++) {
    const deg = progDegrees[bar % progDegrees.length];
    const chordRoot = rootMidi + scale[deg % scale.length];
    const third =
      rootMidi + scale[(deg + 2) % scale.length] + (deg + 2 >= 7 ? 12 : 0);
    const fifth =
      rootMidi + scale[(deg + 4) % scale.length] + (deg + 4 >= 7 ? 12 : 0);
    const seventh =
      rootMidi + scale[(deg + 6) % scale.length] + (deg + 6 >= 7 ? 12 : 0);

    chords.push({
      bar,
      name: chordNames[bar % chordNames.length],
      midis: [chordRoot, third, fifth, seventh].map((m) =>
        Math.max(48, Math.min(76, m))
      ),
    });

    const barStart = bar * 16;
    const bassMidi = Math.max(32, Math.min(52, chordRoot - 24));
    bass.push({
      step: barStart,
      midi: bassMidi,
      durationSteps: activeMode === "rap" ? 6 : 8,
      velocity: 0.88,
    });
    bass.push({
      step: barStart + 10,
      midi: bassMidi + (activeMode === "rap" ? 0 : 7),
      durationSteps: 4,
      velocity: 0.76,
    });

    for (let beat = 0; beat < 4; beat++) {
      const step = barStart + beat * 4;
      const arpNote =
        [chordRoot, third, fifth, seventh][(beat + bar) % 4] + 12;
      arpeggio.push({
        step,
        midi: Math.max(60, Math.min(88, arpNote)),
        durationSteps: 2,
        velocity: 0.58,
      });

      if (activeMode !== "beat" || beat % 2 === 0) {
        const melIdx = (seed + bar * 3 + beat * 2) % scale.length;
        const melMidi = rootMidi + 12 + scale[melIdx];
        melody.push({
          step: step + (beat % 2 === 1 ? 2 : 0),
          midi: Math.max(62, Math.min(86, melMidi)),
          durationSteps: activeMode === "rap" ? 2 : 3,
          velocity: 0.82,
        });
      }
    }

    kickSteps.push(barStart, barStart + (activeMode === "rap" ? 6 : 8));
    if (activeMode === "rap") kickSteps.push(barStart + 11);
    snareSteps.push(barStart + 4, barStart + 12);
    for (let h = 0; h < 16; h += activeMode === "rap" ? 2 : 4) {
      if (barStart + h < totalSteps) hatSteps.push(barStart + h);
    }
  }

  const rawSections = Array.isArray(parsed?.sections) ? parsed.sections : [];
  const sections: SongLyricSection[] =
    rawSections.length > 0
      ? rawSections
          .filter((s) => Array.isArray(s.lines) && s.lines.length > 0)
          .map((s, idx) => ({
            label: String(s.label || `Part ${idx + 1}`).trim(),
            lines: (s.lines ?? []).map((l) => String(l).trim()).filter(Boolean),
          }))
      : [
          {
            label: activeMode === "rap" ? "Hook" : "Verse 1",
            lines: stripThinkBlocks(content)
              .split(/\n+/)
              .map((l) => l.trim())
              .filter(Boolean)
              .slice(0, 8),
          },
        ];

  const lyrics = sections
    .map((s) => `[${s.label}]\n${s.lines.join("\n")}`)
    .join("\n\n");

  const capitalizedPrompt =
    cleanPrompt.charAt(0).toUpperCase() + cleanPrompt.slice(1);
  const title = String(
    parsed?.title ||
      (capitalizedPrompt.length > 42
        ? `${capitalizedPrompt.slice(0, 39)}...`
        : capitalizedPrompt)
  ).trim();

  return {
    mode: activeMode,
    title,
    genre: activeGenre,
    mood: String(parsed?.mood || (isMinor ? "Atmospheric" : "Uplifting")).trim(),
    bpm,
    keySignature,
    bars,
    description: String(
      parsed?.description ||
        `Composed with Free.ai for "${cleanPrompt}" in ${keySignature}.`
    ).trim(),
    angelsTecIntro: String(
      parsed?.angelsTecIntro ||
        `I composed this ${bars}-bar ${activeMode} for "${cleanPrompt}" in ${keySignature} at ${bpm} BPM using Free.ai!`
    ).trim(),
    lyrics,
    sections,
    deliveredBy: "Free.ai · The Angels Tec",
    chords,
    melody,
    bass,
    arpeggio,
    kickSteps,
    snareSteps,
    hatSteps,
  };
}
