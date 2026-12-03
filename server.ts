import "dotenv/config";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import zlib from "node:zlib";
import express from "express";
import { requireAuth, type AuthRequest } from "./src/middleware/auth.ts";
import { isDatabaseConfigured } from "./src/db/index.ts";
import {
  composeSongFromFreeAi,
  generateSlidesDeckFromFreeAi,
  isFreeAiApiKeyConfigured,
  queryFreeAiChat,
  rewriteSlideFromFreeAi,
  streamFreeAiChat,
  type IncomingChatAttachment,
} from "./src/server/freeAi.ts";
import {
  deleteUserThread,
  getOrCreateUser,
  listUserDecks,
  listUserThreadsWithMessages,
  upsertThreadAndMessages,
  upsertUserDeck,
} from "./src/db/users.ts";

const PORT = Number(process.env.PORT) || 3000;
const IS_PROD = process.env.NODE_ENV === "production";

function clampNumber(
  val: unknown,
  min: number,
  max: number,
  fallback: number
): number {
  const num = Number(val);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(min, Math.min(max, num));
}

function inferExpressionFromText(replyText: string, userText = ""): string {
  const combined = `${userText} ${replyText}`.toLowerCase();
  if (/\b(love|adore|heart|sweet|cherish|xoxo|darling|warmth)\b/.test(combined)) {
    return "love";
  }
  if (/\b(wow|whoa|surprise|shocked|unexpected|no way|astonishing)\b/.test(combined)) {
    return "surprised";
  }
  if (/\b(proud|nailed it|congrats|accomplished|milestone|well done|champion)\b/.test(combined)) {
    return "proud";
  }
  if (/\b(haha|hehe|joke|funny|playful|tease|wink|silly|giggle)\b/.test(combined)) {
    return "playful";
  }
  if (/\b(sleepy|tired|nap|bedtime|goodnight|yawn|drowsy|rest)\b/.test(combined)) {
    return "sleepy";
  }
  if (/\b(shy|blush|embarrass|nervous|awkward|bashful)\b/.test(combined)) {
    return "shy";
  }
  if (/\b(focus|step by step|equation|algorithm|debug|code|architecture|math)\b/.test(combined)) {
    return "focused";
  }
  if (/\b(sorry|care|gentle|breathe|stress|comfort|hug|tough|overwhelm|sad|miss)\b/.test(combined)) {
    return "empathetic";
  }
  if (/\b(amazing|awesome|woohoo|exciting|thrilled|celebrate|fantastic|sparkle)\b/.test(combined)) {
    return "excited";
  }
  if (/\b(calm|serene|peaceful|quiet|mindful|soothing|relax|meditate)\b/.test(combined)) {
    return "calm";
  }
  if (/\b(interesting|wonder|analyze|discover|investigate|how|why|explain)\b/.test(combined)) {
    return "curious";
  }
  return "cheerful";
}

// Attachment helpers live in ./src/server/freeAi.ts

function getWmoCondition(code: number): string {
  if (code === 0) return "Clear Sky";
  if (code === 1) return "Mainly Clear";
  if (code === 2) return "Partly Cloudy";
  if (code === 3) return "Overcast";
  if (code === 45 || code === 48) return "Foggy";
  if (code >= 51 && code <= 57) return "Light Drizzle";
  if (code >= 61 && code <= 67) return "Rain";
  if (code >= 71 && code <= 77) return "Snow";
  if (code >= 80 && code <= 82) return "Rain Showers";
  if (code >= 85 && code <= 86) return "Snow Showers";
  if (code >= 95) return "Thunderstorm";
  return "Fair";
}

function formatHourLabel(isoStr: string): string {
  const date = new Date(isoStr);
  if (Number.isNaN(date.getTime())) return isoStr.slice(11, 16) || "";
  return date.toLocaleTimeString([], { hour: "numeric" });
}

function formatDayLabel(isoStr: string, idx: number): string {
  if (idx === 0) return "Today";
  if (idx === 1) return "Tomorrow";
  const date = new Date(`${isoStr}T12:00:00`);
  if (Number.isNaN(date.getTime())) return isoStr;
  return date.toLocaleDateString([], { weekday: "short" });
}

