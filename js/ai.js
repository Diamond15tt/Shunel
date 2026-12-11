/* =========================================================
   SHUNEL — AI CLIENT ENGINE (js/ia.js)
   Frontend ES Module · iOS Safari / PWA

   API pública conservada:
   - askShunelAIFull
   - askShunelAI

   Capacidades incluidas:
   - Validación y sanitización de mensajes y contexto
   - Streaming SSE / NDJSON con fallback automático a JSON
   - Reintentos con backoff exponencial, jitter y Retry-After
   - Circuit Breaker, Token Bucket Rate Limiter y deduplicación
   - Caché LRU en memoria con TTL
   - Cancelación "última consulta gana" (askLatest)
   - Client-side Tool Calling (registerClientTool / runWithClientTools)
   - Cola offline en IndexedDB (AIOutbox) con reenvío al volver red
   - Entrada y salida por voz (Web Speech API)
   - Gestor de conversación multi-turno y compactación (AIConversation)
   - Validador y despachador seguro de acciones al reproductor
   - Extractor de entidades musicales y feedback de respuestas
   ========================================================= */

const VERSION = "2.1";
const ENDPOINT = "/api/ai";
const FEEDBACK_ENDPOINT = "/api/ai/feedback";
const TIMEOUT_MS = 45000;
const STREAM_TIMEOUT_MS = 45000;

const MAX_MESSAGES = 30;
const MAX_MESSAGE_CHARS = 4000;
const MAX_TOTAL_CHARS = 18000;

const CACHE_LIMIT = 50;
const CACHE_TTL_MS = 5 * 60 * 1000;

const OUTBOX_DB_NAME = "shunel_ai_db";
const OUTBOX_STORE_NAME = "outbox";
const OUTBOX_LIMIT = 25;

const RETRY_CONFIG = Object.freeze({
  attempts: 2,
  baseDelay: 400,
  maxDelay: 3000
});

const CIRCUIT_CONFIG = Object.freeze({
  failureThreshold: 3,
  cooldownMs: 30000
});

const RATE_LIMIT_CONFIG = Object.freeze({
  capacity: 6,
  refillPerSecond: 0.5
});

const ALLOWED_ROLES = new Set(["system", "user", "assistant", "tool"]);

const ALLOWED_ACTIONS = new Set([
  "play",
  "pause",
  "resume",
  "next",
  "previous",
  "seek",
  "set_volume",
  "set_loop",
  "queue_add",
  "queue_replace",
  "recommend",
  "queue",
  "radio",
  "search",
  "mood"
]);

/* =========================================================
   ESTADO INTERNO
   ========================================================= */

const responseCache = new Map();
const inflightRequests = new Map();
const clientTools = new Map();

let latestController = null;
let outboxBound = false;

const circuitState = {
  failures: 0,
  blockedUntil: 0
};

const rateBucket = {
  tokens: RATE_LIMIT_CONFIG.capacity,
  lastRefill: Date.now()
};

const metrics = {
  requests: 0,
  streamRequests: 0,
  successful: 0,
  failed: 0,
  cancelled: 0,
  cacheHits: 0,
  retries: 0,
  rateLimited: 0,
  toolsExecuted: 0,
  actionsDispatched: 0,
  lastDurationMs: 0,
  averageDurationMs: 0
};

/* =========================================================
   UTILIDADES
   ========================================================= */

function now() {
  return Date.now();
}

function isBrowser() {
  return typeof window !== "undefined" && typeof document !== "undefined";
}

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function cleanText(value, max = MAX_MESSAGE_CHARS) {
  if (value === null || value === undefined || typeof value === "object") {
    return "";
  }

  return String(value)
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, " ")
    .trim()
    .slice(0, max);
}

function isAbortError(error) {
  return error?.name === "AbortError" || error?.code === "ABORT_ERR";
}

function createAbortError(message = "Consulta cancelada.") {
  const error = new Error(message);
  error.name = "AbortError";
  return error;
}

function isOnline() {
  return typeof navigator === "undefined" || navigator.onLine !== false;
}

function assertOnline() {
  if (!isOnline()) {
    throw new Error("Sin conexión. Revisa tu internet.");
  }
}

function safeDispatch(name, detail = {}) {
  if (!isBrowser()) return;

  try {
    window.dispatchEvent(
      new CustomEvent(name, {
        detail: {
          version: VERSION,
          timestamp: now(),
          ...detail
        }
      })
    );
  } catch {
    // Nunca interrumpir la UI por eventos.
  }
}

function recordDuration(durationMs, ok) {
  metrics.lastDurationMs = durationMs;

  if (ok) {
    metrics.successful++;
  } else {
    metrics.failed++;
  }

  const completed = metrics.successful + metrics.failed;
  metrics.averageDurationMs =
    completed > 0
      ? (metrics.averageDurationMs * (completed - 1) + durationMs) / completed
      : durationMs;
}

