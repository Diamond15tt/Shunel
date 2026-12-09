/* =========================================================
   SHUNEL — Lyrics API v5.0
   Vercel Node.js Function: /api/lyrics
   Runtime: Node.js 20+

   Mejoras clave:
   - inFlightRequests desacoplado del AbortSignal del primer cliente
   - Alineación de intro YouTube bidireccional (+ / -) por mediana multi-ancla
   - Índice de confianza de sincronización (syncConfidence)
   - Detección mejorada de escala ms/s en detectTimeScale
   - Circuit Breaker inteligente (sin falsos positivos por cancelación)
   - ETag / 304 Not Modified, Rate Limiter por IP y telemetría en ?health=1
   ========================================================= */

import crypto from "node:crypto";

const PROVIDERS = Object.freeze({
  lrclib: "https://lrclib.net/api",
  liriqo: "https://api.liriqo-alfarrizi.my.id/v1",
  lrcmux: "https://api.lrcmux.dev",
  better: "https://api.betterlyrics.org",
  lyricsOvh: "https://api.lyrics.ovh/v1",
  youtube: "https://www.youtube.com"
});

const ALLOWED_ORIGINS = new Set([
  "https://shunel.vercel.app",
  "http://localhost:3000",
  "http://localhost:5173",
  "http://127.0.0.1:3000",
  "http://127.0.0.1:5173"
]);

const CONFIG = Object.freeze({
  userAgent: "Shunel/5.0 (+https://shunel.vercel.app)",
  maxTitleLength: 250,
  maxArtistLength: 180,
  maxAlbumLength: 180,
  maxVideoIdLength: 30,
  maxLyricsLength: 250_000,
  maxLines: 12_000,
  maxResponseBytes: 1_500_000,
  youtubeMaxBytes: 3_500_000,
  requestTimeoutMs: 5_500,
  liriqoTimeoutMs: 6_000,
  youtubeTimeoutMs: 5_500,
  totalTimeoutMs: 9_000,
  maxRetries: 1,
  cacheTtlMs: 60 * 60 * 1000,
  staleTtlMs: 4 * 60 * 60 * 1000,
  negativeCacheTtlMs: 3 * 60 * 1000,
  cacheMaxEntries: 160,
  breakerThreshold: 4,
  breakerCooldownMs: 60 * 1000,
  rateLimitWindowMs: 60 * 1000,
  rateLimitMax: 60,
  minMatchScore: 62,
  earlySyncedScore: 86,
  earlySyncedQuality: 74,
  trustedProviderScore: 70,
  minTimedLines: 2,
  minTimingRatio: 0.5,
  minIntroDiffSec: 2.0,
  maxIntroDiffSec: 45
});

const PROVIDER_NAMES = [
  "LRCLIB",
  "LiriQo",
  "LRCMux",
  "Better Lyrics",
  "Lyrics.ovh",
  "YouTube"
];

const ARTIST_STOPWORDS = new Set([
  "el",
  "la",
  "los",
  "las",
  "the",
  "dj",
  "mc",
  "y",
  "e"
]);
const WORD_LEVELS = new Set(["syllable", "word", "character"]);
const KNOWN_LEVELS = new Set(["syllable", "word", "character", "line", "plain"]);

const memoryCache = new Map();
const inFlightRequests = new Map();
const providerBreakers = new Map();
const ipRateLimits = new Map();
const providerStats = new Map();

class LyricsHttpError extends Error {
  constructor(message, status = 502, retryable = false) {
    super(message);
    this.name = "LyricsHttpError";
    this.status = status;
    this.retryable = retryable;
  }
}

/* ---------- Texto y utilidades ---------- */

function clean(value, maxLength = 500) {
  return String(value ?? "")
    .replace(/[\u0000-\u001F\u007F\u200B\uFEFF]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLength);
}

