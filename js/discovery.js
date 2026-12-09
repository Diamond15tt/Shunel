/* =========================================================================
   SHUNEL — DISCOVERY ENGINE 3.0
   Smart Mood Rotation · In-Flight Coalescing · Session Cache (TTL)
   Junk Filtering · Artist Diversity Ranking · Context Discovery
   100% compatible con discoverTracks() y discoverByMood() sin tocar otros archivos.
   ========================================================================= */

const SEARCH_ENDPOINT = "/api/search";
const CACHE_KEY = "shunel_discovery_cache_v3";
const CACHE_TTL_MS = 10 * 60 * 1000; // 10 minutos
const REQUEST_TIMEOUT_MS = 12000;

const JUNK_PATTERNS = [
  /\b(1\s*hora|2\s*horas|3\s*horas|1\s*hour|full\s*album|megamix|enganchado)\b/i,
  /\b(reacci[oó]n|reaction|tutorial|como\s*tocar|karaoke|instrumental\s*cover)\b/i,
  /\b(nightcore|8d\s*audio|slowed\s*\+?\s*reverb|sped\s*up)\b/i,
  /\b(podcast|entrevista|interview|documental|en\s*vivo\s*completo)\b/i
];

const MOOD_POOLS = Object.freeze({
  energia: [
    "música energética canciones populares",
    "hits urbanos reggaeton pop energía",
    "top música para entrenar cardio",
    "éxitos latinos ritmo rápido"
  ],
  tranquilo: [
    "música tranquila chill",
    "lofi chill indie acústico relajante",
    "música suave para descansar noche",
    "r&b chill soul español inglés"
  ],
  fiesta: [
    "música para fiesta hits",
    "reggaeton fiesta perreo clásicos nuevos",
    "música bailable latina pop electrónica",
    "top hits discoteca fin de semana"
  ],
  romantico: [
    "música romántica canciones",
    "baladas pop latino amor",
    "canciones románticas actuales",
    "r&b romántico español"
  ],
  enfoque: [
    "música instrumental para concentrarse",
    "lofi beats estudiar concentración",
    "piano ambiental synthwave enfoque",
    "deep focus instrumental music"
  ]
});

const MOOD_ALIASES = Object.freeze({
  energy: "energia",
  workout: "energia",
  chill: "tranquilo",
  relax: "tranquilo",
  party: "fiesta",
  romance: "romantico",
  amor: "romantico",
  focus: "enfoque",
  study: "enfoque",
  concentracion: "enfoque"
});

const memoryCache = new Map();
const inFlight = new Map();
const moodCursor = new Map();

/* =========================================================================
   01. UTILIDADES
   ========================================================================= */

function normalizeText(value) {
  return String(value || "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[\[\(].*?[\]\)]/g, " ")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function getArtistName(track) {
  return String(track?.artist || track?.channel || track?.channelTitle || "")
    .replace(/\s*-\s*Topic$/i, "")
    .trim();
}

function isCleanTrack(track, query) {
  if (!track || typeof track !== "object") return false;
  const id = track.videoId || track.id;
  if (!id || typeof id !== "string") return false;

  const title = String(track.title || track.name || "");
  if (!title.trim()) return false;

  const qNorm = normalizeText(query);
  // Si el usuario buscó explícitamente karaoke/mix/slowed, no lo filtramos
  for (const re of JUNK_PATTERNS) {
    if (re.test(title) && !re.test(qNorm)) return false;
  }
  return true;
}

function deduplicateTracks(tracks) {
  const seenIds = new Set();
  const seenSignatures = new Set();
  const out = [];

  for (const track of tracks) {
    const id = track.videoId || track.id;
    const sig = `${normalizeText(getArtistName(track))}::${normalizeText(track.title || track.name)}`;
    if (seenIds.has(id) || (sig !== "::" && seenSignatures.has(sig))) continue;
    seenIds.add(id);
    if (sig !== "::") seenSignatures.add(sig);
    out.push({
      ...track,
      videoId: id,
      artist: getArtistName(track) || "Shunel"
    });
  }
  return out;
}

/**
 * Distribuye artistas para no repetir el mismo artista 4 veces seguidas en el top.
 */
function diversifyTracks(tracks, limit = 25) {
  if (tracks.length <= 2) return tracks.slice(0, limit);
  const primary = [];
  const deferred = [];
  const artistCount = new Map();

  for (const track of tracks) {
    const key = normalizeText(getArtistName(track)) || track.videoId;
    const count = artistCount.get(key) || 0;
    if (count < 1) {
      primary.push(track);
      artistCount.set(key, count + 1);
    } else {
      deferred.push(track);
    }
  }
  return [...primary, ...deferred].slice(0, limit);
}

/* =========================================================================
   02. CACHÉ (MEMORIA + SESSION STORAGE)
   ========================================================================= */

function readCache(key) {
  const now = Date.now();
  const mem = memoryCache.get(key);
  if (mem && now - mem.at < CACHE_TTL_MS) return mem.tracks;

  try {
    const store = JSON.parse(sessionStorage.getItem(CACHE_KEY) || "{}");
    const entry = store?.[key];
    if (entry && Array.isArray(entry.tracks) && now - entry.at < CACHE_TTL_MS) {
      memoryCache.set(key, entry);
      return entry.tracks;
    }
  } catch {}
  return null;
}

function writeCache(key, tracks) {
  const entry = { at: Date.now(), tracks };
  if (memoryCache.size > 40) memoryCache.clear();
  memoryCache.set(key, entry);

  try {
    const store = JSON.parse(sessionStorage.getItem(CACHE_KEY) || "{}") || {};
    const keys = Object.keys(store);
    if (keys.length > 20) delete store[keys[0]];
    store[key] = entry;
    sessionStorage.setItem(CACHE_KEY, JSON.stringify(store));
  } catch {}
}

export function clearDiscoveryCache() {
  memoryCache.clear();
  try {
    sessionStorage.removeItem(CACHE_KEY);
  } catch {}
}

/* =========================================================================
   03. FETCH CON TIMEOUT, RETRY Y COALESCING
   ========================================================================= */

async function fetchSearchOnce(query, signal, maxResults = 20) {
  const params = new URLSearchParams({ q: query });
  if (maxResults) params.set("maxResults", String(maxResults));

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(new Error("Tiempo de espera agotado.")), REQUEST_TIMEOUT_MS);

  const onExternalAbort = () => controller.abort(signal?.reason);
  if (signal) {
    if (signal.aborted) {
      clearTimeout(timeout);
      throw new DOMException("Aborted", "AbortError");
    }
    signal.addEventListener("abort", onExternalAbort, { once: true });
  }

  try {
    const response = await fetch(`${SEARCH_ENDPOINT}?${params}`, {
      signal: controller.signal,
      headers: { Accept: "application/json" }
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      const err = new Error(data.error || "No se pudo completar el descubrimiento.");
      err.status = response.status;
      throw err;
    }
    return Array.isArray(data.tracks) ? data.tracks : Array.isArray(data.items) ? data.items : [];
  } finally {
    clearTimeout(timeout);
    signal?.removeEventListener("abort", onExternalAbort);
  }
}

async function fetchWithRetry(query, options = {}) {
  const maxRetries = options.retries ?? 1;
  let lastError;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      return await fetchSearchOnce(query, options.signal, options.maxResults || 20);
    } catch (error) {
      lastError = error;
      if (error?.name === "AbortError" || options.signal?.aborted) throw error;
      const retryable = !error?.status || error.status >= 500;
      if (!retryable || attempt >= maxRetries) throw error;
      await new Promise(r => setTimeout(r, 450 * (attempt + 1)));
    }
  }
  throw lastError;
}