/* =========================================================
   NORMALIZACIÓN DE MENSAJES Y CONTEXTO
   ========================================================= */

export function normalizeMessages(messages) {
  if (typeof messages === "string") {
    const content = cleanText(messages);
    return content ? [{ role: "user", content }] : [];
  }

  if (!Array.isArray(messages)) {
    return [];
  }

  const normalized = [];

  for (const item of messages) {
    if (!isObject(item)) continue;

    const role = ALLOWED_ROLES.has(item.role) ? item.role : "user";
    const content = cleanText(item.content ?? item.text ?? "");

    if (!content) continue;

    const entry = { role, content };
    if (role === "tool" && typeof item.toolCallId === "string") {
      entry.toolCallId = cleanText(item.toolCallId, 80);
    }

    normalized.push(entry);
  }

  return trimMessagesToBudget(normalized);
}

function trimMessagesToBudget(messages) {
  if (messages.length <= 1) return messages;

  const systemMessages = messages.filter(m => m.role === "system").slice(0, 1);
  const conversational = messages.filter(m => m.role !== "system");

  const kept = [];
  let totalChars = systemMessages.reduce((acc, m) => acc + m.content.length, 0);

  for (let i = conversational.length - 1; i >= 0; i--) {
    const msg = conversational[i];
    if (kept.length >= MAX_MESSAGES - systemMessages.length) break;
    if (kept.length > 0 && totalChars + msg.content.length > MAX_TOTAL_CHARS) {
      break;
    }
    kept.unshift(msg);
    totalChars += msg.content.length;
  }

  return [...systemMessages, ...kept];
}

export function sanitizeContext(context) {
  if (!isObject(context)) return undefined;

  const safe = {};

  // Contexto de escucha y memoria que envía app.js
  if (isObject(context.currentTrack)) {
    safe.currentTrack = {
      title: cleanText(context.currentTrack.title, 200),
      artist: cleanText(context.currentTrack.artist, 150)
    };
  }
  for (const key of ["upNext", "recentlyPlayed", "topArtists", "favorites", "disliked", "memory"]) {
    if (!Array.isArray(context[key])) continue;
    safe[key] = context[key].slice(-30).map(item => cleanText(item, 160)).filter(Boolean);
  }
  if (typeof context.timeOfDay === "string") {
    safe.timeOfDay = cleanText(context.timeOfDay, 12);
  }

  if (isObject(context.track)) {
    safe.track = {
      videoId: cleanText(context.track.videoId, 32),
      title: cleanText(context.track.title, 200),
      artist: cleanText(context.track.artist, 150),
      album: cleanText(context.track.album, 150),
      currentTime: Number.isFinite(Number(context.track.currentTime))
        ? Math.max(0, Math.round(Number(context.track.currentTime)))
        : 0,
      duration: Number.isFinite(Number(context.track.duration))
        ? Math.max(0, Math.round(Number(context.track.duration)))
        : 0
    };
  }

  if (Array.isArray(context.queue)) {
    safe.queue = context.queue
      .filter(isObject)
      .slice(0, 15)
      .map(item => ({
        videoId: cleanText(item.videoId, 32),
        title: cleanText(item.title, 160),
        artist: cleanText(item.artist, 120)
      }));
  }

  if (typeof context.playing === "boolean") {
    safe.playing = context.playing;
  }

  if (typeof context.loop === "boolean") {
    safe.loop = context.loop;
  }

  if (typeof context.locale === "string") {
    safe.locale = cleanText(context.locale, 20);
  }

  if (typeof context.mood === "string") {
    safe.mood = cleanText(context.mood, 80);
  }

  return Object.keys(safe).length > 0 ? safe : undefined;
}

export function buildShunelContext({
  track = null,
  player = null,
  artworkState = null,
  queue = null,
  extra = {}
} = {}) {
  const ctx = {
    ...(isObject(extra) ? extra : {}),
    locale:
      typeof navigator !== "undefined" ? navigator.language || "es" : "es"
  };

  if (isObject(track) || player) {
    const playerData = player?.getVideoData?.() || {};
    ctx.track = {
      videoId: track?.videoId || playerData.videoId || "",
      title: track?.title || playerData.title || "",
      artist: track?.artist || playerData.author || "",
      album: track?.album || "",
      currentTime: player?.getCurrentTime?.() ?? track?.currentTime ?? 0,
      duration: player?.getDuration?.() ?? track?.duration ?? 0
    };
  }

  if (player && typeof player.getPlayerState === "function") {
    ctx.playing = player.getPlayerState() === 1;
  } else if (artworkState && typeof artworkState.playing === "boolean") {
    ctx.playing = artworkState.playing;
  }

  if (Array.isArray(queue)) {
    ctx.queue = queue;
  }

  return sanitizeContext(ctx);
}

/* =========================================================
   CACHÉ LRU EN MEMORIA
   ========================================================= */

