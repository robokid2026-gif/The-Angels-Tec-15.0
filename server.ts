import "dotenv/config";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import zlib from "node:zlib";
import express from "express";
import { requireAuth, type AuthRequest } from "./src/middleware/auth.ts";
import { isDatabaseConfigured } from "./src/db/index.ts";
import {
  deleteUserThread,
  getOrCreateUser,
  listUserDecks,
  listUserThreadsWithMessages,
  upsertThreadAndMessages,
  upsertUserDeck,
} from "./src/db/users.ts";
import {
  checkGeminiStatus,
  composeSongWithGemini,
  generateSlidesWithGemini,
  generateVoiceTurnWithGemini,
  rewriteSlideWithGemini,
  streamGeminiChat,
} from "./src/server/gemini.ts";
import type {
  ChatAttachment,
  ChatGroundingMode,
  CompanionMode,
  DoodleExpression,
  SlideItem,
  SongCreationMode,
  UserLocation,
  WeatherForecastData,
} from "./src/types.ts";

const PORT = Number(process.env.PORT) || 3000;
const IS_PROD = process.env.NODE_ENV === "production";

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
    res.json({ ok: true, service: "the-angels-tec", engine: "gemini" });
  });

  app.get("/api/ai/status", (_req, res) => {
    res.json(checkGeminiStatus());
  });

  app.post("/api/chat/stream", async (req, res) => {
    const abortController = new AbortController();
    res.on("close", () => {
      if (!res.writableEnded) {
        abortController.abort();
      }
    });

    res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
    res.setHeader("Cache-Control", "no-cache, no-transform");
    res.setHeader("Connection", "keep-alive");

    const sendEvent = (payload: Record<string, unknown>) => {
      if (!res.writableEnded) {
        res.write(`data: ${JSON.stringify(payload)}\n\n`);
      }
    };

    try {
      const body = req.body as {
        messages?: Array<{ role?: string; content?: string }>;
        model?: string;
        doodleMood?: DoodleExpression;
        companionMode?: CompanionMode;
        fastMode?: boolean;
        groundingMode?: ChatGroundingMode;
        userLocation?: UserLocation | null;
        attachments?: ChatAttachment[];
        weatherData?: WeatherForecastData;
      };

      const messages = Array.isArray(body?.messages)
        ? body.messages
            .filter((m) => m && typeof m.content === "string")
            .map((m) => ({
              role: (m.role === "assistant" ? "assistant" : "user") as
                | "user"
                | "assistant",
              content: String(m.content || ""),
            }))
        : [];

      if (messages.length === 0) {
        sendEvent({ type: "error", error: "Please provide a message." });
        res.end();
        return;
      }

      const result = await streamGeminiChat({
        messages,
        requestedModel: typeof body?.model === "string" ? body.model : undefined,
        doodleMood: body?.doodleMood,
        companionMode: body?.companionMode,
        fastMode: Boolean(body?.fastMode),
        groundingMode: body?.groundingMode,
        userLocation: body?.userLocation,
        attachments: Array.isArray(body?.attachments) ? body.attachments : undefined,
        weatherData: body?.weatherData,
        signal: abortController.signal,
        onDelta: (text) => {
          sendEvent({ type: "delta", text });
        },
      });

      sendEvent({
        type: "done",
        replyText: result.replyText,
        expression: result.expression,
        modelUsed: result.modelUsed,
        groundingMode: result.groundingMode,
        groundingSources: result.groundingSources,
      });
      res.end();
    } catch (err) {
      sendEvent({
        type: "error",
        error:
          err instanceof Error
            ? err.message
            : "Could not complete Gemini AI request.",
      });
      res.end();
    }
  });

  app.post("/api/voice/turn", async (req, res) => {
    try {
      const body = req.body as {
        history?: Array<{ role?: string; content?: string }>;
        companionMode?: CompanionMode;
        model?: string;
      };
      const history = Array.isArray(body?.history)
        ? body.history
            .filter((m) => m && typeof m.content === "string")
            .map((m) => ({
              role: (m.role === "assistant" ? "assistant" : "user") as
                | "user"
                | "assistant",
              content: String(m.content || ""),
            }))
        : [];

      if (history.length === 0) {
        res.status(400).json({ error: "Voice conversation history is required." });
        return;
      }

      const result = await generateVoiceTurnWithGemini({
        history,
        companionMode: body?.companionMode,
        requestedModel: typeof body?.model === "string" ? body.model : undefined,
      });
      res.json(result);
    } catch (err) {
      res.status(502).json({
        error:
          err instanceof Error
            ? err.message
            : "Could not complete Direct Talk turn with Gemini AI.",
      });
    }
  });

  app.post("/api/slides/generate", async (req, res) => {
    try {
      const body = req.body as {
        topic?: string;
        slideCount?: number;
        tone?: string;
        model?: string;
      };
      const topic = String(body?.topic || "").trim();
      if (!topic) {
        res.status(400).json({ error: "Presentation topic is required." });
        return;
      }
      const deck = await generateSlidesWithGemini({
        topic,
        slideCount: Number(body?.slideCount || 5),
        tone: String(body?.tone || "Clean & Executive"),
        requestedModel: typeof body?.model === "string" ? body.model : undefined,
      });
      res.json(deck);
    } catch (err) {
      res.status(502).json({
        error:
          err instanceof Error
            ? err.message
            : "Could not generate slides with Gemini AI.",
      });
    }
  });

  app.post("/api/slides/rewrite", async (req, res) => {
    try {
      const body = req.body as {
        slide?: SlideItem;
        instruction?: string;
        deckTitle?: string;
        model?: string;
      };
      if (!body?.slide) {
        res.status(400).json({ error: "Slide payload is required." });
        return;
      }
      const updated = await rewriteSlideWithGemini({
        slide: body.slide,
        instruction: String(body?.instruction || "Refine copy clearly"),
        deckTitle: String(body?.deckTitle || "Presentation"),
        requestedModel: typeof body?.model === "string" ? body.model : undefined,
      });
      res.json(updated);
    } catch (err) {
      res.status(502).json({
        error:
          err instanceof Error
            ? err.message
            : "Could not rewrite slide with Gemini AI.",
      });
    }
  });

  app.post("/api/music/compose", async (req, res) => {
    try {
      const body = req.body as {
        prompt?: string;
        mode?: SongCreationMode;
        genre?: string;
        lengthMode?: "clip" | "full";
        companionMode?: CompanionMode;
        model?: string;
      };
      const prompt = String(body?.prompt || "").trim();
      if (!prompt) {
        res.status(400).json({ error: "Song prompt is required." });
        return;
      }
      const mode: SongCreationMode =
        body?.mode === "rap" || body?.mode === "beat" ? body.mode : "song";
      const track = await composeSongWithGemini({
        prompt,
        mode,
        genre: String(body?.genre || "Ambient Pop"),
        lengthMode: body?.lengthMode === "full" ? "full" : "clip",
        companionMode: body?.companionMode,
        requestedModel: typeof body?.model === "string" ? body.model : undefined,
      });
      res.json(track);
    } catch (err) {
      res.status(502).json({
        error:
          err instanceof Error
            ? err.message
            : "Could not compose music with Gemini AI.",
      });
    }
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
          "2. Copy `.env.example` to `.env` if setting `APP_URL`.",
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