async function startServer() {
  const app = express();
  app.use(express.json({ limit: "60mb" }));

  app.get("/api/health", (_req, res) => {
    res.json({ ok: true, service: "the-angels-tec" });
  });

  app.get("/api/ai/status", (_req, res) => {
    res.json({
      defaultModel: "free-ai",
      freeAi: {
        configured: true,
        apiKeyConfigured: isFreeAiApiKeyConfigured(),
        models: ["qwen7b", "deepseek-r1"],
      },
    });
  });

  app.get("/api/export-app", (_req, res) => {
    try {
      const rootDir = process.cwd();
      const excludedDirs = new Set([
        "node_modules",
        "dist",
        ".git",
        ".next",
        ".cache",
        "coverage",
        ".aistudio",
        ".vercel",
        "tmp",
      ]);
      const excludedFiles = new Set([
        ".env",
        ".env.local",
        ".env.production",
        ".env.development",
        ".DS_Store",
        "Thumbs.db",
        "server.js",
      ]);

      const crcTable = new Uint32Array(256);
      for (let n = 0; n < 256; n++) {
        let c = n;
        for (let k = 0; k < 8; k++) {
          c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
        }
        crcTable[n] = c >>> 0;
      }
      const computeCrc32 = (buf: Buffer): number => {
        let c = 0xffffffff;
        for (let i = 0; i < buf.length; i++) {
          c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
        }
        return (c ^ 0xffffffff) >>> 0;
      };

      const toDosDateTime = (date: Date) => {
        const yr = Math.max(1980, date.getFullYear());
        const dosTime =
          ((date.getHours() & 0x1f) << 11) |
          ((date.getMinutes() & 0x3f) << 5) |
          ((date.getSeconds() >> 1) & 0x1f);
        const dosDate =
          (((yr - 1980) & 0x7f) << 9) |
          (((date.getMonth() + 1) & 0x0f) << 5) |
          (date.getDate() & 0x1f);
        return { dosTime, dosDate };
      };

      const entries: Array<{ name: string; data: Buffer; mtime: Date }> = [];
      let hasReadme = false;

      const walk = (dirPath: string, relPrefix: string) => {
        const dirEntries = fs.readdirSync(dirPath, { withFileTypes: true });
        dirEntries.sort((a, b) => a.name.localeCompare(b.name));
        for (const entry of dirEntries) {
          const fullPath = path.join(dirPath, entry.name);
          const relPath = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
          if (entry.isDirectory()) {
            if (excludedDirs.has(entry.name)) continue;
            walk(fullPath, relPath);
          } else if (entry.isFile()) {
            const lower = entry.name.toLowerCase();
            if (
              excludedFiles.has(entry.name) ||
              lower.endsWith(".pem") ||
              lower.endsWith(".key") ||
              lower.endsWith(".zip") ||
              lower.endsWith(".log") ||
              lower.startsWith("service-account")
            ) {
              continue;
            }
            const stat = fs.statSync(fullPath);
            if (stat.size > 25 * 1024 * 1024) continue;
            if (relPath.toLowerCase() === "readme.md") {
              hasReadme = true;
            }
            entries.push({
              name: `the-angels-tec-app/${relPath.replace(/\\/g, "/")}`,
              data: fs.readFileSync(fullPath),
              mtime: stat.mtime,
            });
          }
        }
      };

      walk(rootDir, "");

      if (!hasReadme) {
        const readmeText = [
          "# The Angels Tec — Interactive Companion",
          "",
          "## Quick Start",
          "1. Install dependencies:",
          "   ```bash",
          "   npm install",
          "   ```",
          "2. Copy `.env.example` to `.env` and optionally add `FREE_AI_API_KEY` (plus optional `DATABASE_URL`).",
          "3. Start the app locally on port 3000:",
          "   ```bash",
          "   npm run dev",
          "   ```",
          "4. Build for production:",
          "   ```bash",
          "   npm run build",
          "   npm start",
          "   ```",
          "",
        ].join("\n");
        entries.push({
          name: "the-angels-tec-app/README.md",
          data: Buffer.from(readmeText, "utf8"),
          mtime: new Date(),
        });
      }

      const localParts: Buffer[] = [];
      const centralParts: Buffer[] = [];
      let offset = 0;

      for (const item of entries) {
        const nameBuf = Buffer.from(item.name, "utf8");
        const uncompressed = item.data;
        const crc = computeCrc32(uncompressed);
        const deflated =
          uncompressed.length > 0 ? zlib.deflateRawSync(uncompressed) : uncompressed;
        const useDeflate =
          uncompressed.length > 0 && deflated.length < uncompressed.length;
        const compressed = useDeflate ? deflated : uncompressed;
        const method = useDeflate ? 8 : 0;
        const { dosTime, dosDate } = toDosDateTime(item.mtime);

        const localHeader = Buffer.alloc(30);
        localHeader.writeUInt32LE(0x04034b50, 0);
        localHeader.writeUInt16LE(20, 4);
        localHeader.writeUInt16LE(0x0800, 6);
        localHeader.writeUInt16LE(method, 8);
        localHeader.writeUInt16LE(dosTime, 10);
        localHeader.writeUInt16LE(dosDate, 12);
        localHeader.writeUInt32LE(crc, 14);
        localHeader.writeUInt32LE(compressed.length, 18);
        localHeader.writeUInt32LE(uncompressed.length, 22);
        localHeader.writeUInt16LE(nameBuf.length, 26);
        localHeader.writeUInt16LE(0, 28);

        localParts.push(localHeader, nameBuf, compressed);

        const centralHeader = Buffer.alloc(46);
        centralHeader.writeUInt32LE(0x02014b50, 0);
        centralHeader.writeUInt16LE(20, 4);
        centralHeader.writeUInt16LE(20, 6);
        centralHeader.writeUInt16LE(0x0800, 8);
        centralHeader.writeUInt16LE(method, 10);
        centralHeader.writeUInt16LE(dosTime, 12);
        centralHeader.writeUInt16LE(dosDate, 14);
        centralHeader.writeUInt32LE(crc, 16);
        centralHeader.writeUInt32LE(compressed.length, 20);
        centralHeader.writeUInt32LE(uncompressed.length, 24);
        centralHeader.writeUInt16LE(nameBuf.length, 28);
        centralHeader.writeUInt16LE(0, 30);
        centralHeader.writeUInt16LE(0, 32);
        centralHeader.writeUInt16LE(0, 34);
        centralHeader.writeUInt16LE(0, 36);
        centralHeader.writeUInt32LE(0, 38);
        centralHeader.writeUInt32LE(offset, 42);

        centralParts.push(centralHeader, nameBuf);
        offset += localHeader.length + nameBuf.length + compressed.length;
      }

      const centralDirBuf = Buffer.concat(centralParts);
      const eocd = Buffer.alloc(22);
      eocd.writeUInt32LE(0x06054b50, 0);
      eocd.writeUInt16LE(0, 4);
      eocd.writeUInt16LE(0, 6);
      eocd.writeUInt16LE(entries.length, 8);
      eocd.writeUInt16LE(entries.length, 10);
      eocd.writeUInt32LE(centralDirBuf.length, 12);
      eocd.writeUInt32LE(offset, 16);
      eocd.writeUInt16LE(0, 20);

      const zipBuffer = Buffer.concat([...localParts, centralDirBuf, eocd]);
      res.setHeader("Content-Type", "application/zip");
      res.setHeader(
        "Content-Disposition",
        'attachment; filename="the-angels-tec-app.zip"'
      );
      res.setHeader("Cache-Control", "no-store");
      res.setHeader("Content-Length", String(zipBuffer.length));
      res.send(zipBuffer);
    } catch (err) {
      const msg =
        err instanceof Error ? err.message : "Failed to export app archive.";
      res.status(500).json({ error: msg });
    }
  });

  // Live weather forecast endpoint powered by Open-Meteo
  app.get("/api/weather", async (req, res) => {
    try {
      const latParam = req.query.lat ? Number(req.query.lat) : NaN;
      const lonParam = req.query.lon ? Number(req.query.lon) : NaN;
      const cityParam =
        typeof req.query.city === "string" ? req.query.city.trim() : "";

      let latitude = latParam;
      let longitude = lonParam;
      let locationLabel = "";

      if (
        cityParam &&
        (!Number.isFinite(latitude) || !Number.isFinite(longitude))
      ) {
        const geoRes = await fetch(
          `https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(
            cityParam
          )}&count=1&language=en&format=json`
        );
        if (geoRes.ok) {
          const geoJson = (await geoRes.json()) as {
            results?: Array<{
              latitude: number;
              longitude: number;
              name: string;
              admin1?: string;
              country?: string;
            }>;
          };
          const first = geoJson.results?.[0];
          if (first) {
            latitude = first.latitude;
            longitude = first.longitude;
            locationLabel = [first.name, first.admin1 || first.country]
              .filter(Boolean)
              .join(", ");
          }
        }
      }

      if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) {
        res.status(400).json({
          error:
            "Provide either valid lat/lon coordinates or a city name to fetch weather.",
        });
        return;
      }

      if (!locationLabel) {
        try {
          const revRes = await fetch(
            `https://nominatim.openstreetmap.org/reverse?lat=${latitude}&lon=${longitude}&format=json`,
            {
              headers: {
                "User-Agent": "the-angels-tec/1.0",
              },
            }
          );
          if (revRes.ok) {
            const revJson = (await revRes.json()) as {
              address?: {
                city?: string;
                town?: string;
                village?: string;
                state?: string;
                country?: string;
              };
            };
            const a = revJson.address;
            const city = a?.city || a?.town || a?.village || "";
            locationLabel =
              [city, a?.state || a?.country].filter(Boolean).join(", ") ||
              "Your Location";
          }
        } catch {
          locationLabel = "Your Location";
        }
      }

      const wxUrl = `https://api.open-meteo.com/v1/forecast?latitude=${encodeURIComponent(
        String(latitude)
      )}&longitude=${encodeURIComponent(
        String(longitude)
      )}&current=temperature_2m,apparent_temperature,relative_humidity_2m,wind_speed_10m,weather_code,is_day&hourly=temperature_2m,weather_code&daily=weather_code,temperature_2m_max,temperature_2m_min&timezone=auto&forecast_days=4`;

      const wxRes = await fetch(wxUrl);
      if (!wxRes.ok) {
        throw new Error(`Weather upstream responded with ${wxRes.status}`);
      }
      const wx = (await wxRes.json()) as {
        current?: {
          time?: string;
          temperature_2m?: number;
          apparent_temperature?: number;
          relative_humidity_2m?: number;
          wind_speed_10m?: number;
          weather_code?: number;
          is_day?: number;
        };
        hourly?: {
          time?: string[];
          temperature_2m?: number[];
          weather_code?: number[];
        };
        daily?: {
          time?: string[];
          weather_code?: number[];
          temperature_2m_max?: number[];
          temperature_2m_min?: number[];
        };
      };

      const cur = wx.current ?? {};
      const curTime = cur.time || "";
      const hourlyTimes = wx.hourly?.time ?? [];
      const startHourIdx = Math.max(
        0,
        hourlyTimes.findIndex((t) => t >= curTime)
      );

      const hourly = hourlyTimes
        .slice(startHourIdx, startHourIdx + 6)
        .map((t, offset) => {
          const i = startHourIdx + offset;
          const code = Number(wx.hourly?.weather_code?.[i] ?? 0);
          return {
            timeLabel: offset === 0 ? "Now" : formatHourLabel(t),
            tempC: Math.round(
              Number(wx.hourly?.temperature_2m?.[i] ?? cur.temperature_2m ?? 20)
            ),
            condition: getWmoCondition(code),
            code,
          };
        });

      const daily = (wx.daily?.time ?? []).slice(0, 3).map((d, idx) => {
        const code = Number(wx.daily?.weather_code?.[idx] ?? 0);
        return {
          dayLabel: formatDayLabel(d, idx),
          tempMaxC: Math.round(Number(wx.daily?.temperature_2m_max?.[idx] ?? 22)),
          tempMinC: Math.round(Number(wx.daily?.temperature_2m_min?.[idx] ?? 15)),
          condition: getWmoCondition(code),
          code,
        };
      });

      const weatherCode = Number(cur.weather_code ?? 0);

      res.json({
        locationLabel: locationLabel || "Your Location",
        latitude,
        longitude,
        temperatureC: Math.round(Number(cur.temperature_2m ?? 20)),
        feelsLikeC: Math.round(
          Number(cur.apparent_temperature ?? cur.temperature_2m ?? 20)
        ),
        humidity: Math.round(Number(cur.relative_humidity_2m ?? 50)),
        windKmh: Math.round(Number(cur.wind_speed_10m ?? 8)),
        condition: getWmoCondition(weatherCode),
        weatherCode,
        isDay: Number(cur.is_day ?? 1) === 1,
        hourly,
        daily,
        fetchedAt: Date.now(),
      });
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : "Failed to fetch weather.",
      });
    }
  });

  // Streaming SSE chat endpoint routed through Free.ai
  app.post("/api/chat/stream", async (req, res) => {
    res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
    res.setHeader("Cache-Control", "no-cache, no-transform");
    res.setHeader("Connection", "keep-alive");
    res.flushHeaders?.();

    const sendEvent = (payload: Record<string, unknown>) => {
      if (!res.writableEnded) {
        res.write(`data: ${JSON.stringify(payload)}\n\n`);
      }
    };

    const abortController = new AbortController();
    let clientClosed = false;
    res.on("close", () => {
      if (!res.writableEnded) {
        clientClosed = true;
        abortController.abort();
      }
    });

    try {
      const {
        messages,
        model,
        fastMode,
        companionMode,
        doodleMood,
        groundingMode,
        userLocation,
        attachments,
      } = req.body as {
        messages?: Array<{ role: "user" | "assistant"; content: string }>;
        model?: string;
        fastMode?: boolean;
        companionMode?: "angels" | "angels-demons";
        doodleMood?: string;
        groundingMode?: "search" | "maps";
        userLocation?: { latitude?: number; longitude?: number } | null;
        attachments?: IncomingChatAttachment[];
      };

      if (!Array.isArray(messages) || messages.length === 0) {
        sendEvent({ type: "error", error: "Messages array is required." });
        res.end();
        return;
      }

      const lastUserText = String(
        messages[messages.length - 1]?.content || ""
      ).trim();

      if (!lastUserText && (!Array.isArray(attachments) || attachments.length === 0)) {
        sendEvent({ type: "error", error: "Please enter a message for Free.ai." });
        res.end();
        return;
      }

      const activeModel =
        model === "free-ai-thinking" ? "free-ai-thinking" : "free-ai";
      const activeGrounding: "search" | "maps" =
        groundingMode === "maps" ? "maps" : "search";

      const { fullText } = await streamFreeAiChat({
        messages,
        requestedModel: activeModel,
        fastMode: fastMode ?? true,
        companionMode,
        doodleMood,
        groundingMode: activeGrounding,
        userLocation,
        attachments,
        signal: abortController.signal,
        onDelta: (piece) => {
          if (!clientClosed && !res.writableEnded) {
            sendEvent({ type: "delta", text: piece });
          }
        },
      });

      const expression = inferExpressionFromText(fullText, lastUserText);

      sendEvent({
        type: "done",
        expression,
        modelUsed: activeModel,
        groundingMode: activeGrounding,
      });
      res.end();
    } catch (err) {
      if (!clientClosed) {
        const msg =
          err instanceof Error ? err.message : "Free.ai chat request failed.";
        sendEvent({ type: "error", error: msg });
      }
      if (!res.writableEnded) res.end();
    }
  });

  // Non-streaming chat endpoint routed through Free.ai
  app.post("/api/chat", async (req, res) => {
    try {
      const {
        messages,
        model,
        fastMode,
        companionMode,
        doodleMood,
        groundingMode,
        userLocation,
        attachments,
      } = req.body as {
        messages?: Array<{ role: "user" | "assistant"; content: string }>;
        model?: string;
        fastMode?: boolean;
        companionMode?: "angels" | "angels-demons";
        doodleMood?: string;
        groundingMode?: "search" | "maps";
        userLocation?: { latitude?: number; longitude?: number } | null;
        attachments?: IncomingChatAttachment[];
      };

      if (!Array.isArray(messages) || messages.length === 0) {
        res.status(400).json({ error: "Messages array is required." });
        return;
      }

      const lastUserText = String(
        messages[messages.length - 1]?.content || ""
      ).trim();
      if (!lastUserText && (!Array.isArray(attachments) || attachments.length === 0)) {
        res.status(400).json({ error: "Please enter a message for Free.ai." });
        return;
      }

      const activeModel =
        model === "free-ai-thinking" ? "free-ai-thinking" : "free-ai";
      const activeGrounding: "search" | "maps" =
        groundingMode === "maps" ? "maps" : "search";

      const { reply } = await queryFreeAiChat({
        messages,
        requestedModel: activeModel,
        fastMode: fastMode ?? true,
        companionMode,
        doodleMood,
        groundingMode: activeGrounding,
        userLocation,
        attachments,
      });

      const expression = inferExpressionFromText(reply, lastUserText);

      res.json({
        reply,
        expression,
        modelUsed: activeModel,
        groundingMode: activeGrounding,
      });
    } catch (err) {
      res.status(502).json({
        error: err instanceof Error ? err.message : "Free.ai query failed.",
      });
    }
  });

  // Song & Beat endpoints routed through Free.ai
  app.post("/api/music/compose", async (req, res) => {
    try {
      const { prompt, lengthMode } = req.body as {
        prompt?: string;
        lengthMode?: "clip" | "full";
      };

      const cleanPrompt = String(prompt || "").trim();
      if (!cleanPrompt) {
        res.status(400).json({ error: "Music prompt is required." });
        return;
      }

      const track = await composeSongFromFreeAi({
        prompt: cleanPrompt,
        mode: "song",
        lengthMode: lengthMode === "full" ? "full" : "clip",
      });

      res.json(track);
    } catch (err) {
      res.status(502).json({
        error: err instanceof Error ? err.message : "Music creation with Free.ai failed.",
      });
    }
  });

  app.post("/api/song-rap/generate", async (req, res) => {
    try {
      const { prompt, mode, genre, lengthMode, companionMode } = req.body as {
        prompt?: string;
        mode?: "song" | "rap" | "beat";
        genre?: string;
        lengthMode?: "clip" | "full";
        companionMode?: "angels" | "angels-demons";
      };

      const cleanPrompt = String(prompt || "").trim();
      if (!cleanPrompt) {
        res
          .status(400)
          .json({ error: "Please enter a topic or vibe for your track." });
        return;
      }

      const activeMode: "song" | "rap" | "beat" =
        mode === "rap" ? "rap" : mode === "beat" ? "beat" : "song";

      const track = await composeSongFromFreeAi({
        prompt: cleanPrompt,
        mode: activeMode,
        genre,
        lengthMode: lengthMode === "full" ? "full" : "clip",
        companionMode,
      });

      res.json(track);
    } catch (err) {
      res.status(502).json({
        error:
          err instanceof Error
            ? err.message
            : "Song & Rap creation with Free.ai failed.",
      });
    }
  });

  // Slide Deck Generator routed through Free.ai
  app.post("/api/slides/generate", async (req, res) => {
    try {
      const { topic, slideCount, audienceTone, tone: requestedTone } =
        req.body as {
          topic?: string;
          slideCount?: number;
          audienceTone?: string;
          tone?: string;
        };
      const cleanTopic = String(topic || "").trim();
      if (!cleanTopic) {
        res.status(400).json({ error: "Presentation topic is required." });
        return;
      }

      const count = Math.round(clampNumber(slideCount, 3, 10, 5));
      const tone = String(
        audienceTone || requestedTone || "clear, inspiring, visual"
      ).trim();

      const deck = await generateSlidesDeckFromFreeAi(cleanTopic, count, tone);

      res.json(deck);
    } catch (err) {
      res.status(502).json({
        error:
          err instanceof Error
            ? err.message
            : "Slide deck generation with Free.ai failed.",
      });
    }
  });

  // Slide Rewriter routed through Free.ai
  app.post("/api/slides/rewrite", async (req, res) => {
    try {
      const bodyObj = req.body as {
        title?: string;
        body?: string;
        speakerNotes?: string;
        layout?: string;
        instruction?: string;
        deckTitle?: string;
        slide?: {
          title?: string;
          body?: string;
          speakerNotes?: string;
          layout?: string;
        };
      };

      const title = bodyObj.slide?.title ?? bodyObj.title ?? "";
      const body = bodyObj.slide?.body ?? bodyObj.body ?? "";
      const speakerNotes =
        bodyObj.slide?.speakerNotes ?? bodyObj.speakerNotes ?? "";
      const layout = bodyObj.slide?.layout ?? bodyObj.layout;
      const instruction = String(
        bodyObj.instruction || "Polish and enrich with clear key facts"
      ).trim();

      const rewritten = await rewriteSlideFromFreeAi({
        title,
        body,
        speakerNotes,
        layout,
        instruction,
        deckTitle: bodyObj.deckTitle,
      });

      res.json(rewritten);
    } catch (err) {
      res.status(502).json({
        error:
          err instanceof Error
            ? err.message
            : "Slide rewrite with Free.ai failed.",
      });
    }
  });

  // Voice text-turn endpoint routed through Free.ai
  app.post("/api/voice/turn", async (req, res) => {
    try {
      const { transcript, text, companionMode } = req.body as {
        transcript?: string;
        text?: string;
        companionMode?: "angels" | "angels-demons";
      };
      const cleanQuery = String(transcript || text || "").trim();
      if (!cleanQuery) {
        res.status(400).json({
          error: "Spoken text transcript is required for Free.ai voice turn.",
        });
        return;
      }

      const { reply } = await queryFreeAiChat({
        messages: [{ role: "user", content: cleanQuery }],
        requestedModel: "free-ai",
        fastMode: true,
        companionMode,
        voiceMode: true,
      });
      const expression = inferExpressionFromText(reply, cleanQuery);

      res.json({
        transcript: cleanQuery,
        reply,
        expression,
      });
    } catch (err) {
      res.status(502).json({
        error:
          err instanceof Error
            ? err.message
            : "Voice Free.ai query failed.",
      });
    }
  });

  // Cloud SQL Persistence Endpoints (Firebase Bearer Token Authenticated)
  app.get("/api/db/threads", requireAuth, async (req: AuthRequest, res) => {
    try {
      if (!req.user?.uid) {
        res.status(401).json({ error: "Unauthorized" });
        return;
      }
      if (!isDatabaseConfigured) {
        res.status(503).json({ error: "Database is not configured." });
        return;
      }
      const user = await getOrCreateUser(
        req.user.uid,
        req.user.email || `${req.user.uid}@users.local`,
        req.user.name
      );
      const threads = await listUserThreadsWithMessages(user.id);
      res.json({ threads });
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : "Database unavailable.",
      });
    }
  });

  app.post("/api/db/threads", requireAuth, async (req: AuthRequest, res) => {
    try {
      if (!req.user?.uid) {
        res.status(401).json({ error: "Unauthorized" });
        return;
      }
      if (!isDatabaseConfigured) {
        res.status(503).json({ error: "Database is not configured." });
        return;
      }
      type IncomingThreadMessage = {
        id: string;
        role: string;
        content: string;
        timestamp?: number;
        expression?: string;
        source?: string;
        modelUsed?: string;
        groundingMode?: string;
        groundingSources?: unknown;
        weather?: unknown;
        attachments?: unknown;
      };
      type IncomingThread = {
        id: string;
        title?: string;
        createdAt?: number;
        updatedAt?: number;
        messages?: IncomingThreadMessage[];
      };

      const bodyObj = req.body as {
        thread?: IncomingThread;
      } & Partial<IncomingThread>;
      const rawThread = bodyObj.thread ?? bodyObj;
      if (!rawThread?.id) {
        res.status(400).json({ error: "Thread payload is required." });
        return;
      }

      const now = Date.now();
      const normalizedThread = {
        id: String(rawThread.id),
        title: String(rawThread.title || "New Conversation"),
        createdAt:
          typeof rawThread.createdAt === "number" ? rawThread.createdAt : now,
        updatedAt:
          typeof rawThread.updatedAt === "number" ? rawThread.updatedAt : now,
        messages: Array.isArray(rawThread.messages)
          ? rawThread.messages
              .filter((m) => Boolean(m?.id))
              .map((m) => ({
                ...m,
                timestamp: typeof m.timestamp === "number" ? m.timestamp : now,
              }))
          : [],
      };

      const user = await getOrCreateUser(
        req.user.uid,
        req.user.email || `${req.user.uid}@users.local`,
        req.user.name
      );
      await upsertThreadAndMessages(user.id, normalizedThread);
      res.json({ ok: true });
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Database unavailable.";
      res.status(msg.startsWith("Forbidden:") ? 403 : 500).json({ error: msg });
    }
  });

  app.delete(
    "/api/db/threads/:threadId",
    requireAuth,
    async (req: AuthRequest, res) => {
      try {
        if (!req.user?.uid) {
          res.status(401).json({ error: "Unauthorized" });
          return;
        }
        if (!isDatabaseConfigured) {
          res.status(503).json({ error: "Database is not configured." });
          return;
        }
        const rawThreadId = req.params.threadId;
        const threadId = Array.isArray(rawThreadId)
          ? rawThreadId[0]
          : rawThreadId;
        if (!threadId) {
          res.status(400).json({ error: "threadId is required." });
          return;
        }
        const user = await getOrCreateUser(
          req.user.uid,
          req.user.email || `${req.user.uid}@users.local`,
          req.user.name
        );
        await deleteUserThread(user.id, threadId);
        res.json({ ok: true });
      } catch (err) {
        res.status(500).json({
          error: err instanceof Error ? err.message : "Database unavailable.",
        });
      }
    }
  );

  app.get("/api/db/decks", requireAuth, async (req: AuthRequest, res) => {
    try {
      if (!req.user?.uid) {
        res.status(401).json({ error: "Unauthorized" });
        return;
      }
      if (!isDatabaseConfigured) {
        res.status(503).json({ error: "Database is not configured." });
        return;
      }
      const user = await getOrCreateUser(
        req.user.uid,
        req.user.email || `${req.user.uid}@users.local`,
        req.user.name
      );
      const decks = await listUserDecks(user.id);
      res.json({ decks });
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : "Database unavailable.",
      });
    }
  });

  app.post("/api/db/decks", requireAuth, async (req: AuthRequest, res) => {
    try {
      if (!req.user?.uid) {
        res.status(401).json({ error: "Unauthorized" });
        return;
      }
      if (!isDatabaseConfigured) {
        res.status(503).json({ error: "Database is not configured." });
        return;
      }
      type IncomingDeck = {
        id: string;
        presentationId?: string | null;
        title?: string;
        slidesJson?: unknown;
        slides?: unknown;
      };
      const bodyObj = req.body as {
        deck?: IncomingDeck;
      } & Partial<IncomingDeck>;
      const rawDeck = bodyObj.deck ?? bodyObj;
      if (!rawDeck?.id) {
        res.status(400).json({ error: "Deck payload is required." });
        return;
      }
      const rawSlidesPayload = rawDeck.slidesJson ?? rawDeck.slides ?? "[]";
      const serializedSlides =
        typeof rawSlidesPayload === "string"
          ? rawSlidesPayload
          : JSON.stringify(rawSlidesPayload);

      const user = await getOrCreateUser(
        req.user.uid,
        req.user.email || `${req.user.uid}@users.local`,
        req.user.name
      );
      const saved = await upsertUserDeck(user.id, {
        id: String(rawDeck.id),
        presentationId: rawDeck.presentationId ?? null,
        title: String(rawDeck.title || "Untitled Presentation"),
        slidesJson: serializedSlides,
      });
      res.json({ deck: saved });
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Database unavailable.";
      res.status(msg.startsWith("Forbidden:") ? 403 : 500).json({ error: msg });
    }
  });

  const server = http.createServer(app);

  if (!IS_PROD) {
    const { createServer: createViteServer } = await import("vite");
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        hmr: false,
      },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), "dist");
    app.use(express.static(distDir));
    app.get("/{*splat}", (_req, res) => {
      res.sendFile(path.join(distDir, "index.html"));
    });
  }

  server.listen(PORT, "0.0.0.0", () => {
    console.log(`The Angels Tec server listening on http://0.0.0.0:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error("Failed to start server:", err);
  process.exit(1);
});