function buildCacheKey(messages, context) {
  try {
    return JSON.stringify({ messages, context });
  } catch {
    return "";
  }
}

function getCachedAIResponse(key) {
  if (!key || !responseCache.has(key)) return null;

  const entry = responseCache.get(key);
  if (entry.expiresAt <= now()) {
    responseCache.delete(key);
    return null;
  }

  responseCache.delete(key);
  responseCache.set(key, entry);
  metrics.cacheHits++;

  return {
    ...entry.value,
    cached: true
  };
}

function setCachedAIResponse(key, value) {
  if (!key || !value || value.actions?.length > 0) {
    return;
  }

  if (responseCache.has(key)) {
    responseCache.delete(key);
  }

  responseCache.set(key, {
    value,
    expiresAt: now() + CACHE_TTL_MS
  });

  while (responseCache.size > CACHE_LIMIT) {
    const oldest = responseCache.keys().next().value;
    responseCache.delete(oldest);
  }
}

export function clearAICache() {
  responseCache.clear();
}

/* =========================================================
   RATE LIMITER (TOKEN BUCKET) Y CIRCUIT BREAKER
   ========================================================= */

function acquireRateLimitToken() {
  const current = now();
  const elapsedSeconds = (current - rateBucket.lastRefill) / 1000;
  rateBucket.lastRefill = current;

  rateBucket.tokens = Math.min(
    RATE_LIMIT_CONFIG.capacity,
    rateBucket.tokens + elapsedSeconds * RATE_LIMIT_CONFIG.refillPerSecond
  );

  if (rateBucket.tokens < 1) {
    metrics.rateLimited++;
    throw new Error(
      "Vas muy rápido. Espera un segundo antes de volver a consultar."
    );
  }

  rateBucket.tokens -= 1;
}

function assertCircuitAvailable() {
  if (circuitState.blockedUntil > now()) {
    throw new Error(
      "Shunel AI está descansando un momento. Intenta en unos segundos."
    );
  }

  if (circuitState.blockedUntil && circuitState.blockedUntil <= now()) {
    circuitState.failures = 0;
    circuitState.blockedUntil = 0;
  }
}

function registerCircuitSuccess() {
  circuitState.failures = 0;
  circuitState.blockedUntil = 0;
}

function registerCircuitFailure() {
  circuitState.failures++;
  if (circuitState.failures >= CIRCUIT_CONFIG.failureThreshold) {
    circuitState.blockedUntil = now() + CIRCUIT_CONFIG.cooldownMs;
  }
}

function parseRetryAfter(response) {
  const header = response?.headers?.get?.("Retry-After");
  if (!header) return 0;

  const seconds = Number(header);
  if (Number.isFinite(seconds) && seconds > 0) {
    return Math.min(seconds * 1000, RETRY_CONFIG.maxDelay);
  }

  return 0;
}

function delay(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(createAbortError());
      return;
    }

    const timer = setTimeout(() => {
      cleanup();
      resolve();
    }, ms);

    const onAbort = () => {
      clearTimeout(timer);
      cleanup();
      reject(createAbortError());
    };

    const cleanup = () => {
      signal?.removeEventListener("abort", onAbort);
    };

    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/* =========================================================
   CLIENT-SIDE TOOL CALLING
   ========================================================= */

export function registerClientTool(name, handler, description = "") {
  const cleanName = cleanText(name, 64);
  if (!cleanName || typeof handler !== "function") {
    throw new Error("Nombre o handler de herramienta inválido.");
  }

  clientTools.set(cleanName, {
    name: cleanName,
    handler,
    description: cleanText(description, 240)
  });
}

export function unregisterClientTool(name) {
  clientTools.delete(cleanText(name, 64));
}

async function executeToolCalls(toolCalls, signal) {
  const results = [];

  for (const call of toolCalls) {
    if (signal?.aborted) throw createAbortError();
    if (!isObject(call) || !call.name) continue;

    const tool = clientTools.get(call.name);
    if (!tool) {
      results.push({
        toolCallId: call.id || call.name,
        name: call.name,
        error: "Herramienta no registrada en el cliente."
      });
      continue;
    }

    try {
      metrics.toolsExecuted++;
      const output = await tool.handler(call.arguments || {}, { signal });
      results.push({
        toolCallId: call.id || call.name,
        name: call.name,
        output
      });
    } catch (error) {
      if (isAbortError(error)) throw error;
      results.push({
        toolCallId: call.id || call.name,
        name: call.name,
        error: cleanText(error?.message || "Error en herramienta.", 240)
      });
    }
  }

  return results;
}

/* =========================================================
   VALIDACIÓN Y DESPACHO DE ACCIONES
   ========================================================= */