/* =========================================================================
   04. API PRINCIPAL (100% COMPATIBLE)
   ========================================================================= */

export async function discoverTracks(query, options = {}) {
  const value = String(query || "").trim().slice(0, 150);
  if (!value) return [];

  const cacheKey = normalizeText(value);
  const forceRefresh = Boolean(options.refresh || options.force);

  if (!forceRefresh) {
    const cached = readCache(cacheKey);
    if (cached) {
      const result = diversifyTracks(cached, options.limit || 25);
      document.dispatchEvent(
        new CustomEvent("shunel:discovery-results", {
          detail: { query: value, tracks: result, cached: true }
        })
      );
      return result;
    }
  }

  if (inFlight.has(cacheKey) && !options.signal) {
    return inFlight.get(cacheKey);
  }

  const job = (async () => {
    const rawTracks = await fetchWithRetry(value, options);
    const excludeSet = new Set(Array.isArray(options.exclude) ? options.exclude : []);

    const cleaned = deduplicateTracks(rawTracks)
      .filter(track => isCleanTrack(track, value) && !excludeSet.has(track.videoId));

    const finalTracks = diversifyTracks(cleaned, options.limit || 25);
    if (finalTracks.length) writeCache(cacheKey, cleaned);

    document.dispatchEvent(
      new CustomEvent("shunel:discovery-results", {
        detail: { query: value, tracks: finalTracks, cached: false }
      })
    );
    return finalTracks;
  })();

  inFlight.set(cacheKey, job);
  try {
    return await job;
  } finally {
    inFlight.delete(cacheKey);
  }
}

export async function discoverByMood(mood, options = {}) {
  const rawKey = String(mood || "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .trim();

  const resolvedKey = Object.hasOwn(MOOD_POOLS, rawKey)
    ? rawKey
    : MOOD_ALIASES[rawKey];

  if (!resolvedKey || !Object.hasOwn(MOOD_POOLS, resolvedKey)) {
    throw new TypeError("Estado de ánimo no reconocido.");
  }

  const pool = MOOD_POOLS[resolvedKey];
  const cursor = moodCursor.get(resolvedKey) || 0;
  const query = pool[cursor % pool.length];
  moodCursor.set(resolvedKey, cursor + 1);

  return discoverTracks(query, options);
}

/* =========================================================================
   05. DESCUBRIMIENTO CONTEXTUAL Y REGIONAL (EXTRAS)
   ========================================================================= */

export function getAvailableMoods() {
  return Object.keys(MOOD_POOLS);
}

export async function discoverByContext(context = {}, options = {}) {
  const hour = Number.isInteger(context.hour) ? context.hour : new Date().getHours();
  if (context.artist) {
    return discoverTracks(`${String(context.artist).trim()} canciones populares`, options);
  }
  if (hour >= 5 && hour < 12) return discoverByMood("enfoque", options);
  if (hour >= 12 && hour < 18) return discoverByMood("energia", options);
  if (hour >= 18 && hour < 22) return discoverByMood("fiesta", options);
  return discoverByMood("tranquilo", options);
}

export async function discoverCostaRica(options = {}) {
  return discoverTracks("top música costa rica hits actuales", options);
}