function normalizeText(value) {
  const base = clean(value, 500)
    .replace(/[‘’`´]/g, "'")
    .replace(/[“”]/g, '"')
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase();

  const result = base
    .replace(/\([^)]*\)|\[[^\]]*\]|\{[^}]*\}/g, " ")
    .replace(
      /\s[-–—|]\s*(?:\d{4}\s+)?(?:remaster(?:ed)?|live|en\s+vivo|version|edit|mix|acoustic|acustico|mono|stereo|deluxe|radio|single|bonus|explicit|clean)\b.*$/i,
      " "
    )
    .replace(/\b(feat|ft|featuring)\b.*$/i, " ")
    .replace(
      /\b(official\s+(?:music\s+)?(?:video|audio|lyric\s+video)|lyrics?\s+video|lyric\s+video|video\s+oficial|audio\s+oficial|letra|lyrics|visuali[sz]er|4k|hd)\b/gi,
      " "
    )
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();

  return (
    result ||
    base
      .replace(/[^\p{L}\p{N}]+/gu, " ")
      .replace(/\s+/g, " ")
      .trim()
  );
}

function cleanArtistQuery(value) {
  return clean(value, CONFIG.maxArtistLength)
    .replace(/\s*[-–—]\s*topic$/i, "")
    .replace(/\b(vevo|official|oficial)\b/gi, "")
    .replace(/\s+/g, " ")
    .trim();
}

function primaryArtistOf(value) {
  const cleaned = cleanArtistQuery(value);
  const split = cleaned.split(
    /\s*(?:,|&|\bx\b|\bcon\b|\by\b|\bfeat\.?\b|\bft\.?\b|\/)\s*/i
  );
  return (split[0] || cleaned).trim();
}

function normalizeArtist(value, stripStopwords = false) {
  const norm = normalizeText(value)
    .replace(/\b(topic|vevo|official|oficial)\b/g, " ")
    .replace(/\s+/g, " ")
    .trim();

  if (!stripStopwords) return norm;
  const filtered = norm
    .split(" ")
    .filter(w => w && !ARTIST_STOPWORDS.has(w))
    .join(" ");
  return filtered || norm;
}

function decodeEntities(value) {
  return String(value ?? "")
    .replace(/&#(\d+);/g, (_, raw) => {
      try {
        return String.fromCodePoint(Number(raw));
      } catch {
        return "";
      }
    })
    .replace(/&#x([a-f\d]+);/gi, (_, raw) => {
      try {
        return String.fromCodePoint(Number.parseInt(raw, 16));
      } catch {
        return "";
      }
    })
    .replace(/&quot;/gi, '"')
    .replace(/&apos;|&#39;/gi, "'")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&amp;/gi, "&");
}

function isSpamOrCreditLine(line) {
  const t = String(line || "").trim();
  if (!t) return false;
  if (/^\s*\[(ar|ti|al|by|re|ve|offset|length|kana|la|tool):/i.test(t)) return true;
  if (/^(?:composer|lyricist|writer|producer|arreglos|letra\s+por|lyrics\s+by)\s*:/i.test(t)) {
    return true;
  }
  if (/https?:\/\/|www\.|subscribe|s[ií]gueme\s+en|tracklist\s*:/i.test(t)) return true;
  return false;
}

function stripLrcTags(text) {
  return String(text ?? "")
    .replace(/[\u200B\uFEFF]/g, "")
    .split(/\r?\n/)
    .map(line =>
      line
        .replace(/^\s*(?:\[\d{1,3}:\d{2}(?:[.:]\d{1,3})?\]\s*)+/, "")
        .replace(/<\d{1,3}:\d{2}(?:[.:]\d{1,3})?>/g, "")
        .replace(/\s+$/, "")
    )
    .filter(line => !isSpamOrCreditLine(line))
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function detectLyricsLanguage(text) {
  const sample = String(text || "").slice(0, 800);
  if (/[\u3040-\u30ff]/.test(sample)) return "ja";
  if (/[\uac00-\ud7af]/.test(sample)) return "ko";
  if (/[áéíóúñü¿¡]|\b(?:que|para|con|por|una|como|cuando|amor|noche|vida)\b/i.test(sample)) {
    return "es";
  }
  if (/[ãõç]|\b(?:não|você|para|com|meu|sua)\b/i.test(sample)) return "pt";
  if (/\b(?:the|and|you|that|with|for|love|know|never)\b/i.test(sample)) return "en";
  return null;
}

/* ---------- Validación ---------- */

function validVideoId(value) {
  return /^[A-Za-z0-9_-]{11}$/.test(value);
}

function validDuration(value) {
  return Number.isFinite(value) && value > 0 && value < 86_400;
}

function validLyrics(value) {
  if (typeof value !== "string") return false;
  const text = value.replace(/[\u200B\uFEFF]/g, "").trim();

  if (text.length < 20 || text.length > CONFIG.maxLyricsLength) return false;
  if (/^(lyrics not found|not found|no lyrics|error|undefined|null)$/i.test(text)) {
    return false;
  }

  const visible = text
    .replace(/\[[^\]]+\]/g, "")
    .replace(/<[^>]+>/g, "")
    .trim();

  return visible.length >= 15;
}

function isInstrumentalText(value) {
  const t = String(value ?? "").replace(/\[[^\]]+\]/g, "").trim();
  return /^(\[?\s*instrumental\s*\]?|solo\s+instrumental)$/i.test(t);
}

/* ---------- Rate Limiter por IP ---------- */

function checkRateLimit(req) {
  const forwarded = req.headers?.["x-forwarded-for"];
  const ip =
    (Array.isArray(forwarded) ? forwarded[0] : String(forwarded || ""))
      .split(",")[0]
      .trim() ||
    req.socket?.remoteAddress ||
    "unknown";

  const current = Date.now();
  const entry = ipRateLimits.get(ip);

  if (!entry || entry.resetAt <= current) {
    if (ipRateLimits.size > 500) {
      for (const [k, v] of ipRateLimits.entries()) {
        if (v.resetAt <= current) ipRateLimits.delete(k);
      }
    }
    ipRateLimits.set(ip, { count: 1, resetAt: current + CONFIG.rateLimitWindowMs });
    return true;
  }

  entry.count += 1;
  return entry.count <= CONFIG.rateLimitMax;
}

/* ---------- Circuit Breaker y Telemetría ---------- */

function isBreakerOpen(name) {
  const state = providerBreakers.get(name);
  if (!state) return false;
  if (state.openUntil > Date.now()) return true;
  if (state.openUntil > 0) providerBreakers.delete(name);
  return false;
}

function recordBreakerSuccess(name) {
  providerBreakers.delete(name);
}

function recordBreakerFailure(name, isTransient) {
  if (!isTransient) return;
  const prev = providerBreakers.get(name) || { failures: 0, openUntil: 0 };
  const failures = prev.failures + 1;
  const openUntil =
    failures >= CONFIG.breakerThreshold
      ? Date.now() + CONFIG.breakerCooldownMs
      : 0;
  providerBreakers.set(name, { failures, openUntil });
}

function recordProviderStat(name, status, durationMs) {
  const prev = providerStats.get(name) || {
    calls: 0,
    hits: 0,
    errors: 0,
    totalMs: 0
  };
  prev.calls += 1;
  if (status === "found") prev.hits += 1;
  if (status === "error" || status === "timeout") prev.errors += 1;
  prev.totalMs += durationMs;
  providerStats.set(name, prev);
}

/* ---------- Señales, tiempos y red ---------- */

function parseRetryAfter(response) {
  const raw = response.headers.get("retry-after");
  if (!raw) return 400;

  const seconds = Number(raw);
  if (Number.isFinite(seconds)) {
    return Math.min(2_500, Math.max(200, seconds * 1_000));
  }

  const date = Date.parse(raw);
  if (Number.isFinite(date)) {
    return Math.min(2_500, Math.max(200, date - Date.now()));
  }

  return 400;
}

function abortError() {
  const error = new Error("La solicitud fue cancelada.");
  error.name = "AbortError";
  return error;
}

function throwIfAborted(signal) {
  if (signal?.aborted) throw abortError();
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    throwIfAborted(signal);
    const timer = setTimeout(done, ms);

    function done() {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }

    function onAbort() {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      reject(abortError());
    }

    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function combineSignals(signals) {
  const valid = signals.filter(Boolean);
  const controller = new AbortController();
  const cleanups = [];

  for (const signal of valid) {
    if (signal.aborted) {
      controller.abort(signal.reason);
      break;
    }

    const handler = () => controller.abort(signal.reason);
    signal.addEventListener("abort", handler, { once: true });
    cleanups.push(() => signal.removeEventListener("abort", handler));
  }

  return {
    signal: controller.signal,
    cleanup() {
      for (const cleanup of cleanups) cleanup();
    }
  };
}

async function readBodyLimited(
  response,
  maxBytes = CONFIG.maxResponseBytes,
  stopMarker = ""
) {
  const declaredLength = Number(response.headers.get("content-length") || 0);

  if (declaredLength > maxBytes) {
    await response.body?.cancel().catch(() => {});
    throw new LyricsHttpError("Respuesta del proveedor demasiado grande.", 502);
  }

  if (!response.body) return "";

  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: false });
  const chunks = [];
  let total = 0;
  let accumulated = "";

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;

      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new LyricsHttpError(
          "Respuesta del proveedor supera el límite permitido.",
          502
        );
      }

      if (stopMarker) {
        accumulated += decoder.decode(value, { stream: true });
        if (accumulated.includes(stopMarker)) {
          const endIdx = extractArrayEndAfter(accumulated, stopMarker);
          if (endIdx > 0) {
            await reader.cancel().catch(() => {});
            return accumulated.slice(0, endIdx + 1);
          }
        }
      } else {
        chunks.push(value);
      }
    }
  } finally {
    reader.releaseLock();
  }

  if (stopMarker) {
    accumulated += decoder.decode();
    return accumulated;
  }

  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }

  return decoder.decode(merged);
}

async function fetchText(url, options = {}) {
  const {
    signal,
    timeoutMs = CONFIG.requestTimeoutMs,
    headers = {},
    retries = CONFIG.maxRetries,
    maxBytes = CONFIG.maxResponseBytes,
    stopMarker = ""
  } = options;

  const parsedUrl = new URL(url);
  if (parsedUrl.protocol !== "https:") {
    throw new LyricsHttpError("Solo se permiten conexiones HTTPS.", 400);
  }

  let lastError;

  for (let attempt = 0; attempt <= retries; attempt++) {
    throwIfAborted(signal);

    const timeoutController = new AbortController();
    const timeout = setTimeout(() => timeoutController.abort(), timeoutMs);
    const combined = combineSignals([signal, timeoutController.signal]);

    try {
      const response = await fetch(parsedUrl, {
        method: "GET",
        redirect: "follow",
        signal: combined.signal,
        headers: {
          "User-Agent": CONFIG.userAgent,
          Accept: "application/json, text/plain, application/xml, text/xml, */*",
          ...headers
        }
      });

      if (response.url && new URL(response.url).protocol !== "https:") {
        await response.body?.cancel().catch(() => {});
        throw new LyricsHttpError("Redirección no segura rechazada.", 502);
      }

      if (!response.ok) {
        const retryable = response.status === 429 || response.status >= 500;
        const retryDelay =
          response.status === 429
            ? parseRetryAfter(response)
            : 300 * (attempt + 1);

        await response.body?.cancel().catch(() => {});

        if (retryable && attempt < retries) {
          await sleep(retryDelay + Math.floor(Math.random() * 150), signal);
          continue;
        }

        throw new LyricsHttpError(
          `Proveedor respondió HTTP ${response.status}.`,
          response.status,
          retryable
        );
      }

      return await readBodyLimited(response, maxBytes, stopMarker);
    } catch (error) {
      if (signal?.aborted) throw abortError();

      let failure = error;
      if (timeoutController.signal.aborted) {
        failure = new LyricsHttpError("Tiempo de espera agotado.", 504, true);
      }

      lastError = failure;

      const code = failure?.cause?.code || failure?.code;
      const netTransient =
        code === "ETIMEDOUT" || code === "ECONNRESET" || code === "EAI_AGAIN";
      const retryable =
        failure?.retryable ||
        failure?.status === 429 ||
        failure?.status >= 500 ||
        failure?.name === "TypeError" ||
        netTransient;

      if (!retryable || attempt >= retries) throw failure;

      await sleep(300 * (attempt + 1) + Math.floor(Math.random() * 150), signal);
    } finally {
      clearTimeout(timeout);
      combined.cleanup();
    }
  }

  throw lastError || new LyricsHttpError("No se pudo contactar al proveedor.", 502);
}

async function fetchJson(url, options = {}) {
  const text = await fetchText(url, options);
  try {
    return JSON.parse(text);
  } catch {
    throw new LyricsHttpError("El proveedor devolvió JSON inválido.", 502);
  }
}

function makeUrl(base, path, params = {}) {
  const joined = `${String(base).replace(/\/+$/, "")}/${String(path).replace(/^\/+/, "")}`;
  const url = new URL(joined);

  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== null && value !== "") {
      url.searchParams.set(key, String(value));
    }
  }

  return url.toString();
}

/* ---------- Tiempos, Offset y LRC ---------- */

function startOf(item) {
  return (
    item.start ??
    item.time ??
    item.timestamp ??
    item.offset ??
    item.startTime ??
    item.start_time
  );
}

function endOf(item) {
  return item.end ?? item.endTime ?? item.end_time;
}

function detectTimeScale(values, duration = 0) {
  let max = -Infinity;
  for (const value of values) {
    const number = Number(value);
    if (Number.isFinite(number) && number >= 0 && number > max) max = number;
  }
  if (max === -Infinity) return 1;
  if (duration > 0 && max > duration * 2 && max > 1_000) return 0.001;
  return max > 7_200 ? 0.001 : 1;
}

function toSeconds(value, scale) {
  const raw = Number(value);
  if (!Number.isFinite(raw) || raw < 0) return null;
  return raw * scale;
}

function formatLrcTime(seconds) {
  const centiseconds = Math.round(Math.max(0, seconds) * 100);
  const minutes = Math.floor(centiseconds / 6_000);
  const remainder = centiseconds % 6_000;
  const wholeSeconds = Math.floor(remainder / 100);
  const fraction = remainder % 100;

  return `[${String(minutes).padStart(2, "0")}:${String(wholeSeconds).padStart(2, "0")}.${String(fraction).padStart(2, "0")}]`;
}

function parseTimestampTag(minStr, secStr, fracStr = "0") {
  const minutes = Number(minStr);
  const seconds = Number(secStr);
  const paddedFrac =
    fracStr.length === 1
      ? Number(fracStr) * 100
      : fracStr.length === 2
        ? Number(fracStr) * 10
        : Number(fracStr.slice(0, 3));
  if (
    !Number.isFinite(minutes) ||
    !Number.isFinite(seconds) ||
    !Number.isFinite(paddedFrac)
  ) {
    return null;
  }
  return minutes * 60 + seconds + paddedFrac / 1000;
}

function extractLrcOffsetSeconds(text) {
  const match = String(text ?? "").match(/^\s*\[offset:\s*([+-]?\d+)\s*\]/im);
  if (!match) return 0;
  const ms = Number(match[1]);
  if (!Number.isFinite(ms) || Math.abs(ms) > 120_000) return 0;
  return ms / 1000;
}

function shiftAndCleanLrc(text, offsetSeconds = 0, maxDuration = 0) {
  const lines = String(text ?? "")
    .replace(/[\u200B\uFEFF]/g, "")
    .split(/\r?\n/);
  const parsed = [];
  const plainFallback = [];
  const lineRe = /^\s*((?:\[\d{1,3}:[0-5]\d(?:[.:]\d{1,3})?\]\s*)+)(.*)$/;
  const tagRe = /\[(\d{1,3}):([0-5]\d)(?:[.:](\d{1,3}))?\]/g;

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed || /^\s*\[offset:/i.test(trimmed)) continue;
    if (/^\s*\[(ar|ti|al|by|re|ve|length|kana|la|tool):/i.test(trimmed)) continue;

    const match = trimmed.match(lineRe);
    if (!match) {
      if (!isSpamOrCreditLine(trimmed)) plainFallback.push(trimmed);
      continue;
    }

    const body = match[2].trim();
    if (isSpamOrCreditLine(body)) continue;

    let tag;
    tagRe.lastIndex = 0;
    while ((tag = tagRe.exec(match[1])) !== null) {
      const t = parseTimestampTag(tag[1], tag[2], tag[3] || "0");
      if (t === null) continue;
      const shifted = Math.max(0, t + offsetSeconds);
      if (maxDuration > 0 && shifted > maxDuration + 15) continue;
      parsed.push({ time: shifted, body });
    }
  }

  if (!parsed.length) return plainFallback.join("\n");

  parsed.sort((a, b) => a.time - b.time);

  const cleaned = [];
  for (let i = 0; i < parsed.length; i++) {
    const cur = parsed[i];
    if (!cur.body) {
      const next = parsed[i + 1];
      if (next && next.time - cur.time >= 8) {
        cleaned.push({ time: cur.time, body: "♪" });
      }
      continue;
    }
    const prev = cleaned[cleaned.length - 1];
    if (prev && Math.abs(prev.time - cur.time) < 0.01 && prev.body === cur.body) {
      continue;
    }
    cleaned.push(cur);
  }

  return cleaned.map(item => `${formatLrcTime(item.time)}${item.body}`).join("\n");
}

function parseLrcLines(text) {
  const lines = String(text ?? "").split(/\r?\n/);
  const result = [];
  const re = /^\s*\[(\d{1,3}):([0-5]\d)(?:[.:](\d{1,3}))?\](.*)$/;

  for (const line of lines) {
    const m = line.match(re);
    if (!m) continue;
    const t = parseTimestampTag(m[1], m[2], m[3] || "0");
    const body = m[4].replace(/<[^>]+>/g, "").trim();
    if (t !== null && body && body !== "♪") {
      result.push({ time: t, text: body });
    }
  }

  return result;
}

function extractInlineWordTimings(lrcText, offsetSeconds = 0) {
  const inlineRe = /<(\d{1,3}):([0-5]\d)(?:[.:](\d{1,3}))?>([^<\r\n]+)/g;
  const words = [];
  let match;
  while (
    (match = inlineRe.exec(String(lrcText ?? ""))) !== null &&
    words.length < CONFIG.maxLines * 4
  ) {
    const start = parseTimestampTag(match[1], match[2], match[3] || "0");
    const text = decodeEntities(match[4]).trim();
    if (start === null || !text || text.length > 200) continue;
    words.push({ text, start: Math.max(0, start + offsetSeconds), end: null });
  }
  return validateWordTimings(words);
}

function validateWordTimings(words) {
  if (!Array.isArray(words) || !words.length) return [];
  const sorted = [...words].sort((a, b) => a.start - b.start);
  const valid = [];
  for (const w of sorted) {
    if (!w?.text || !Number.isFinite(w.start) || w.start < 0) continue;
    let end = Number.isFinite(w.end) && w.end >= w.start ? w.end : null;
    if (end !== null && end - w.start > 15) end = w.start + 15;
    const prev = valid[valid.length - 1];
    if (prev && w.start < prev.start) continue;
    valid.push({ text: w.text, start: w.start, end });
  }
  return valid;
}

function inspectLrc(text) {
  if (!validLyrics(text)) {
    return {
      valid: false,
      lineCount: 0,
      timedLineCount: 0,
      ratio: 0,
      firstTime: null,
      lastTime: null,
      firstLinesText: ""
    };
  }

  const lines = text.split(/\r?\n/);
  let lineCount = 0;
  let timedLineCount = 0;
  let firstTime = null;
  let lastTime = null;
  const sampleTexts = [];
  const timestamp = /^\s*\[(\d{1,3}):([0-5]\d)(?:[.:](\d{1,3}))?\](.*)$/;

  for (const line of lines) {
    const value = line.trim();
    if (!value || /^\[(ar|ti|al|by|re|ve|offset|length|kana|la|tool):/i.test(value)) {
      continue;
    }

    lineCount++;
    const m = value.match(timestamp);
    if (m) {
      timedLineCount++;
      const t = parseTimestampTag(m[1], m[2], m[3] || "0");
      if (t !== null) {
        if (firstTime === null && m[4].trim() && m[4].trim() !== "♪") {
          firstTime = t;
        }
        lastTime = t;
      }
      if (sampleTexts.length < 3 && m[4].trim() && m[4].trim() !== "♪") {
        sampleTexts.push(m[4].replace(/<[^>]+>/g, "").trim());
      }
    }
  }

  return {
    valid: lineCount > 0,
    lineCount,
    timedLineCount,
    ratio: lineCount ? timedLineCount / lineCount : 0,
    firstTime,
    lastTime,
    firstLinesText: sampleTexts.join(" ")
  };
}

function normalizeTimedEntries(entries, duration = 0) {
  if (!Array.isArray(entries)) return [];

  const list = entries
    .slice(0, CONFIG.maxLines)
    .filter(item => item && typeof item === "object");

  const scale = detectTimeScale(list.map(startOf), duration);
  const output = [];

  for (const item of list) {
    const start = toSeconds(startOf(item), scale);
    const text = decodeEntities(item.text ?? item.word ?? "").trim();

    if (start === null || !text || text.length > 1_000 || isSpamOrCreditLine(text)) {
      continue;
    }
    if (duration > 0 && start > duration * 1.25 + 30) continue;

    output.push({ time: start, text });
  }

  output.sort((a, b) => a.time - b.time);

  return output.filter(
    (line, index) =>
      index === 0 ||
      line.time !== output[index - 1].time ||
      line.text !== output[index - 1].text
  );
}

function entriesToLrc(entries, duration = 0) {
  return normalizeTimedEntries(entries, duration)
    .map(line => `${formatLrcTime(line.time)}${line.text}`)
    .join("\n");
}

function normalizeWordTimings(
  entries,
  duration = 0,
  nestedOnly = false,
  offsetSeconds = 0
) {
  if (!Array.isArray(entries)) return [];

  const flat = [];
  for (const item of entries.slice(0, CONFIG.maxLines)) {
    if (!item || typeof item !== "object") continue;

    const nested = item.words ?? item.syllables;
    if (Array.isArray(nested)) {
      for (const word of nested.slice(0, 500)) {
        if (word && typeof word === "object") flat.push(word);
      }
    } else if (!nestedOnly) {
      flat.push(item);
    }

    if (flat.length >= CONFIG.maxLines * 4) break;
  }

  const scale = detectTimeScale(flat.map(startOf), duration);

  const mapped = flat.flatMap(item => {
    const start = toSeconds(startOf(item), scale);
    const end = toSeconds(endOf(item), scale);
    const text = decodeEntities(item.text ?? item.word ?? "").trim();

    if (start === null || !text || text.length > 200) return [];
    if (duration > 0 && start > duration * 1.25 + 30) return [];

    return [
      {
        text,
        start: Math.max(0, start + offsetSeconds),
        end: end !== null && end >= start ? Math.max(0, end + offsetSeconds) : null
      }
    ];
  });

  return validateWordTimings(mapped);
}

function computeSyncConfidence(item, targetDuration = 0) {
  if (!item?.synced) return "none";

  const score = item.metadata?.matchScore ?? 0;
  const itemDur = Number(item.duration);

  if (targetDuration > 0 && validDuration(itemDur)) {
    const diffRatio = Math.abs(targetDuration - itemDur) / targetDuration;
    if (diffRatio <= 0.04 && score >= 75) return "high";
    if (diffRatio <= 0.1 && score >= 65) return "medium";
    return "low";
  }

  return score >= 80 ? "high" : "medium";
}

function createResult(lyrics, source, synced = false, metadata = {}) {
  if (!validLyrics(lyrics)) return null;

  const raw = lyrics.replace(/[\u200B\uFEFF]/g, "").trim();
  if (isInstrumentalText(raw)) {
    return {
      text: "Instrumental",
      source,
      synced: false,
      syncedLyrics: "",
      plainLyrics: "Instrumental",
      instrumental: true,
      syncLevel: "plain",
      syncConfidence: "none",
      hasWordSync: false,
      wordTimings: [],
      language: metadata.language || null,
      duration: Number.isFinite(metadata.duration) ? metadata.duration : null,
      metadata: {
        lineCount: 1,
        timedLineCount: 0,
        timingRatio: 0,
        provider: source,
        matchScore: Number.isFinite(metadata.matchScore)
          ? metadata.matchScore
          : CONFIG.trustedProviderScore,
        qualityScore: 0,
        introOffsetSeconds: 0
      }
    };
  }

  const lrcOffset = extractLrcOffsetSeconds(raw);
  const preInspect = inspectLrc(raw);

  const hasTimestamps = Boolean(
    synced &&
      preInspect.valid &&
      preInspect.timedLineCount >= CONFIG.minTimedLines &&
      preInspect.ratio >= CONFIG.minTimingRatio
  );

  let inlineWords = [];
  if (
    hasTimestamps &&
    (!Array.isArray(metadata.wordTimings) || !metadata.wordTimings.length)
  ) {
    inlineWords = extractInlineWordTimings(raw, lrcOffset);
  }

  const text = hasTimestamps
    ? shiftAndCleanLrc(
        raw.replace(/<\d{1,3}:\d{2}(?:[.:]\d{1,3})?>/g, ""),
        lrcOffset
      )
    : stripLrcTags(raw);

  if (!validLyrics(text)) return null;

  const info = inspectLrc(text);
  let words = hasTimestamps
    ? Array.isArray(metadata.wordTimings) && metadata.wordTimings.length
      ? validateWordTimings(
          lrcOffset
            ? metadata.wordTimings.map(w => ({
                ...w,
                start: Math.max(0, w.start + lrcOffset),
                end: w.end !== null ? Math.max(0, w.end + lrcOffset) : null
              }))
            : metadata.wordTimings
        )
      : inlineWords
    : [];

  // Validar que wordTimings no exceda el rango real del LRC
  if (words.length > 0 && info.lastTime !== null) {
    const lastWord = words[words.length - 1];
    if (lastWord.start > info.lastTime + 30) {
      words = [];
    }
  }

  const syncLevel = hasTimestamps
    ? words.length && metadata.syncLevel === "plain"
      ? "word"
      : metadata.syncLevel || (words.length ? "word" : "line")
    : "plain";

  const calculatedDuration = Number.isFinite(metadata.duration)
    ? metadata.duration
    : info.lastTime
      ? Math.round(info.lastTime + 5)
      : null;

  const item = {
    text,
    source,
    synced: hasTimestamps,
    syncedLyrics: hasTimestamps ? text : "",
    plainLyrics: hasTimestamps ? "" : text,
    instrumental: false,
    syncLevel,
    syncConfidence: "none",
    hasWordSync: words.length > 0,
    wordTimings: words,
    language: metadata.language || detectLyricsLanguage(text),
    duration: calculatedDuration,
    metadata: {
      lineCount: info.lineCount,
      timedLineCount: info.timedLineCount,
      timingRatio: info.ratio,
      provider: source,
      matchScore: Number.isFinite(metadata.matchScore)
        ? metadata.matchScore
        : CONFIG.trustedProviderScore,
      qualityScore: 0,
      introOffsetSeconds: 0
    }
  };

  item.syncConfidence = computeSyncConfidence(item, metadata.targetDuration || 0);
  item.metadata.qualityScore = resultQuality(item);
  return item;
}

function applyIntroShiftToResult(result, offsetSeconds, targetDuration = 0) {
  if (!result?.synced || !Number.isFinite(offsetSeconds) || Math.abs(offsetSeconds) < 1) {
    return result;
  }

  const shiftedText = shiftAndCleanLrc(
    result.syncedLyrics || result.text,
    offsetSeconds,
    targetDuration
  );
  if (!validLyrics(shiftedText)) return result;

  const shiftedWords = Array.isArray(result.wordTimings)
    ? validateWordTimings(
        result.wordTimings.map(w => ({
          ...w,
          start: Math.max(0, w.start + offsetSeconds),
          end: w.end !== null ? Math.max(0, w.end + offsetSeconds) : null
        }))
      )
    : [];

  const updated = {
    ...result,
    text: shiftedText,
    syncedLyrics: shiftedText,
    wordTimings: shiftedWords,
    metadata: {
      ...result.metadata,
      introOffsetSeconds: Number(offsetSeconds.toFixed(2))
    }
  };

  updated.syncConfidence = "high";
  return updated;
}

/* ---------- Coincidencia y ranking ---------- */

function similarityScore(target, candidate, lenient = false) {
  if (!target || !candidate) return 0;
  if (target === candidate) return 1;

  const a = new Set(target.split(" ").filter(Boolean));
  const b = new Set(candidate.split(" ").filter(Boolean));
  const intersection = [...a].filter(word => b.has(word)).length;
  const union = new Set([...a, ...b]).size;
  let score = union ? intersection / union : 0;

  if (lenient) {
    score = Math.max(
      score,
      (0.9 * intersection) / Math.max(1, Math.min(a.size, b.size))
    );
  }

  if (candidate.includes(target) || target.includes(candidate)) {
    const ratio =
      Math.min(target.length, candidate.length) /
      Math.max(target.length, candidate.length);
    score = Math.max(score, 0.6 + 0.35 * ratio);
  }

  return Math.min(1, score);
}

function matchScore(target, candidate) {
  const titleScore = similarityScore(
    normalizeText(target.title),
    normalizeText(candidate.title)
  );

  if (titleScore < 0.5) return Math.round(titleScore * 40);

  const hasArtist = Boolean(target.artist && candidate.artist);
  const artistScore = hasArtist
    ? similarityScore(
        normalizeArtist(target.artist, true),
        normalizeArtist(candidate.artist, true),
        true
      )
    : 0.45;

  let score = titleScore * 68 + artistScore * 27;

  const candidateDuration = Number(candidate.duration);
  let difference = null;

  if (target.duration > 0 && validDuration(candidateDuration)) {
    difference = Math.abs(target.duration - candidateDuration) / target.duration;

    if (difference <= 0.015) score += 8;
    else if (difference <= 0.035) score += 5;
    else if (difference <= 0.06) score += 2;
    else if (difference > 0.18) score -= 24;
    else if (difference > 0.09) score -= 12;
  }

  const versionTag = /\b(live|en\s+vivo|remix|acoustic|acustico|slowed|sped\s*up)\b/i;
  const targetVer = String(target.title || "").match(versionTag)?.[1]?.toLowerCase();
  const candVer = String(candidate.title || "").match(versionTag)?.[1]?.toLowerCase();
  if (targetVer && candVer && targetVer === candVer) score += 5;
  else if (!targetVer && candVer) score -= 12;

  if (hasArtist && artistScore < 0.25) {
    const rescued =
      titleScore >= 0.96 && difference !== null && difference <= 0.02;
    if (!rescued) score = Math.min(score, 52);
  }

  return Math.max(0, Math.min(100, Math.round(score)));
}

function resultQuality(item) {
  if (!item) return 0;

  let score = item.synced ? 48 : 0;
  const levels = { syllable: 28, word: 24, character: 22, line: 10, plain: 0 };
  score += levels[String(item.syncLevel || "plain").toLowerCase()] || 0;

  if (item.wordTimings?.length) score += 14;
  if ((item.metadata?.timingRatio || 0) >= 0.8) score += 7;
  else if ((item.metadata?.timingRatio || 0) >= 0.5) score += 3;
  if ((item.metadata?.lineCount || 0) >= 5) score += 3;
  if (item.syncConfidence === "low") score -= 14;

  return score;
}

function selectBestResult(results) {
  return (
    results
      .filter(Boolean)
      .filter(item => item.instrumental || validLyrics(item.text))
      .sort((a, b) => {
        if (Boolean(a.instrumental) !== Boolean(b.instrumental)) {
          return a.instrumental ? 1 : -1;
        }
        const matchDiff =
          (b.metadata?.matchScore || 0) - (a.metadata?.matchScore || 0);
        if (Math.abs(matchDiff) >= 12) return matchDiff;

        const qualityDifference = resultQuality(b) - resultQuality(a);
        if (qualityDifference) return qualityDifference;
        return matchDiff;
      })[0] || null
  );
}

function isGoodEnough(item) {
  return Boolean(
    item?.synced &&
      item.syncConfidence !== "low" &&
      resultQuality(item) >= CONFIG.earlySyncedQuality &&
      (item.metadata?.matchScore ?? 0) >= CONFIG.earlySyncedScore
  );
}

/* ---------- Proveedores ---------- */

function pickLrclib(target, data) {
  if (!Array.isArray(data)) return null;

  const validItems = data.filter(item => item && typeof item === "object");
  const candidates = validItems
    .filter(item => !item.instrumental)
    .map(item => ({
      item,
      score: matchScore(target, {
        title: item.trackName,
        artist: item.artistName,
        duration: item.duration
      })
    }))
    .filter(
      candidate =>
        candidate.score >= CONFIG.minMatchScore &&
        (validLyrics(candidate.item.syncedLyrics) ||
          validLyrics(candidate.item.plainLyrics))
    )
    .map(candidate => ({
      ...candidate,
      rank: candidate.score + (validLyrics(candidate.item.syncedLyrics) ? 6 : 0)
    }))
    .sort((a, b) => b.rank - a.rank);

  const best = candidates[0];
  if (!best) {
    const inst = validItems.find(
      item =>
        item.instrumental &&
        matchScore(target, {
          title: item.trackName,
          artist: item.artistName,
          duration: item.duration
        }) >= CONFIG.minMatchScore
    );
    if (inst) {
      return createResult("Instrumental", "LRCLIB", false, {
        duration: Number(inst.duration) || null,
        matchScore: 90
      });
    }
    return null;
  }

  const synced = validLyrics(best.item.syncedLyrics);
  return createResult(
    synced ? best.item.syncedLyrics : best.item.plainLyrics,
    "LRCLIB",
    synced,
    {
      syncLevel: synced ? "line" : "plain",
      duration: Number(best.item.duration) || null,
      targetDuration: target.duration,
      matchScore: best.score
    }
  );
}

async function searchLrclib(target, signal) {
  if (target.title && target.artist && validDuration(target.duration)) {
    try {
      const exact = await fetchJson(
        makeUrl(PROVIDERS.lrclib, "/get", {
          track_name: target.title,
          artist_name: target.artist,
          album_name: target.album || undefined,
          duration: Math.round(target.duration)
        }),
        { signal, timeoutMs: CONFIG.requestTimeoutMs, retries: 0 }
      );
      if (exact && !exact.statusCode) {
        const picked = pickLrclib(target, [exact]);
        if (picked) return picked;
      }
    } catch (error) {
      if (signal?.aborted || error?.name === "AbortError") throw error;
    }
  }

  const cleanTitle = normalizeText(target.title);
  const queries = [{ track_name: target.title, artist_name: target.artist }];
  const mainArtist = primaryArtistOf(target.artist);

  if (mainArtist && mainArtist !== target.artist) {
    queries.push({ track_name: target.title, artist_name: mainArtist });
  }
  if (cleanTitle && cleanTitle !== target.title.toLowerCase()) {
    queries.push({ track_name: cleanTitle, artist_name: mainArtist || target.artist });
  }
  if (target.artist) {
    queries.push({ q: `${mainArtist || target.artist} ${cleanTitle || target.title}` });
  }

  for (const params of queries) {
    throwIfAborted(signal);

    const data = await fetchJson(makeUrl(PROVIDERS.lrclib, "/search", params), {
      signal,
      timeoutMs: CONFIG.requestTimeoutMs
    });

    const result = pickLrclib(target, data);
    if (result) return result;
  }

  return null;
}

function normalizeLevel(value) {
  const level = String(value || "").toLowerCase();
  return KNOWN_LEVELS.has(level) ? level : "line";
}

function verifyProviderMetadata(target, candidateMeta) {
  const title = candidateMeta?.title || candidateMeta?.trackName || candidateMeta?.name;
  const artist = candidateMeta?.artist || candidateMeta?.artistName;
  const duration = Number(candidateMeta?.duration);
  if (!title && !artist) return CONFIG.trustedProviderScore;

  return matchScore(target, {
    title: title || target.title,
    artist: artist || target.artist,
    duration: validDuration(duration) ? duration : undefined
  });
}

async function searchLiriqo(target, videoId, signal) {
  const url = makeUrl(PROVIDERS.liriqo, "/lyrics", {
    v: videoId || undefined,
    title: videoId ? undefined : target.title,
    artist: videoId ? undefined : target.artist,
    duration: target.duration ? Math.round(target.duration) : undefined,
    full: "1"
  });

  const data = await fetchJson(url, { signal, timeoutMs: CONFIG.liriqoTimeoutMs });
  if (!data || typeof data !== "object" || data.error) return null;

  const candidates = [
    ...(data.primary ? [data.primary] : []),
    ...(Array.isArray(data.tracks) ? data.tracks : [])
  ].filter(item => item && typeof item === "object");

  const unique = [];
  const seen = new Set();

  for (const item of candidates) {
    const timedLen = Array.isArray(item.timed) ? item.timed.length : 0;
    const key = [
      item.provider,
      item.upstreamProvider,
      item.syncLevel,
      (item.lrc || item.plain || "").slice(0, 80),
      timedLen
    ].join("|");

    if (!seen.has(key)) {
      seen.add(key);
      unique.push(item);
    }
  }

  const rank = { syllable: 6, word: 5, character: 5, line: 4, plain: 1 };
  unique.sort(
    (a, b) =>
      (rank[normalizeLevel(b.syncLevel)] || 0) -
      (rank[normalizeLevel(a.syncLevel)] || 0)
  );

  for (const item of unique) {
    const candidateScore = verifyProviderMetadata(target, {
      title: item.title || item.trackName || data.title,
      artist: item.artist || item.artistName || data.artist,
      duration: item.duration || data.duration
    });
    if (candidateScore < CONFIG.minMatchScore) continue;

    const level = normalizeLevel(item.syncLevel);
    const wordLevel = WORD_LEVELS.has(level);
    const source = `LiriQo · ${clean(item.upstreamProvider || item.provider || "Proveedor", 60)}`;
    const itemDuration = validDuration(Number(item.duration || data.duration))
      ? Number(item.duration || data.duration)
      : target.duration || null;

    if (typeof item.lrc === "string" && inspectLrc(item.lrc).timedLineCount > 0) {
      const result = createResult(item.lrc, source, true, {
        syncLevel: level === "plain" ? "line" : level,
        wordTimings: wordLevel
          ? normalizeWordTimings(item.timed, target.duration)
          : [],
        duration: itemDuration,
        targetDuration: target.duration,
        matchScore: candidateScore
      });
      if (result?.synced) return result;
    }

    if (!wordLevel && Array.isArray(item.timed)) {
      const lrc = entriesToLrc(item.timed, target.duration);
      const result = createResult(lrc, source, true, {
        syncLevel: "line",
        duration: itemDuration,
        targetDuration: target.duration,
        matchScore: candidateScore
      });
      if (result?.synced) return result;
    }
  }

  for (const item of unique) {
    const candidateScore = verifyProviderMetadata(target, {
      title: item.title || item.trackName || data.title,
      artist: item.artist || item.artistName || data.artist,
      duration: item.duration || data.duration
    });
    if (candidateScore < CONFIG.minMatchScore) continue;

    if (validLyrics(item.plain)) {
      return createResult(
        item.plain,
        `LiriQo · ${clean(item.upstreamProvider || item.provider || "Proveedor", 60)}`,
        false,
        { matchScore: candidateScore }
      );
    }
  }

  return null;
}

function looksLikeWordEntries(lines) {
  if (!Array.isArray(lines) || lines.length < 40) return false;
  const sample = lines
    .slice(0, 200)
    .map(line => String(line?.text ?? line?.word ?? "").trim())
    .filter(Boolean);
  if (!sample.length) return false;
  const average =
    sample.reduce((sum, text) => sum + text.split(/\s+/).length, 0) /
    sample.length;
  return average < 1.3;
}

async function searchLrcmux(target, signal) {
  let lastError = null;

  for (const level of ["word", "line"]) {
    throwIfAborted(signal);

    const url = makeUrl(PROVIDERS.lrcmux, "/get", {
      title: target.title,
      artist: target.artist,
      album: target.album || undefined,
      level,
      format: "json",
      duration: target.duration ? Math.round(target.duration) : undefined
    });

    let data;
    try {
      data = await fetchJson(url, { signal, timeoutMs: CONFIG.requestTimeoutMs });
    } catch (error) {
      if (signal?.aborted || error?.name === "AbortError") throw error;
      lastError = error;
      continue;
    }

    if (!data || typeof data !== "object" || !Array.isArray(data.lines)) continue;
    if (looksLikeWordEntries(data.lines)) continue;

    const candidateScore = verifyProviderMetadata(target, {
      title: data.meta?.title || data.title,
      artist: data.meta?.artist || data.artist,
      duration: data.meta?.duration || data.duration
    });
    if (candidateScore < CONFIG.minMatchScore) continue;

    const lrc = entriesToLrc(data.lines, target.duration);
    const source = `LRCMux · ${clean(data.meta?.source?.name || "Proveedor", 60)}`;

    if (validLyrics(lrc)) {
      const words = normalizeWordTimings(data.lines, target.duration, true);
      const result = createResult(lrc, source, true, {
        syncLevel: words.length ? "word" : "line",
        wordTimings: words,
        duration: target.duration || null,
        targetDuration: target.duration,
        matchScore: candidateScore
      });
      if (result?.synced) return result;
    }

    const plain = data.lines
      .map(line => decodeEntities(line?.text || "").trim())
      .filter(Boolean)
      .join("\n");

    const plainResult = createResult(plain, source, false, {
      matchScore: candidateScore
    });
    if (plainResult) return plainResult;
  }

  if (lastError) throw lastError;
  return null;
}

function parseBetterLyrics(
  raw,
  providerLabel,
  target,
  score = CONFIG.trustedProviderScore
) {
  const lyrics = decodeEntities(raw);
  const source = `Better Lyrics · ${providerLabel}`;

  if (inspectLrc(lyrics).timedLineCount >= CONFIG.minTimedLines) {
    const result = createResult(lyrics, source, true, {
      syncLevel: "line",
      duration: target.duration || null,
      targetDuration: target.duration,
      matchScore: score
    });
    if (result?.synced) return result;
  }

  const krcLines = lyrics.split(/\r?\n/).flatMap(line => {
    const match = line.match(/^\s*\[(\d+),(\d+)\](.*)$/);
    if (!match) return [];

    const text = match[3]
      .replace(/<\d+,\d+(?:,\d+)?>/g, "")
      .replace(/\(\d+,\d+(?:,\d+)?\)/g, "")
      .trim();

    return text ? [{ time: Number(match[1]), text }] : [];
  });

  if (krcLines.length >= 3) {
    const lrc = entriesToLrc(krcLines, target.duration);
    const result = createResult(lrc, source, true, {
      syncLevel: "line",
      duration: target.duration || null,
      targetDuration: target.duration,
      matchScore: score
    });
    if (result?.synced) return result;
  }

  const plain = lyrics
    .replace(/<[^>]*>/g, "")
    .replace(/\(\d+,\d+(?:,\d+)?\)|\[\d+,\d+\]/g, "");

  return createResult(plain, source, false, { matchScore: score });
}

async function searchBetterLyrics(target, signal) {
  const artist = cleanArtistQuery(target.artist);
  if (!artist || !target.title) return null;

  const queries = ["kugou", "qq"].map(async provider => {
    throwIfAborted(signal);
    const url = makeUrl(PROVIDERS.better, `/${provider}/getLyrics`, {
      s: target.title,
      a: artist,
      al: target.album || "",
      d: Math.round(target.duration || 0)
    });

    try {
      const data = await fetchJson(url, { signal, timeoutMs: 4_800, retries: 0 });
      if (!validLyrics(data?.lyrics)) return null;

      const candidateScore = verifyProviderMetadata(target, {
        title: data?.title || data?.song,
        artist: data?.artist || data?.singer,
        duration: data?.duration
      });
      if (candidateScore < CONFIG.minMatchScore) return null;

      return parseBetterLyrics(
        data.lyrics,
        provider === "qq" ? "QQ Music" : "KuGou",
        target,
        Math.min(candidateScore, 67)
      );
    } catch (error) {
      if (signal?.aborted) throw error;
      return null;
    }
  });

  const results = (await Promise.all(queries)).filter(Boolean);
  return selectBestResult(results);
}

function cleanPlainOvh(text) {
  return String(text ?? "")
    .replace(/\r\n?/g, "\n")
    .replace(/^\s*Paroles de la chanson[^\n]*\n+/i, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

async function searchLyricsOvh(target, signal) {
  const artist = primaryArtistOf(target.artist);
  if (!target.title || !artist) return null;

  const url = `${PROVIDERS.lyricsOvh}/${encodeURIComponent(artist)}/${encodeURIComponent(target.title)}`;
  const data = await fetchJson(url, { signal, timeoutMs: CONFIG.requestTimeoutMs });

  return createResult(cleanPlainOvh(data?.lyrics), "Lyrics.ovh", false, {
    matchScore: 66
  });
}

/* ---------- YouTube y alineación multi-ancla (bidireccional) ---------- */

function extractArrayEndAfter(html, marker) {
  const markerIndex = html.indexOf(marker);
  if (markerIndex < 0) return -1;

  const start = html.indexOf("[", markerIndex);
  if (start < 0) return -1;

  let depth = 0;
  let inString = false;
  let escaped = false;

  for (let index = start; index < html.length; index++) {
    const char = html[index];

    if (inString) {
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === '"') inString = false;
      continue;
    }

    if (char === '"') inString = true;
    else if (char === "[") depth++;
    else if (char === "]") {
      depth--;
      if (depth === 0) return index;
    }
  }

  return -1;
}

function extractArrayAfter(html, marker) {
  const markerIndex = html.indexOf(marker);
  if (markerIndex < 0) return null;
  const start = html.indexOf("[", markerIndex);
  if (start < 0) return null;
  const end = extractArrayEndAfter(html, marker);
  return end > start ? html.slice(start, end + 1) : null;
}

function isNonVocalCaption(text) {
  const t = String(text ?? "").trim();
  if (!t) return true;
  return /^[\[(]?\s*(?:m[uú]sica|music|intro|outro|aplausos|applause|risas|laughter|♪+)\s*[\])]?$/i.test(
    t
  );
}

function extractYoutubeCaptionLines(xml, duration = 0, filterNonVocal = false) {
  if (typeof xml !== "string" || xml.length > CONFIG.maxLyricsLength * 2) return [];

  const entries = [];
  const stripTags = value =>
    decodeEntities(value.replace(/<[^>]+>/g, "").replace(/\s+/g, " ")).trim();

  const legacy = /<text\b([^>]*)>([\s\S]*?)<\/text>/gi;
  let match;

  while ((match = legacy.exec(xml)) && entries.length < CONFIG.maxLines) {
    const startRaw = (match[1] || "").match(/\bstart=["']([\d.]+)["']/i)?.[1];
    if (!startRaw) continue;

    const start = Number(startRaw);
    const text = stripTags(match[2]);

    if (!Number.isFinite(start) || start < 0 || !text || text.length > 1_000) continue;
    if (filterNonVocal && isNonVocalCaption(text)) continue;
    if (duration > 0 && start > duration * 1.25 + 30) continue;

    entries.push({ time: start, text });
  }

  if (!entries.length) {
    const modern = /<p\b([^>]*)>([\s\S]*?)<\/p>/gi;

    while ((match = modern.exec(xml)) && entries.length < CONFIG.maxLines) {
      const startRaw = (match[1] || "").match(/\bt=["'](\d+)["']/i)?.[1];
      if (!startRaw) continue;

      const start = Number(startRaw) / 1_000;
      const text = stripTags(match[2]);

      if (!Number.isFinite(start) || start < 0 || !text || text.length > 1_000) continue;
      if (filterNonVocal && isNonVocalCaption(text)) continue;
      if (duration > 0 && start > duration * 1.25 + 30) continue;

      entries.push({ time: start, text });
    }
  }

  entries.sort((a, b) => a.time - b.time);

  return entries.filter(
    (line, index) => index === 0 || line.text !== entries[index - 1].text
  );
}

async function fetchYoutubeCaptions(
  videoId,
  { allowAsr = false, preferredLang = "" },
  signal
) {
  if (!validVideoId(videoId)) return null;

  const watchUrl = `${PROVIDERS.youtube}/watch?v=${encodeURIComponent(videoId)}`;
  const html = await fetchText(watchUrl, {
    signal,
    timeoutMs: CONFIG.youtubeTimeoutMs,
    retries: 0,
    maxBytes: CONFIG.youtubeMaxBytes,
    stopMarker: '"captionTracks":',
    headers: {
      "Accept-Language": "es,en;q=0.8",
      Cookie: "SOCS=CAI"
    }
  });

  const rawTracks = extractArrayAfter(html, '"captionTracks":');
  if (!rawTracks) return null;

  let tracks;
  try {
    tracks = JSON.parse(rawTracks);
  } catch {
    return null;
  }

  if (!Array.isArray(tracks) || !tracks.length) return null;

  const manual = tracks.filter(track => track && track.kind !== "asr");
  const pool = manual.length ? manual : allowAsr ? tracks.filter(Boolean) : [];
  if (!pool.length) return null;

  const langPrefix = preferredLang
    ? new RegExp(`^${preferredLang}(-|$)`, "i")
    : null;
  const preferred =
    (langPrefix && pool.find(t => langPrefix.test(t.languageCode || ""))) ||
    pool.find(t => /^es(-|$)/i.test(t.languageCode || "")) ||
    pool.find(t => /^en(-|$)/i.test(t.languageCode || "")) ||
    pool[0];

  if (!preferred?.baseUrl) return null;

  const captionUrl = new URL(preferred.baseUrl);
  if (
    captionUrl.protocol !== "https:" ||
    !/(^|\.)youtube\.com$/i.test(captionUrl.hostname)
  ) {
    return null;
  }

  const xml = await fetchText(captionUrl.toString(), {
    signal,
    timeoutMs: CONFIG.youtubeTimeoutMs,
    retries: 0
  });

  return {
    xml,
    language: clean(preferred.languageCode || "", 12) || null,
    isAsr: preferred.kind === "asr"
  };
}

async function searchYoutube(videoId, target, signal, preferredLang = "") {
  const fetched = await fetchYoutubeCaptions(
    videoId,
    { allowAsr: false, preferredLang },
    signal
  );
  if (!fetched) return null;

  const entries = extractYoutubeCaptionLines(fetched.xml, target.duration, true);
  const lrc = entriesToLrc(entries, target.duration);

  return createResult(lrc, "YouTube Subtitles", true, {
    syncLevel: "line",
    language: fetched.language,
    duration: target.duration || null,
    targetDuration: target.duration
  });
}

function median(values) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 !== 0
    ? sorted[mid]
    : (sorted[mid - 1] + sorted[mid]) / 2;
}

async function detectAndApplyYoutubeIntro(result, videoId, ytDuration, signal) {
  if (!result?.synced || !validVideoId(videoId)) return result;

  const lrcLines = parseLrcLines(result.syncedLyrics || result.text);
  if (lrcLines.length < 2) return result;

  try {
    const fetched = await fetchYoutubeCaptions(
      videoId,
      { allowAsr: true },
      signal
    );
    if (!fetched) return result;

    const ytEntries = extractYoutubeCaptionLines(
      fetched.xml,
      ytDuration,
      true
    );
    if (ytEntries.length < 2) return result;

    const minSim = fetched.isAsr ? 0.45 : 0.35;
    const offsets = [];

    // Alineación multi-ancla sobre las primeras 8 líneas del LRC
    for (const lrcLine of lrcLines.slice(0, 8)) {
      const lrcNorm = normalizeText(lrcLine.text);
      if (!lrcNorm) continue;

      let bestMatch = null;
      let bestSim = 0;

      for (const ytLine of ytEntries.slice(0, 14)) {
        const diff = ytLine.time - lrcLine.time;
        if (Math.abs(diff) > CONFIG.maxIntroDiffSec) continue;

        const sim = similarityScore(lrcNorm, normalizeText(ytLine.text), true);
        if (sim > bestSim) {
          bestSim = sim;
          bestMatch = diff;
        }
      }

      if (bestMatch !== null && bestSim >= minSim) {
        offsets.push(bestMatch);
      }
    }

    if (offsets.length < 2) return result;

    const estimatedOffset = median(offsets);
    if (
      Math.abs(estimatedOffset) < CONFIG.minIntroDiffSec ||
      Math.abs(estimatedOffset) > CONFIG.maxIntroDiffSec
    ) {
      return result;
    }

    return applyIntroShiftToResult(result, estimatedOffset, ytDuration);
  } catch {
    return result;
  }
}

/* ---------- Caché con SWR y ETag ---------- */

function purgeExpiredCache() {
  const now = Date.now();
  for (const [key, entry] of memoryCache.entries()) {
    const ttl = entry.isNegative
      ? CONFIG.negativeCacheTtlMs
      : CONFIG.staleTtlMs;
    if (now - entry.timestamp > ttl) memoryCache.delete(key);
  }
}

function makeCacheKey(target, videoId, lang = "") {
  return [
    normalizeText(target.artist),
    normalizeText(target.title),
    normalizeText(target.album || ""),
    videoId || "",
    target.duration ? Math.round(target.duration / 5) * 5 : 0,
    lang
  ].join("|");
}

function getCache(key) {
  const entry = memoryCache.get(key);
  if (!entry) return null;

  const age = Date.now() - entry.timestamp;

  if (entry.isNegative) {
    if (age > CONFIG.negativeCacheTtlMs) {
      memoryCache.delete(key);
      return null;
    }
    return { ...entry, stale: false };
  }

  if (age > CONFIG.staleTtlMs) {
    memoryCache.delete(key);
    return null;
  }

  memoryCache.delete(key);
  memoryCache.set(key, entry);

  return {
    ...entry,
    stale: age > CONFIG.cacheTtlMs
  };
}

function setCache(key, value, isNegative = false) {
  if (memoryCache.size > CONFIG.cacheMaxEntries) purgeExpiredCache();
  memoryCache.delete(key);
  memoryCache.set(key, { timestamp: Date.now(), value, isNegative });

  while (memoryCache.size > CONFIG.cacheMaxEntries) {
    memoryCache.delete(memoryCache.keys().next().value);
  }
}

function computeETag(payload) {
  const hash = crypto
    .createHash("sha1")
    .update(JSON.stringify({ source: payload.source, text: payload.text }))
    .digest("base64url");
  return `"${hash}"`;
}

/* ---------- Ejecución de proveedores ---------- */

async function runProvider(name, callback, diagnostics, signal) {
  if (isBreakerOpen(name)) {
    diagnostics[name] = {
      success: false,
      durationMs: 0,
      status: "circuit_open"
    };
    return null;
  }

  const startedAt = Date.now();

  try {
    throwIfAborted(signal);
    const value = await callback(signal);
    recordBreakerSuccess(name);

    const status = value ? "found" : "not_found";
    const durationMs = Date.now() - startedAt;
    recordProviderStat(name, status, durationMs);

    diagnostics[name] = {
      success: Boolean(value),
      durationMs,
      status
    };

    return value;
  } catch (error) {
    const durationMs = Date.now() - startedAt;

    if (signal?.aborted || error?.name === "AbortError") {
      diagnostics[name] = {
        success: false,
        durationMs,
        status: "cancelled"
      };
      return null;
    }

    if (error?.status === 404) {
      recordBreakerSuccess(name);
      recordProviderStat(name, "not_found", durationMs);
      diagnostics[name] = {
        success: false,
        durationMs,
        status: "not_found"
      };
      return null;
    }

    const transient =
      error?.status === 429 ||
      error?.status >= 500 ||
      error?.name === "TypeError";
    recordBreakerFailure(name, transient);

    const status = error?.status === 504 ? "timeout" : "error";
    recordProviderStat(name, status, durationMs);

    diagnostics[name] = {
      success: false,
      durationMs,
      status,
      message: clean(error?.message || "Error desconocido", 140)
    };

    return null;
  }
}

async function runRound(tasks, signal, diagnostics) {
  const results = [];
  if (!tasks.length) return results;

  const roundController = new AbortController();
  const combined = combineSignals([signal, roundController.signal]);

  let resolveEarly;
  const early = new Promise(resolve => {
    resolveEarly = resolve;
  });

  const all = Promise.all(
    tasks.map(async ([name, callback]) => {
      const value = await runProvider(
        name,
        callback,
        diagnostics,
        combined.signal
      );

      if (value) {
        results.push(value);
        if (isGoodEnough(value)) resolveEarly();
      }

      return value;
    })
  );

  try {
    await Promise.race([all, early]);
  } finally {
    roundController.abort();
    combined.cleanup();
  }

  return [...results];
}

function getQueryValue(query, key) {
  const value = query?.[key];
  return Array.isArray(value) ? value[0] : value;
}

function setSecurityAndCors(req, res) {
  const origin = req.headers?.origin;
  const isVercelPreview =
    typeof origin === "string" &&
    /^https:\/\/shunel-[a-z0-9-]+\.vercel\.app$/i.test(origin);

  if (origin && (ALLOWED_ORIGINS.has(origin) || isVercelPreview)) {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Vary", "Origin, Accept-Encoding");
  } else {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Vary", "Accept-Encoding");
  }

  res.setHeader("Access-Control-Allow-Methods", "GET, HEAD, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, If-None-Match");
  res.setHeader("X-Content-Type-Options", "nosniff");
}

function sendJson(res, status, payload) {
  if (status >= 400) res.setHeader("Cache-Control", "no-store");
  res.status(status).json(payload);
}

/* ---------- Pipeline desacoplado de búsqueda ---------- */

async function executePipeline({
  target,
  invertedTarget,
  videoId,
  lang,
  duration
}) {
  const diagnostics = {};
  const totalController = new AbortController();
  const totalTimer = setTimeout(
    () => totalController.abort(),
    CONFIG.totalTimeoutMs
  );
  const signal = totalController.signal;

  const plan = (tasks, name, enabled, callback) => {
    if (enabled) tasks.push([name, callback]);
    else diagnostics[name] = { success: false, durationMs: 0, status: "skipped" };
  };

  try {
    const firstTasks = [];
    plan(firstTasks, "LRCLIB", Boolean(target.title), s =>
      searchLrclib(target, s)
    );
    plan(firstTasks, "LiriQo", Boolean(target.title || videoId), s =>
      searchLiriqo(target, videoId, s)
    );
    plan(firstTasks, "LRCMux", Boolean(target.title && target.artist), s =>
      searchLrcmux(target, s)
    );
    plan(
      firstTasks,
      "Better Lyrics",
      Boolean(target.title && target.artist),
      s => searchBetterLyrics(target, s)
    );
    if (!target.title && videoId) {
      plan(firstTasks, "YouTube", true, s =>
        searchYoutube(videoId, target, s, lang)
      );
    }

    const firstRound = await runRound(firstTasks, signal, diagnostics);
    let best = selectBestResult(firstRound);

    if ((!best || !isGoodEnough(best)) && !totalController.signal.aborted) {
      const secondTasks = [];
      plan(
        secondTasks,
        "Lyrics.ovh",
        Boolean(target.title && target.artist),
        s => searchLyricsOvh(target, s)
      );
      if (target.title && videoId) {
        plan(secondTasks, "YouTube", true, s =>
          searchYoutube(videoId, target, s, lang)
        );
      }
      if (invertedTarget && !best) {
        plan(secondTasks, "LRCLIB-Inverted", true, s =>
          searchLrclib(invertedTarget, s)
        );
      }

      const secondRound = await runRound(secondTasks, signal, diagnostics);
      best = selectBestResult([...firstRound, ...secondRound]);
    }

    if (
      best &&
      !totalController.signal.aborted &&
      videoId &&
      !best.source.startsWith("YouTube")
    ) {
      best = await detectAndApplyYoutubeIntro(best, videoId, duration, signal);
    }

    return {
      best,
      partial: totalController.signal.aborted,
      diagnostics
    };
  } finally {
    clearTimeout(totalTimer);
  }
}

function raceClientAbort(promise, clientSignal) {
  if (!clientSignal) return promise;

  return new Promise((resolve, reject) => {
    if (clientSignal.aborted) {
      reject(abortError());
      return;
    }

    const onAbort = () => reject(abortError());
    clientSignal.addEventListener("abort", onAbort, { once: true });

    promise.then(
      value => {
        clientSignal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      error => {
        clientSignal.removeEventListener("abort", onAbort);
        reject(error);
      }
    );
  });
}

/* ---------- Handler principal ---------- */

export default async function handler(req, res) {
  setSecurityAndCors(req, res);

  if (req.method === "OPTIONS") {
    res.setHeader("Allow", "GET, HEAD, OPTIONS");
    return res.status(204).end();
  }

  if (req.method === "HEAD") {
    res.setHeader("Cache-Control", "no-store");
    return res.status(200).end();
  }

  if (req.method !== "GET") {
    res.setHeader("Allow", "GET, HEAD, OPTIONS");
    return sendJson(res, 405, {
      error: "Método no permitido.",
      code: "METHOD_NOT_ALLOWED"
    });
  }

  if (req.url && req.url.length > 2_048) {
    return sendJson(res, 400, {
      error: "URL demasiado larga.",
      code: "URL_TOO_LONG"
    });
  }

  if (getQueryValue(req.query, "health") === "1") {
    res.setHeader("Cache-Control", "no-store");
    const providers = {};
    for (const name of PROVIDER_NAMES) {
      const stat = providerStats.get(name);
      providers[name] = {
        calls: stat?.calls || 0,
        hits: stat?.hits || 0,
        errors: stat?.errors || 0,
        avgMs: stat?.calls ? Math.round(stat.totalMs / stat.calls) : 0,
        breakerOpen: isBreakerOpen(name)
      };
    }
    return sendJson(res, 200, {
      ok: true,
      service: "shunel-lyrics",
      cacheSize: memoryCache.size,
      providers
    });
  }

  if (!checkRateLimit(req)) {
    res.setHeader("Retry-After", "60");
    return sendJson(res, 429, {
      error: "Demasiadas peticiones. Espera un momento.",
      code: "RATE_LIMITED"
    });
  }

  let title = clean(getQueryValue(req.query, "title"), CONFIG.maxTitleLength);
  let artist = cleanArtistQuery(getQueryValue(req.query, "artist"));
  const album = clean(getQueryValue(req.query, "album"), CONFIG.maxAlbumLength);
  const lang = clean(getQueryValue(req.query, "lang"), 12).toLowerCase();
  const refresh = getQueryValue(req.query, "refresh") === "1";
  const requestedVideoId = clean(
    getQueryValue(req.query, "videoId"),
    CONFIG.maxVideoIdLength
  );
  const videoId = validVideoId(requestedVideoId) ? requestedVideoId : "";
  const requestedDuration = Number(getQueryValue(req.query, "duration"));
  const duration = validDuration(requestedDuration) ? requestedDuration : 0;

  if (!title && !videoId) {
    return sendJson(res, 400, {
      error: "Se necesita el título o un videoId válido.",
      code: "NO_INPUT"
    });
  }

  let invertedTarget = null;
  if (title && !artist) {
    const parts = title.split(/\s+[-–—]\s+/);
    if (parts.length >= 2 && parts[0]) {
      const rightSide = parts.slice(1).join(" - ");
      if (normalizeText(rightSide)) {
        artist = cleanArtistQuery(parts[0]);
        title = clean(rightSide, CONFIG.maxTitleLength);
        invertedTarget = {
          title: clean(parts[0], CONFIG.maxTitleLength),
          artist: cleanArtistQuery(rightSide),
          album,
          duration
        };
      }
    }
  }

  const target = { title, artist, album, duration };
  const cacheKey = makeCacheKey(target, videoId, lang);

  if (!refresh) {
    const cachedEntry = getCache(cacheKey);
    if (cachedEntry) {
      if (cachedEntry.isNegative) {
        res.setHeader("Cache-Control", "no-store");
        res.setHeader("X-Shunel-Lyrics-Cache", "HIT-NEGATIVE");
        return sendJson(res, 404, {
          ...cachedEntry.value,
          cache: "hit",
          diagnostics: { cache: "hit", totalDurationMs: 0 }
        });
      }

      const etag = computeETag(cachedEntry.value);
      res.setHeader("ETag", etag);
      if (req.headers?.["if-none-match"] === etag) {
        return res.status(304).end();
      }

      if (cachedEntry.stale && !inFlightRequests.has(cacheKey)) {
        const bg = executePipeline({
          target,
          invertedTarget,
          videoId,
          lang,
          duration
        })
          .then(out => {
            if (out?.best && !out.partial) {
              setCache(cacheKey, out.best, false);
            }
          })
          .catch(() => {})
          .finally(() => {
            if (inFlightRequests.get(cacheKey) === bg) {
              inFlightRequests.delete(cacheKey);
            }
          });
        inFlightRequests.set(cacheKey, bg);
      }

      res.setHeader(
        "Cache-Control",
        "public, max-age=300, s-maxage=3600, stale-while-revalidate=86400"
      );
      res.setHeader(
        "X-Shunel-Lyrics-Cache",
        cachedEntry.stale ? "HIT-STALE" : "HIT"
      );
      res.setHeader(
        "X-Shunel-Lyrics-Source",
        cachedEntry.value.source || "cache"
      );

      return sendJson(res, 200, {
        ...cachedEntry.value,
        cache: cachedEntry.stale ? "stale" : "hit",
        diagnostics: {
          cache: cachedEntry.stale ? "stale" : "hit",
          originalSource: cachedEntry.value.source,
          totalDurationMs: 0
        }
      });
    }
  }

  const startedAt = Date.now();
  const clientController = new AbortController();

  const onRequestAborted = () => clientController.abort();
  const onResponseClose = () => {
    if (!res.writableEnded) clientController.abort();
  };

  req.on?.("aborted", onRequestAborted);
  res.on?.("close", onResponseClose);

  try {
    let promise = !refresh ? inFlightRequests.get(cacheKey) : null;
    if (!promise) {
      promise = executePipeline({
        target,
        invertedTarget,
        videoId,
        lang,
        duration
      }).finally(() => {
        if (inFlightRequests.get(cacheKey) === promise) {
          inFlightRequests.delete(cacheKey);
        }
      });

      if (!refresh) {
        inFlightRequests.set(cacheKey, promise);
      }
    }

    const outcome = await raceClientAbort(promise, clientController.signal);
    const totalMs = Date.now() - startedAt;
    res.setHeader("Server-Timing", `lyrics;dur=${totalMs}`);

    if (outcome?.best) {
      const result = outcome.best;
      if (outcome.partial) {
        res.setHeader("Cache-Control", "no-store");
      } else {
        res.setHeader(
          "Cache-Control",
          "public, max-age=300, s-maxage=3600, stale-while-revalidate=86400"
        );
        setCache(cacheKey, result, false);
      }

      const etag = computeETag(result);
      res.setHeader("ETag", etag);
      res.setHeader("X-Shunel-Lyrics-Cache", "MISS");
      res.setHeader("X-Shunel-Lyrics-Source", result.source || "unknown");

      return sendJson(res, 200, {
        ...result,
        diagnostics: {
          providers: outcome.diagnostics,
          totalDurationMs: totalMs
        }
      });
    }

    if (outcome?.partial) {
      return sendJson(res, 504, {
        error: "La búsqueda de letras superó el tiempo máximo.",
        code: "ALL_TIMEOUT",
        diagnostics: {
          providers: outcome.diagnostics,
          totalDurationMs: totalMs
        }
      });
    }

    const failedProviders = PROVIDER_NAMES.filter(name =>
      ["error", "timeout"].includes(outcome?.diagnostics?.[name]?.status)
    );

    const notFoundPayload = {
      error: "No encontramos una letra disponible.",
      code: "NOT_FOUND",
      providersChecked: PROVIDER_NAMES,
      failedProviders
    };

    setCache(cacheKey, notFoundPayload, true);

    return sendJson(res, 404, {
      ...notFoundPayload,
      diagnostics: {
        providers: outcome?.diagnostics || {},
        totalDurationMs: totalMs
      }
    });
  } catch (error) {
    if (error?.name === "AbortError" && clientController.signal.aborted) {
      return;
    }

    console.error("[Shunel Lyrics API]", clean(error?.message || error, 240));
    return sendJson(res, 500, {
      error: "Error interno buscando letras.",
      code: "INTERNAL_ERROR"
    });
  } finally {
    req.off?.("aborted", onRequestAborted);
    res.off?.("close", onResponseClose);
  }
}