export function sanitizeActions(actions) {
  if (!Array.isArray(actions)) return [];

  return actions
    .filter(action => isObject(action) && ALLOWED_ACTIONS.has(action.type))
    .map(action => ({
      type: action.type,
      artist: cleanText(action.artist, 100),
      title: cleanText(action.title, 140),
      query: cleanText(action.query, 140),
      payload: isObject(action.payload) ? action.payload : {}
    }));
}

export function dispatchAIActions(actions, handlers = {}) {
  const safeActions = sanitizeActions(actions);
  const executed = [];

  for (const action of safeActions) {
    metrics.actionsDispatched++;

    const handler = handlers[action.type];
    if (typeof handler === "function") {
      try {
        handler(action.payload);
      } catch (error) {
        console.warn("[Shunel AI] Error ejecutando acción:", action.type, error);
      }
    }

    safeDispatch("shunel:ai-action", {
      type: action.type,
      payload: action.payload
    });

    executed.push(action);
  }

  return executed;
}

/* =========================================================
   NÚCLEO DE PETICIÓN HTTP
   ========================================================= */

function linkSignals(externalSignal, timeoutMs) {
  const controller = new AbortController();
  let timedOut = false;

  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);

  const onAbort = () => controller.abort();

  if (externalSignal) {
    if (externalSignal.aborted) {
      controller.abort();
    } else {
      externalSignal.addEventListener("abort", onAbort, { once: true });
    }
  }

  return {
    signal: controller.signal,
    isTimedOut: () => timedOut,
    cleanup: () => {
      clearTimeout(timer);
      externalSignal?.removeEventListener("abort", onAbort);
    }
  };
}

async function performAIRequest(payload, { signal, timeoutMs, accept }) {
  assertOnline();
  assertCircuitAvailable();
  acquireRateLimitToken();

  let lastError = null;

  for (let attempt = 0; attempt <= RETRY_CONFIG.attempts; attempt++) {
    if (signal?.aborted) {
      throw createAbortError();
    }

    const linked = linkSignals(signal, timeoutMs);

    try {
      const response = await fetch(ENDPOINT, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: accept
        },
        body: JSON.stringify(payload),
        signal: linked.signal
      });

      if (!response.ok) {
        const data = await response.json().catch(() => null);
        const error = new Error(
          data?.error || "Shunel AI no está disponible."
        );
        error.status = response.status;
        error.retryAfterMs = parseRetryAfter(response);
        throw error;
      }

      registerCircuitSuccess();
      return response;
    } catch (error) {
      if (signal?.aborted && !linked.isTimedOut()) {
        metrics.cancelled++;
        throw createAbortError();
      }

      if (linked.isTimedOut()) {
        lastError = new Error("Shunel AI tardó demasiado. Inténtalo de nuevo.");
        lastError.isTimeout = true;
      } else {
        lastError = error;
      }

      const status = Number(lastError?.status || 0);
      const retryable =
        lastError.isTimeout ||
        !status ||
        status === 408 ||
        status === 429 ||
        status >= 500;

      if (!retryable || attempt >= RETRY_CONFIG.attempts) {
        break;
      }

      metrics.retries++;
      const jitter = Math.floor(Math.random() * 150);
      const backoff = Math.min(
        (lastError.retryAfterMs || RETRY_CONFIG.baseDelay * 2 ** attempt) +
          jitter,
        RETRY_CONFIG.maxDelay
      );

      await delay(backoff, signal);
    } finally {
      linked.cleanup();
    }
  }

  registerCircuitFailure();
  throw lastError || new Error("Shunel AI no está disponible.");
}

/* =========================================================
   API PÚBLICA PRINCIPAL
   ========================================================= */

export async function askShunelAIFull(
  messages,
  {
    context,
    signal,
    useCache = false,
    forceRefresh = false,
    timeout = TIMEOUT_MS,
    autoDispatchActions = false,
    actionHandlers = {},
    enableTools = false,
    maxToolRounds = 3
  } = {}
) {
  const normalizedMessages = normalizeMessages(messages);
  if (normalizedMessages.length === 0) {
    throw new Error("Escribe un mensaje para consultar a Shunel AI.");
  }

  const safeContext = sanitizeContext(context);
  const cacheKey = buildCacheKey(normalizedMessages, safeContext);

  if (useCache && !forceRefresh) {
    const cached = getCachedAIResponse(cacheKey);
    if (cached) {
      return cached;
    }
  }

  if (inflightRequests.has(cacheKey) && !forceRefresh && !enableTools) {
    const shared = inflightRequests.get(cacheKey);
    if (signal?.aborted) throw createAbortError();
    return shared;
  }

  const startedAt = now();
  metrics.requests++;

  const runPromise = (async () => {
    try {
      let conversation = [...normalizedMessages];
      let finalData = null;

      const availableTools =
        enableTools && clientTools.size > 0
          ? Array.from(clientTools.values()).map(t => ({
              name: t.name,
              description: t.description
            }))
          : undefined;

      for (let round = 0; round <= maxToolRounds; round++) {
        const response = await performAIRequest(
          {
            messages: conversation,
            context: safeContext,
            ...(availableTools ? { tools: availableTools } : {})
          },
          {
            signal,
            timeoutMs: timeout,
            accept: "application/json"
          }
        );

        const data = await response.json().catch(() => null);
        finalData = data;

        if (
          enableTools &&
          Array.isArray(data?.toolCalls) &&
          data.toolCalls.length > 0 &&
          round < maxToolRounds
        ) {
          const toolResults = await executeToolCalls(data.toolCalls, signal);
          conversation = [
            ...conversation,
            ...toolResults.map(res => ({
              role: "tool",
              toolCallId: res.toolCallId,
              content: JSON.stringify(res)
            }))
          ];
          continue;
        }

        break;
      }

      const reply =
        typeof finalData?.reply === "string" ? finalData.reply.trim() : "";

      if (!reply) {
        throw new Error("Shunel AI devolvió una respuesta vacía.");
      }

      const actions = sanitizeActions(finalData?.actions);
      const suggestions = Array.isArray(finalData?.suggestions)
        ? finalData.suggestions.filter(s => typeof s === "string").slice(0, 6)
        : [];

      const result = {
        id: cleanText(finalData?.id || "", 80) || null,
        reply,
        actions,
        suggestions,
        memory: Array.isArray(finalData?.memory) ? finalData.memory.filter(s => typeof s === "string") : [],
        forget: Array.isArray(finalData?.forget) ? finalData.forget.filter(s => typeof s === "string") : [],
        entities: extractMusicEntities(reply),
        cached: false
      };

      if (useCache) {
        setCachedAIResponse(cacheKey, result);
      }

      if (autoDispatchActions && actions.length > 0) {
        dispatchAIActions(actions, actionHandlers);
      }

      recordDuration(now() - startedAt, true);
      return result;
    } catch (error) {
      if (!isAbortError(error)) {
        recordDuration(now() - startedAt, false);
        safeDispatch("shunel:ai-error", {
          message: cleanText(error?.message || "Error desconocido", 240)
        });
      }
      throw error;
    } finally {
      if (inflightRequests.get(cacheKey) === runPromise) {
        inflightRequests.delete(cacheKey);
      }
    }
  })();

  if (cacheKey && !enableTools) {
    inflightRequests.set(cacheKey, runPromise);
  }

  return runPromise;
}

export async function askShunelAI(messages, options) {
  return (await askShunelAIFull(messages, options)).reply;
}

/* =========================================================
   STREAMING PROGRESIVO (SSE / NDJSON / FALLBACK JSON)
   ========================================================= */

export async function streamShunelAI(
  messages,
  {
    context,
    signal,
    timeout = STREAM_TIMEOUT_MS,
    onToken,
    onAction,
    onDone
  } = {}
) {
  const normalizedMessages = normalizeMessages(messages);
  if (normalizedMessages.length === 0) {
    throw new Error("Escribe un mensaje para consultar a Shunel AI.");
  }

  const safeContext = sanitizeContext(context);
  const startedAt = now();
  metrics.requests++;
  metrics.streamRequests++;

  try {
    const response = await performAIRequest(
      {
        messages: normalizedMessages,
        context: safeContext,
        stream: true
      },
      {
        signal,
        timeoutMs: timeout,
        accept: "text/event-stream, application/x-ndjson, application/json"
      }
    );

    const contentType =
      response.headers.get("Content-Type")?.toLowerCase() || "";

    if (contentType.includes("application/json") || !response.body) {
      const data = await response.json().catch(() => null);
      const reply =
        typeof data?.reply === "string" ? data.reply.trim() : "";

      if (!reply) {
        throw new Error("Shunel AI devolvió una respuesta vacía.");
      }

      const actions = sanitizeActions(data?.actions);
      const suggestions = Array.isArray(data?.suggestions)
        ? data.suggestions.filter(s => typeof s === "string").slice(0, 6)
        : [];

      onToken?.(reply, reply);
      actions.forEach(a => onAction?.(a));

      const result = {
        id: cleanText(data?.id || "", 80) || null,
        reply,
        actions,
        suggestions,
        entities: extractMusicEntities(reply),
        streamed: false
      };

      onDone?.(result);
      recordDuration(now() - startedAt, true);
      return result;
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder("utf-8");

    let buffer = "";
    let fullReply = "";
    let collectedActions = [];
    let collectedSuggestions = [];
    let messageId = null;

    const processLine = rawLine => {
      const line = rawLine.trim();
      if (!line || line === "data: [DONE]" || line === "[DONE]") return;

      const payloadStr = line.startsWith("data:")
        ? line.slice(5).trim()
        : line;

      try {
        const chunk = JSON.parse(payloadStr);

        if (typeof chunk.id === "string") {
          messageId = cleanText(chunk.id, 80);
        }

        const token =
          chunk.token ?? chunk.delta ?? chunk.text ?? chunk.replyChunk ?? "";
        if (typeof token === "string" && token.length > 0) {
          fullReply += token;
          onToken?.(token, fullReply);
        }

        if (isObject(chunk.action)) {
          const [validAction] = sanitizeActions([chunk.action]);
          if (validAction) {
            collectedActions.push(validAction);
            onAction?.(validAction);
          }
        }

        if (Array.isArray(chunk.actions)) {
          const valid = sanitizeActions(chunk.actions);
          collectedActions = collectedActions.concat(valid);
          valid.forEach(a => onAction?.(a));
        }

        if (Array.isArray(chunk.suggestions)) {
          collectedSuggestions = chunk.suggestions
            .filter(s => typeof s === "string")
            .slice(0, 6);
        }
      } catch {
        fullReply += payloadStr;
        onToken?.(payloadStr, fullReply);
      }
    };

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;

      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() || "";

      for (const line of lines) {
        processLine(line);
      }
    }

    if (buffer.trim()) {
      processLine(buffer);
    }

    const reply = fullReply.trim();
    if (!reply) {
      throw new Error("Shunel AI devolvió una respuesta vacía.");
    }

    const result = {
      id: messageId,
      reply,
      actions: collectedActions,
      suggestions: collectedSuggestions,
      entities: extractMusicEntities(reply),
      streamed: true
    };

    onDone?.(result);
    recordDuration(now() - startedAt, true);
    return result;
  } catch (error) {
    if (!isAbortError(error)) {
      recordDuration(now() - startedAt, false);
    }
    throw error;
  }
}

/* =========================================================
   ÚLTIMA CONSULTA GANA
   ========================================================= */

export function cancelLatestAIRequest() {
  if (latestController) {
    latestController.abort();
    latestController = null;
  }
}

export function askLatest(messages, options = {}) {
  cancelLatestAIRequest();

  const controller = new AbortController();
  latestController = controller;

  const externalSignal = options.signal;
  const relayAbort = () => controller.abort();

  if (externalSignal) {
    if (externalSignal.aborted) {
      controller.abort();
    } else {
      externalSignal.addEventListener("abort", relayAbort, { once: true });
    }
  }

  return askShunelAIFull(messages, {
    ...options,
    signal: controller.signal
  }).finally(() => {
    externalSignal?.removeEventListener("abort", relayAbort);
    if (latestController === controller) {
      latestController = null;
    }
  });
}

/* =========================================================
   GESTOR DE CONVERSACIÓN MULTI-TURNO Y COMPACTACIÓN
   ========================================================= */

export class AIConversation {
  constructor({
    systemPrompt = "",
    storageKey = "",
    maxTurns = 20
  } = {}) {
    this.systemPrompt = cleanText(systemPrompt, 2000);
    this.storageKey = storageKey;
    this.maxTurns = maxTurns;
    this.messages = this._restore();
  }

  _restore() {
    if (!this.storageKey || typeof window === "undefined") {
      return [];
    }

    try {
      const raw = window.sessionStorage?.getItem(this.storageKey);
      if (!raw) return [];
      return normalizeMessages(JSON.parse(raw));
    } catch {
      return [];
    }
  }

  _persist() {
    if (!this.storageKey || typeof window === "undefined") return;

    try {
      window.sessionStorage?.setItem(
        this.storageKey,
        JSON.stringify(this.messages)
      );
    } catch {
      // Ignorar errores de almacenamiento.
    }
  }

  addMessage(role, content) {
    const cleanContent = cleanText(content);
    if (!cleanContent) return;

    this.messages.push({
      role: ALLOWED_ROLES.has(role) ? role : "user",
      content: cleanContent
    });

    while (this.messages.length > this.maxTurns * 2) {
      this.messages.shift();
    }

    this._persist();
  }

  getPayloadMessages(userPrompt = "") {
    const list = [];

    if (this.systemPrompt) {
      list.push({ role: "system", content: this.systemPrompt });
    }

    list.push(...this.messages);

    if (userPrompt) {
      list.push({ role: "user", content: cleanText(userPrompt) });
    }

    return list;
  }

  async send(prompt, options = {}) {
    const text = cleanText(prompt);
    if (!text) {
      throw new Error("Escribe un mensaje para continuar.");
    }

    const payloadMessages = this.getPayloadMessages(text);
    const result = await askLatest(payloadMessages, options);

    this.addMessage("user", text);
    this.addMessage("assistant", result.reply);

    return result;
  }

  async compact(keepRecent = 4) {
    if (this.messages.length <= keepRecent + 2) {
      return false;
    }

    const older = this.messages.slice(0, -keepRecent);
    const recent = this.messages.slice(-keepRecent);

    const summaryPrompt = [
      {
        role: "system",
        content:
          "Resume brevemente en 3 líneas los gustos musicales, canciones y peticiones clave de esta conversación."
      },
      ...older
    ];

    try {
      const summary = await askShunelAI(summaryPrompt);
      this.messages = [
        { role: "system", content: `Resumen previo: ${summary}` },
        ...recent
      ];
      this._persist();
      return true;
    } catch {
      return false;
    }
  }

  clear() {
    this.messages = [];
    if (this.storageKey && typeof window !== "undefined") {
      try {
        window.sessionStorage?.removeItem(this.storageKey);
      } catch {}
    }
  }
}

/* =========================================================
   COLA OFFLINE EN INDEXEDDB (AIOutbox)
   ========================================================= */

function openOutboxDB() {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === "undefined") {
      reject(new Error("IndexedDB no disponible."));
      return;
    }

    const request = indexedDB.open(OUTBOX_DB_NAME, 1);

    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(OUTBOX_STORE_NAME)) {
        db.createObjectStore(OUTBOX_STORE_NAME, {
          keyPath: "id",
          autoIncrement: true
        });
      }
    };

    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

export async function queueOfflineAIRequest(messages, context) {
  const normalized = normalizeMessages(messages);
  if (normalized.length === 0) return false;

  try {
    const db = await openOutboxDB();
    const tx = db.transaction(OUTBOX_STORE_NAME, "readwrite");
    const store = tx.objectStore(OUTBOX_STORE_NAME);

    store.add({
      messages: normalized,
      context: sanitizeContext(context) || null,
      createdAt: now()
    });

    await new Promise((resolve, reject) => {
      tx.oncomplete = resolve;
      tx.onerror = () => reject(tx.error);
    });

    db.close();
    bindOutboxSync();
    return true;
  } catch {
    return false;
  }
}

export async function flushOfflineAIOutbox() {
  if (!isOnline()) return [];

  let db;
  try {
    db = await openOutboxDB();
    const tx = db.transaction(OUTBOX_STORE_NAME, "readonly");
    const store = tx.objectStore(OUTBOX_STORE_NAME);

    const items = await new Promise((resolve, reject) => {
      const req = store.getAll();
      req.onsuccess = () => resolve(req.result || []);
      req.onerror = () => reject(req.error);
    });

    const processed = [];

    for (const item of items.slice(0, OUTBOX_LIMIT)) {
      try {
        const result = await askShunelAIFull(item.messages, {
          context: item.context || undefined
        });

        const delTx = db.transaction(OUTBOX_STORE_NAME, "readwrite");
        delTx.objectStore(OUTBOX_STORE_NAME).delete(item.id);
        processed.push({ id: item.id, result });
      } catch (error) {
        if (!isOnline()) break;
      }
    }

    if (processed.length > 0) {
      safeDispatch("shunel:ai-outbox-synced", {
        count: processed.length,
        items: processed
      });
    }

    return processed;
  } catch {
    return [];
  } finally {
    db?.close?.();
  }
}

function bindOutboxSync() {
  if (outboxBound || !isBrowser()) return;
  outboxBound = true;
  window.addEventListener("online", () => {
    flushOfflineAIOutbox();
  });
}

/* =========================================================
   VOZ (WEB SPEECH API · iOS SAFARI COMPATIBLE)
   ========================================================= */

export function listenVoicePrompt({
  lang = "es-ES",
  interimResults = false,
  signal
} = {}) {
  if (!isBrowser()) {
    return Promise.reject(new Error("Entorno sin navegador."));
  }

  const SpeechRecognition =
    window.SpeechRecognition || window.webkitSpeechRecognition;

  if (!SpeechRecognition) {
    return Promise.reject(
      new Error("El dictado por voz no está soportado en este navegador.")
    );
  }

  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(createAbortError());
      return;
    }

    const recognition = new SpeechRecognition();
    recognition.lang = lang;
    recognition.interimResults = interimResults;
    recognition.maxAlternatives = 1;

    let settled = false;

    const cleanup = () => {
      signal?.removeEventListener("abort", onAbort);
    };

    const finish = (error, text) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (error) reject(error);
      else resolve(text);
    };

    const onAbort = () => {
      try {
        recognition.abort();
      } catch {}
      finish(createAbortError());
    };

    recognition.onresult = event => {
      const transcript = cleanText(
        event?.results?.[0]?.[0]?.transcript || "",
        500
      );
      if (!transcript) {
        finish(new Error("No se detectó voz."));
      } else {
        finish(null, transcript);
      }
    };

    recognition.onerror = event => {
      finish(new Error(`Error de micrófono: ${event?.error || "desconocido"}`));
    };

    recognition.onend = () => {
      if (!settled) {
        finish(new Error("El dictado finalizó sin resultado."));
      }
    };

    signal?.addEventListener("abort", onAbort, { once: true });

    try {
      recognition.start();
    } catch (error) {
      finish(error);
    }
  });
}

export function speakAIReply(text, { lang = "es-ES", rate = 1, pitch = 1 } = {}) {
  if (!isBrowser() || !("speechSynthesis" in window)) {
    return false;
  }

  const clean = cleanText(text, 1500);
  if (!clean) return false;

  try {
    window.speechSynthesis.cancel();
    const utterance = new SpeechSynthesisUtterance(clean);
    utterance.lang = lang;
    utterance.rate = rate;
    utterance.pitch = pitch;
    window.speechSynthesis.speak(utterance);
    return true;
  } catch {
    return false;
  }
}

export function stopSpeaking() {
  if (isBrowser() && "speechSynthesis" in window) {
    window.speechSynthesis.cancel();
  }
}

/* =========================================================
   EXTRACTOR DE ENTIDADES MUSICALES Y FEEDBACK
   ========================================================= */

export function extractMusicEntities(text) {
  const source = cleanText(text, 6000);
  if (!source) return { youtubeIds: [], tracks: [] };

  const youtubeIds = new Set();
  const ytRegex =
    /(?:youtube\.com\/watch\?v=|youtu\.be\/)([a-zA-Z0-9_-]{11})/g;
  let ytMatch;
  while ((ytMatch = ytRegex.exec(source)) !== null) {
    youtubeIds.add(ytMatch[1]);
  }

  const tracks = [];
  const trackRegex = /"([^"\n]{2,80})"\s*(?:-|–|—|de|by)\s*([^\n.,;]{2,60})/gi;
  let trackMatch;
  while ((trackMatch = trackRegex.exec(source)) !== null) {
    tracks.push({
      title: trackMatch[1].trim(),
      artist: trackMatch[2].trim()
    });
    if (tracks.length >= 12) break;
  }

  return {
    youtubeIds: Array.from(youtubeIds),
    tracks
  };
}

export function sendAIFeedback({ messageId, rating, comment = "" } = {}) {
  if (!messageId || (rating !== "up" && rating !== "down")) {
    return false;
  }

  const payload = JSON.stringify({
    messageId: cleanText(messageId, 80),
    rating,
    comment: cleanText(comment, 400),
    timestamp: now()
  });

  if (typeof navigator !== "undefined" && typeof navigator.sendBeacon === "function") {
    try {
      const blob = new Blob([payload], { type: "application/json" });
      return navigator.sendBeacon(FEEDBACK_ENDPOINT, blob);
    } catch {
      // Fallback a fetch con keepalive.
    }
  }

  fetch(FEEDBACK_ENDPOINT, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: payload,
    keepalive: true
  }).catch(() => {});

  return true;
}

/* =========================================================
   ATAJOS DE INTENCIÓN PARA SHUNEL
   ========================================================= */

export function askSimilarTracks(track, options = {}) {
  const title = cleanText(track?.title, 160);
  const artist = cleanText(track?.artist, 120);
  const prompt = artist
    ? `Recomiéndame 5 canciones similares a "${title}" de ${artist}.`
    : `Recomiéndame 5 canciones similares a "${title}".`;

  return askShunelAIFull(prompt, {
    useCache: true,
    ...options,
    context: buildShunelContext({ track, ...options.context })
  });
}

export function askTrackInsights(track, options = {}) {
  const title = cleanText(track?.title, 160);
  const artist = cleanText(track?.artist, 120);
  const prompt = artist
    ? `Cuéntame datos breves y curiosidades sobre "${title}" de ${artist}.`
    : `Cuéntame datos breves y curiosidades sobre "${title}".`;

  return askShunelAIFull(prompt, {
    useCache: true,
    ...options,
    context: buildShunelContext({ track, ...options.context })
  });
}

export function askPlaylistByMood(mood, options = {}) {
  const cleanMood = cleanText(mood, 100);
  const prompt = `Arma una lista de 8 canciones para un ambiente ${cleanMood}.`;

  return askShunelAIFull(prompt, {
    ...options,
    context: buildShunelContext({
      extra: { mood: cleanMood },
      ...options.context
    })
  });
}

/* =========================================================
   MÉTRICAS Y DIAGNÓSTICO
   ========================================================= */

export function getAIMetrics() {
  return {
    version: VERSION,
    ...metrics,
    averageDurationMs: Math.round(metrics.averageDurationMs),
    cacheSize: responseCache.size,
    inflightCount: inflightRequests.size,
    registeredTools: Array.from(clientTools.keys()),
    circuitOpen: circuitState.blockedUntil > now()
  };
}

export function resetAIMetrics() {
  metrics.requests = 0;
  metrics.streamRequests = 0;
  metrics.successful = 0;
  metrics.failed = 0;
  metrics.cancelled = 0;
  metrics.cacheHits = 0;
  metrics.retries = 0;
  metrics.rateLimited = 0;
  metrics.toolsExecuted = 0;
  metrics.actionsDispatched = 0;
  metrics.lastDurationMs = 0;
  metrics.averageDurationMs = 0;
}