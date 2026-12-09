/* =========================================================
   SHUNEL — RECOMMENDATION ENGINE 4.0
   Music Intelligence · Smart Radio · Adaptive Ranking

   Compatible:
   - iOS Safari / PWA
   - Vercel API: /api/recommend
   - Existing player and queue integrations

   Public exports conservados:
   - getRecommendations()
   - resolveRecommendation()
   - startArtistRadio()
   - clearRecommendationCache()
   - clearResolutionCache()
   - clearRecommendationState()
   - getRecommendationStatus()

   Nuevas exportaciones de aprendizaje adaptativo:
   - recordListen()
   - recordSkip()
   - getListeningProfile()
   - resetListeningProfile()
========================================================= */

const ENDPOINT = "/api/recommend";

const CACHE_KEY = "shunel_recs_v4";
const RESOLVE_KEY = "shunel_resolve_v2";
const BREAKER_KEY = "shunel_recs_breaker_v2";
const PROFILE_KEY = "shunel_listen_profile_v1";

const TTL_RECS = 30 * 60 * 1000;
const TTL_EMPTY = 5 * 60 * 1000;
const TTL_RESOLVE = 7 * 24 * 3600 * 1000;
const TTL_MISS = 60 * 60 * 1000;

const TIMEOUT_MS = 9000;
const MAX_RETRIES = 1;

const MAX_MEMORY = 60;
const MAX_RECOMMENDATIONS = 20;
const MAX_RESOLVE_ENTRIES = 400;
const MAX_PROFILE_ARTISTS = 80;
const MAX_PROFILE_GENRES = 40;

const BREAKER_THRESHOLD = 3;
const BREAKER_DURATION = 2 * 60 * 1000;

const memory = new Map();
const inflight = new Map();
const resolving = new Map();
const sessionSkips = new Map();

let failures = 0;
let profileMemory = null;

/* =========================================================
   1. CLÚSTERES DE GÉNERO Y DETECCIÓN DE RUIDO
========================================================= */

const GENRE_CLUSTERS = Object.freeze({
  urbano_latino: [
    "reggaeton",
    "urbano",
    "urbano latino",
    "latin trap",
    "trap latino",
    "dembow",
    "perreo",
    "latin hip hop",
    "mambo",
    "neoperreo"
  ],
  latin_pop_regional: [
    "latin pop",
    "pop latino",
    "corridos",
    "corridos tumbados",
    "regional mexicano",
    "banda",
    "norteno",
    "sierra",
    "bachata",
    "salsa",
    "cumbia",
    "merengue",
    "latin"
  ],
  hiphop_rnb: [
    "hip hop",
    "rap",
    "trap",
    "r&b",
    "rnb",
    "drill",
    "boom bap",
    "afrobeats"
  ],
  pop_mainstream: [
    "pop",
    "synth pop",
    "dance pop",
    "teen pop",
    "electropop",
    "country pop"
  ],
  rock_indie: [
    "rock",
    "indie",
    "alternative",
    "punk",
    "metal",
    "grunge",
    "rock en espanol"
  ],
  electronic: [
    "electronic",
    "edm",
    "house",
    "techno",
    "trance",
    "dubstep",
    "ambient",
    "lo-fi",
    "lofi"
  ]
});

const SPANISH_HINTS_RE =
  /[áéíóúñü¿¡]|\b(?:la|el|los|las|de|del|que|con|para|por|una|uno|mi|tu|su|sin|como|cuando|donde|noche|amor|corazon|vida|solo|siempre|ahora|quiero|eres|tengo|baila|perreo|bebé|bebe|mami|papi|ella|hoy|ayer|hasta|otra|vez)\b/i;

const NOISE_VERSION_RE =
  /\b(?:karaoke|instrumental|8d\s*audio|nightcore|slowed|reverb|sped\s*up|tutorial|guitar\s*lesson|piano\s*cover|cover\s*by|reaction|parodia|parody|ringtone|acapella|remix\s*tiktok)\b/i;

/* =========================================================
   2. UTILITIES
========================================================= */

function abortError() {
  try {
    return new DOMException("Aborted", "AbortError");
  } catch {
    const error = new Error("Aborted");
    error.name = "AbortError";
    return error;
  }
}

function isAbort(error) {
  return error?.name === "AbortError";
}

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function validVideoId(value) {
  return /^[\w-]{11}$/.test(String(value || "").trim());
}

function getStorage(type) {
  try {
    if (typeof window === "undefined") return null;
    return type === "local" ? window.localStorage : window.sessionStorage;
  } catch {
    return null;
  }
}

function normalizeText(value) {
  return String(value ?? "")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/\b(feat|ft|featuring)\b.*$/i, "")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

function normalizeVersion(value) {
  return String(value || "")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[()[\]]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function extractArtists(value) {
  const raw =
    typeof value === "string"
      ? value
      : value?.artist || value?.channelTitle || value?.channel || "";

  if (!raw) return [];

  const parts = String(raw)
    .split(
      /\s*(?:,|&|\+|\/|\bx\b|\bfeat\.?\b|\bft\.?\b|\bfeaturing\b|\bwith\b|\by\b)\s*/i
    )
    .map(part =>
      normalizeText(part)
        .replace(/\b(?:official|topic|vevo|music|records?|tv|channel)\b/g, "")
        .replace(/\s+/g, " ")
        .trim()
    )
    .filter(Boolean);

  return Array.from(new Set(parts));
}

function artistIdentity(track) {
  const list = extractArtists(track);
  return list[0] || "";
}

function trackIdentity(track) {
  const artist = artistIdentity(track);
  const title = normalizeVersion(track?.title);
  return `${artist}|${title}`;
}

function isValidString(value, max = 300) {
  return (
    typeof value === "string" &&
    value.trim().length > 0 &&
    value.length <= max
  );
}

function detectLanguageHint(track) {
  const sample = `${track?.title || ""} ${track?.artist || ""}`;
  if (SPANISH_HINTS_RE.test(sample)) return "es";
  return "other";
}

function inferClusters(genres = [], track = null) {
  const normalizedGenres = genres.map(g => normalizeText(g)).filter(Boolean);
  const clusters = new Set();

  for (const genre of normalizedGenres) {
    for (const [cluster, keywords] of Object.entries(GENRE_CLUSTERS)) {
      if (keywords.some(kw => genre.includes(kw) || kw.includes(genre))) {
        clusters.add(cluster);
      }
    }
  }

  if (clusters.size === 0 && track) {
    const text = `${track.title || ""} ${track.artist || ""}`.toLowerCase();
    for (const [cluster, keywords] of Object.entries(GENRE_CLUSTERS)) {
      if (keywords.some(kw => text.includes(kw))) {
        clusters.add(cluster);
      }
    }
  }

  return clusters;
}

/* =========================================================
   3. STORAGE
========================================================= */

function readStore(storage, key) {
  if (!storage) return {};

  try {
    const value = JSON.parse(storage.getItem(key) || "null");
    return isObject(value) ? value : {};
  } catch {
    return {};
  }
}

function writeStore(storage, key, value, max = MAX_MEMORY) {
  if (!storage || !isObject(value)) return false;

  try {
    const now = Date.now();
    const entries = Object.entries(value)
      .filter(([, item]) => isObject(item) && Number(item.exp) > now)
      .sort(
        (a, b) =>
          Number(b[1].lastUsed || b[1].exp) -
          Number(a[1].lastUsed || a[1].exp)
      )
      .slice(0, max);

    storage.setItem(key, JSON.stringify(Object.fromEntries(entries)));
    return true;
  } catch {
    return false;
  }
}

function updateStoredEntry(storage, key, store, entry, max = MAX_MEMORY) {
  if (!storage) return;

  store[key] = {
    ...entry,
    lastUsed: Date.now()
  };

  writeStore(storage, key, store, max);
}

/* =========================================================
   4. PERFIL ADAPTATIVO DE ESCUCHA
========================================================= */

function createEmptyProfile() {
  return {
    artists: {},
    genres: {},
    languages: { es: 0, other: 0 },
    totalListens: 0,
    updatedAt: Date.now()
  };
}

function loadProfile() {
  if (profileMemory) return profileMemory;

  const storage = getStorage("local");
  if (!storage) {
    profileMemory = createEmptyProfile();
    return profileMemory;
  }

  try {
    const raw = JSON.parse(storage.getItem(PROFILE_KEY) || "null");
    if (isObject(raw)) {
      profileMemory = {
        artists: isObject(raw.artists) ? raw.artists : {},
        genres: isObject(raw.genres) ? raw.genres : {},
        languages: isObject(raw.languages)
          ? raw.languages
          : { es: 0, other: 0 },
        totalListens: Number(raw.totalListens) || 0,
        updatedAt: Number(raw.updatedAt) || Date.now()
      };
      return profileMemory;
    }
  } catch {}

  profileMemory = createEmptyProfile();
  return profileMemory;
}

function saveProfile() {
  const storage = getStorage("local");
  if (!storage || !profileMemory) return;

  try {
    const trimMap = (obj, limit) =>
      Object.fromEntries(
        Object.entries(obj)
          .sort((a, b) => (b[1]?.score || 0) - (a[1]?.score || 0))
          .slice(0, limit)
      );

    profileMemory.artists = trimMap(
      profileMemory.artists,
      MAX_PROFILE_ARTISTS
    );
    profileMemory.genres = trimMap(profileMemory.genres, MAX_PROFILE_GENRES);
    profileMemory.updatedAt = Date.now();

    storage.setItem(PROFILE_KEY, JSON.stringify(profileMemory));
  } catch {}
}

export function recordListen(track, completionRatio = 1) {
  if (!isObject(track)) return;

  const profile = loadProfile();
  const weight = clamp(Number(completionRatio) || 1, 0.2, 1.5);
  const artists = extractArtists(track);

  for (const artist of artists) {
    const current = profile.artists[artist] || { score: 0, count: 0 };
    profile.artists[artist] = {
      score: clamp(current.score + 2 * weight, -20, 100),
      count: current.count + 1,
      lastSeen: Date.now()
    };
  }

  if (Array.isArray(track.genres)) {
    for (const rawGenre of track.genres) {
      const genre = normalizeText(rawGenre);
      if (!genre) continue;
      const current = profile.genres[genre] || { score: 0, count: 0 };
      profile.genres[genre] = {
        score: clamp(current.score + 2 * weight, -20, 100),
        count: current.count + 1
      };
    }
  }

  const lang = detectLanguageHint(track);
  profile.languages[lang] = (profile.languages[lang] || 0) + weight;
  profile.totalListens += 1;

  saveProfile();
}

export function recordSkip(track, progressRatio = 0) {
  if (!isObject(track)) return;

  const profile = loadProfile();
  const penalty = progressRatio < 0.15 ? 3 : 1.5;

  for (const artist of extractArtists(track)) {
    const current = profile.artists[artist] || { score: 0, count: 0 };
    profile.artists[artist] = {
      ...current,
      score: clamp(current.score - penalty, -25, 100),
      lastSeen: Date.now()
    };

    sessionSkips.set(artist, (sessionSkips.get(artist) || 0) + 1);
  }

  if (Array.isArray(track.genres)) {
    for (const rawGenre of track.genres) {
      const genre = normalizeText(rawGenre);
      if (!genre) continue;
      const current = profile.genres[genre] || { score: 0, count: 0 };
      profile.genres[genre] = {
        ...current,
        score: clamp(current.score - penalty * 0.8, -25, 100)
      };
    }
  }

  saveProfile();
}

export function getListeningProfile() {
  const profile = loadProfile();
  const topArtists = Object.entries(profile.artists)
    .filter(([, v]) => v.score > 0)
    .sort((a, b) => b[1].score - a[1].score)
    .slice(0, 12)
    .map(([name]) => name);

  const topGenres = Object.entries(profile.genres)
    .filter(([, v]) => v.score > 0)
    .sort((a, b) => b[1].score - a[1].score)
    .slice(0, 10)
    .map(([name]) => name);

  return {
    topArtists,
    topGenres,
    languages: { ...profile.languages },
    totalListens: profile.totalListens
  };
}

export function resetListeningProfile() {
  profileMemory = createEmptyProfile();
  sessionSkips.clear();
  const storage = getStorage("local");
  try {
    storage?.removeItem(PROFILE_KEY);
  } catch {}
}

/* =========================================================
   5. SMART CACHE
========================================================= */

function touchMemory(key, entry) {
  memory.delete(key);
  memory.set(key, {
    ...entry,
    lastUsed: Date.now()
  });

  while (memory.size > MAX_MEMORY) {
    memory.delete(memory.keys().next().value);
  }
}

function cacheGet(key) {
  const now = Date.now();
  const hit = memory.get(key);

  if (hit) {
    if (hit.exp > now && Array.isArray(hit.tracks)) {
      touchMemory(key, hit);
      return hit;
    }
    memory.delete(key);
  }

  const storage = getStorage("session");
  const store = readStore(storage, CACHE_KEY);
  const entry = store[key];

  if (
    !isObject(entry) ||
    Number(entry.exp) <= now ||
    !Array.isArray(entry.tracks)
  ) {
    return null;
  }

  touchMemory(key, entry);
  updateStoredEntry(storage, CACHE_KEY, store, entry, MAX_MEMORY);

  return entry;
}

function cacheSet(key, tracks, degraded = false) {
  const entry = {
    exp: Date.now() + (tracks.length ? TTL_RECS : TTL_EMPTY),
    tracks,
    degraded: Boolean(degraded),
    lastUsed: Date.now()
  };

  touchMemory(key, entry);

  const storage = getStorage("session");
  if (!storage) return;

  const store = readStore(storage, CACHE_KEY);
  store[key] = entry;
  writeStore(storage, CACHE_KEY, store, MAX_MEMORY);
}

function cacheClear() {
  memory.clear();
  const storage = getStorage("session");
  try {
    storage?.removeItem(CACHE_KEY);
  } catch {}
}

/* =========================================================
   6. CIRCUIT BREAKER
========================================================= */

function breakerOpen() {
  const storage = getStorage("session");
  if (!storage) return false;

  try {
    const until = Number(storage.getItem(BREAKER_KEY)) || 0;
    if (until <= Date.now()) {
      storage.removeItem(BREAKER_KEY);
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

function openBreaker(ms = BREAKER_DURATION) {
  const storage = getStorage("session");
  try {
    storage?.setItem(BREAKER_KEY, String(Date.now() + ms));
  } catch {}
}

function resetBreaker() {
  failures = 0;
  const storage = getStorage("session");
  try {
    storage?.removeItem(BREAKER_KEY);
  } catch {}
}

function recordFailure(error) {
  if (isAbort(error)) return;

  failures += 1;
  if (failures >= BREAKER_THRESHOLD) {
    failures = 0;
    openBreaker();
  }
}

/* =========================================================
   7. CANCELLATION
========================================================= */

function withSignal(promise, signal) {
  if (!signal) return promise;

  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(abortError());
      return;
    }

    let settled = false;

    const cleanup = () => {
      signal.removeEventListener("abort", onAbort);
    };

    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(abortError());
    };

    signal.addEventListener("abort", onAbort, { once: true });

    promise.then(
      value => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(value);
      },
      error => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(error);
      }
    );
  });
}

function delay(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortError());
      return;
    }

    let timer;
    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    };

    const onAbort = () => {
      cleanup();
      reject(abortError());
    };

    signal?.addEventListener("abort", onAbort, { once: true });

    timer = setTimeout(() => {
      cleanup();
      resolve();
    }, ms);
  });
}

/* =========================================================
   8. TRACK NORMALIZATION
========================================================= */

function seedFrom(track) {
  if (!isObject(track)) return null;

  const videoId = [track.videoId, track.id].find(validVideoId) || "";
  const title = String(track.title || track.name || "").trim();
  const artist = String(
    track.artist || track.channelTitle || track.channel || ""
  ).trim();

  if (!videoId && !title && !artist) return null;

  const genres = Array.isArray(track.genres)
    ? track.genres.filter(g => typeof g === "string").slice(0, 15)
    : [];

  return {
    videoId,
    title,
    artist,
    artists: extractArtists({ artist }),
    genres,
    clusters: inferClusters(genres, { title, artist }),
    language: detectLanguageHint({ title, artist }),
    durationSeconds: Number.isFinite(Number(track.durationSeconds))
      ? Number(track.durationSeconds)
      : 0,
    key: videoId || `${normalizeText(artist)}|${normalizeText(title)}`
  };
}

function normalizeRec(item) {
  if (!isObject(item)) return null;

  const rawId = [item.videoId, item.id].find(validVideoId) || "";
  const title = String(item.title || "").trim();
  const artist = String(
    item.artist || item.channelTitle || item.channel || ""
  ).trim();

  if (!title || title.length > 300) return null;

  const needsResolve = !rawId;
  if (needsResolve && !artist) return null;

  const result = {
    videoId: rawId,
    id: rawId,
    title,
    artist,
    channel: String(item.channel || item.channelTitle || artist),
    channelTitle: String(item.channelTitle || item.channel || artist),
    thumbnail: String(item.thumbnail || ""),
    duration: item.duration || undefined,
    source: needsResolve ? "catalog" : "youtube",
    needsResolve,
    searchQuery: needsResolve
      ? String(item.searchQuery || `${artist} ${title}`)
      : undefined,
    sources: Array.isArray(item.sources) ? item.sources.slice(0, 10) : []
  };

  if (Array.isArray(item.genres)) {
    result.genres = item.genres
      .filter(value => typeof value === "string")
      .slice(0, 15);
  }

  if (Number.isFinite(Number(item.popularity))) {
    result.popularity = clamp(Number(item.popularity), 0, 100);
  }

  if (Number.isFinite(Number(item.durationSeconds))) {
    result.durationSeconds = Math.max(0, Number(item.durationSeconds));
  }

  if (typeof item.isOfficial === "boolean") {
    result.isOfficial = item.isOfficial;
  }

  if (typeof item.explicit === "boolean") {
    result.explicit = item.explicit;
  }

  if (typeof item.reason === "string") {
    result.reason = item.reason.slice(0, 180);
  }

  if (Number.isFinite(Number(item.score))) {
    result.score = Number(item.score);
  }

  return result;
}

/* =========================================================
   9. DEDUPLICATION
========================================================= */

function dedupe(list) {
  const ids = new Set();
  const names = new Set();
  const output = [];

  for (const item of list) {
    if (!item) continue;

    const id = item.videoId || "";
    const nameKey = trackIdentity(item);

    if (id && ids.has(id)) continue;
    if (nameKey !== "|" && names.has(nameKey)) continue;

    if (id) ids.add(id);
    if (nameKey !== "|") names.add(nameKey);

    output.push(item);
  }

  return output;
}

/* =========================================================
   10. API REQUESTS
========================================================= */

async function requestOnce(payload, signal) {
  const response = await fetch(ENDPOINT, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json"
    },
    body: JSON.stringify(payload),
    signal,
    cache: "no-store"
  });

  let data;
  try {
    data = await response.json();
  } catch {
    return {
      ok: false,
      status: response.status,
      data: null,
      parseError: true
    };
  }

  if (!isObject(data)) {
    return {
      ok: false,
      status: response.status,
      data: null,
      parseError: true
    };
  }

  return {
    ok: response.ok,
    status: response.status,
    data,
    parseError: false
  };
}

async function requestWithRetry(payload, options = {}) {
  const { signal } = options;

  if (typeof navigator !== "undefined" && navigator.onLine === false) {
    throw new Error("Sin conexión. Revisa tu internet.");
  }

  if (signal?.aborted) throw abortError();

  const controller = new AbortController();
  let timedOut = false;

  const onExternalAbort = () => controller.abort();
  signal?.addEventListener("abort", onExternalAbort, { once: true });

  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, TIMEOUT_MS);

  let lastResult = null;
  let lastError = null;

  try {
    for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
      if (signal?.aborted) throw abortError();

      try {
        const result = await requestOnce(payload, controller.signal);
        lastResult = result;

        if (result.ok) return result;

        const retryable =
          result.parseError ||
          result.status === 429 ||
          result.status >= 500;

        if (!retryable) return result;
        if (attempt >= MAX_RETRIES) break;
      } catch (error) {
        if (signal?.aborted) throw abortError();
        if (timedOut) {
          throw new Error("Las recomendaciones tardaron demasiado.");
        }
        if (isAbort(error)) throw error;

        lastError = error;
        if (attempt >= MAX_RETRIES) break;
      }

      await delay(350 + Math.random() * 250, controller.signal);
    }

    if (timedOut) {
      throw new Error("Las recomendaciones tardaron demasiado.");
    }

    if (lastError && !lastResult) {
      throw lastError;
    }

    return lastResult || { ok: false, status: 0, data: null };
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onExternalAbort);
  }
}

/* =========================================================
   11. RECOMMENDATION PROVIDER
========================================================= */

async function fetchRecommendations(seed, lazy, options = {}) {
  const profile = getListeningProfile();

  let result;
  try {
    result = await requestWithRetry({
      videoId: seed.videoId || undefined,
      title: seed.title,
      artist: seed.artist,
      genres: seed.genres?.length ? seed.genres : undefined,
      language: seed.language,
      topArtists: profile.topArtists.slice(0, 6),
      topGenres: profile.topGenres.slice(0, 6),
      exclude: getExcludedIds(options.exclude).size
        ? Array.from(getExcludedIds(options.exclude)).slice(0, 25)
        : undefined,
      limit: MAX_RECOMMENDATIONS,
      lazy: Boolean(lazy)
    });
  } catch (error) {
    recordFailure(error);
    throw error;
  }

  if (!result?.ok) {
    const status = Number(result?.status || 0);
    if (
      status === 429 ||
      status >= 500 ||
      status === 0 ||
      result?.parseError
    ) {
      recordFailure(new Error(`HTTP ${status || "network"}`));
    }

    const message = result?.data?.error;
    throw new Error(
      typeof message === "string"
        ? message.slice(0, 250)
        : "No se pudieron cargar las recomendaciones."
    );
  }

  resetBreaker();

  const raw = Array.isArray(result.data.tracks) ? result.data.tracks : [];
  const tracks = dedupe(raw.map(normalizeRec).filter(Boolean));
  const degraded = Boolean(result.data.degraded);

  if (degraded && !tracks.length) {
    openBreaker(5 * 60 * 1000);
  }

  return { tracks, degraded };
}

/* =========================================================
   12. EXCLUSIONS AND HISTORY
========================================================= */

function getExcludedIds(items) {
  const ids = new Set();

  for (const item of items || []) {
    if (typeof item === "string") {
      if (validVideoId(item)) ids.add(item);
      continue;
    }

    const id = item?.videoId || item?.id;
    if (validVideoId(id)) ids.add(id);
  }

  return ids;
}

function getExcludedNames(items) {
  return new Set(
    (items || [])
      .map(item =>
        typeof item === "string" ? normalizeText(item) : trackIdentity(item)
      )
      .filter(Boolean)
  );
}

function isExcluded(track, options) {
  const ids = getExcludedIds(options.exclude);
  if (track.videoId && ids.has(track.videoId)) return true;

  const historyIds = getExcludedIds(options.history);
  if (track.videoId && historyIds.has(track.videoId)) return true;

  const blockedArtists = new Set(
    (options.blockedArtists || []).map(artistIdentity).filter(Boolean)
  );
  const trackArtists = extractArtists(track);
  if (trackArtists.some(a => blockedArtists.has(a))) return true;

  const blockedNames = getExcludedNames(options.excludeTracks);
  if (blockedNames.has(trackIdentity(track))) return true;

  return false;
}

/* =========================================================
   13. ADAPTIVE MUSIC RANKING (AFINIDAD REAL)
========================================================= */

function computeAffinity(track, seed, options = {}) {
  const profile = loadProfile();
  const trackArtists = extractArtists(track);
  const seedArtists = seed.artists || extractArtists(seed);

  const primaryArtistMatch =
    trackArtists.length > 0 &&
    seedArtists.length > 0 &&
    trackArtists[0] === seedArtists[0];

  const collabMatch =
    !primaryArtistMatch &&
    trackArtists.some(a => seedArtists.includes(a));

  const trackGenres = (track.genres || []).map(normalizeText).filter(Boolean);
  const seedGenres = (seed.genres || []).map(normalizeText).filter(Boolean);
  const trackClusters = inferClusters(trackGenres, track);
  const seedClusters = seed.clusters || new Set();

  let exactGenreMatches = 0;
  for (const g of trackGenres) {
    if (seedGenres.includes(g)) exactGenreMatches++;
  }

  let clusterMatches = 0;
  for (const c of trackClusters) {
    if (seedClusters.has(c)) clusterMatches++;
  }

  const genreMismatch =
    seedClusters.size > 0 &&
    trackClusters.size > 0 &&
    clusterMatches === 0 &&
    !primaryArtistMatch &&
    !collabMatch;

  let profileArtistScore = 0;
  for (const a of trackArtists) {
    const entry = profile.artists[a];
    if (entry) profileArtistScore += entry.score;
  }

  let profileGenreScore = 0;
  for (const g of trackGenres) {
    const entry = profile.genres[g];
    if (entry) profileGenreScore += entry.score;
  }

  const trackLang = detectLanguageHint(track);
  const seedLang = seed.language || detectLanguageHint(seed);
  const sameLanguage = trackLang === seedLang;

  return {
    primaryArtistMatch,
    collabMatch,
    exactGenreMatches,
    clusterMatches,
    genreMismatch,
    profileArtistScore,
    profileGenreScore,
    sameLanguage,
    trackLang,
    seedLang
  };
}

function getRecommendationScore(track, seed, options = {}) {
  let score = Number(track.score) || 0;
  const affinity = computeAffinity(track, seed, options);
  const trackArtists = extractArtists(track);

  const preferred = new Set(
    (options.preferredArtists || []).map(artistIdentity).filter(Boolean)
  );
  const favorites = new Set(
    (options.favoriteArtists || []).map(artistIdentity).filter(Boolean)
  );
  const followed = new Set(
    (options.followedArtists || []).map(artistIdentity).filter(Boolean)
  );

  // 1. Afinidad de artista y colaboradores
  if (affinity.primaryArtistMatch) {
    score += 36;
  } else if (affinity.collabMatch) {
    score += 28;
  }

  if (trackArtists.some(a => favorites.has(a))) score += 30;
  if (trackArtists.some(a => preferred.has(a))) score += 20;
  if (trackArtists.some(a => followed.has(a))) score += 15;

  // 2. Afinidad de género / clúster musical (clave contra pop genérico)
  score += affinity.exactGenreMatches * 22;
  score += affinity.clusterMatches * 18;

  if (affinity.genreMismatch) {
    score -= 85;
  }

  // 3. Afinidad con historial del perfil local
  score += clamp(affinity.profileArtistScore * 0.6, -30, 35);
  score += clamp(affinity.profileGenreScore * 0.5, -20, 25);

  // 4. Coherencia de idioma / escena
  const profile = loadProfile();
  const prefersSpanish =
    (profile.languages.es || 0) > (profile.languages.other || 0) * 1.2;

  if (affinity.seedLang === "es" || prefersSpanish) {
    if (affinity.trackLang === "es") {
      score += 14;
    } else if (!affinity.primaryArtistMatch && !affinity.collabMatch && affinity.clusterMatches === 0) {
      score -= 22;
    }
  }

  // 5. Popularidad SOLO suma si existe afinidad real
  const hasAffinity =
    affinity.primaryArtistMatch ||
    affinity.collabMatch ||
    affinity.exactGenreMatches > 0 ||
    affinity.clusterMatches > 0 ||
    affinity.profileArtistScore > 4 ||
    affinity.profileGenreScore > 4;

  if (Number.isFinite(track.popularity)) {
    if (hasAffinity) {
      score += track.popularity * 0.08;
    } else {
      score -= track.popularity * 0.15;
    }
  }

  // 6. Penalización por ruido de YouTube (karaoke, nightcore, covers, etc.)
  const seedIsNoise = NOISE_VERSION_RE.test(seed.title || "");
  if (!seedIsNoise && NOISE_VERSION_RE.test(track.title || "")) {
    score -= 45;
  }

  // 7. Duración coherente (evitar shorts <75s o mixes >9min)
  if (Number.isFinite(track.durationSeconds) && track.durationSeconds > 0) {
    if (track.durationSeconds < 75 || track.durationSeconds > 540) {
      score -= 20;
    }
  }

  // 8. Penalización por skips recientes en la sesión
  for (const artist of trackArtists) {
    const skips = sessionSkips.get(artist) || 0;
    if (skips > 0) {
      score -= skips * 18;
    }
  }

  if (track.isOfficial === true) score += 4;
  if (track.isOfficial === false) score -= 4;

  const recentArtists = new Set(
    (options.history || []).slice(0, 15).flatMap(extractArtists)
  );
  if (trackArtists.some(a => recentArtists.has(a))) {
    score -= 6;
  }

  // 9. Descubrimiento controlado (solo premia si comparte escena/género)
  if (options.discover && !affinity.primaryArtistMatch && !affinity.genreMismatch) {
    if (affinity.clusterMatches > 0 || affinity.exactGenreMatches > 0 || affinity.sameLanguage) {
      score += 10;
    }
  }

  if (options.explicit === false && track.explicit) {
    score -= 100;
  }

  return score;
}

function recommendationReason(track, seed, options = {}, affinity = null) {
  if (track.reason) return track.reason;

  const info = affinity || computeAffinity(track, seed, options);
  const trackArtists = extractArtists(track);

  if (info.primaryArtistMatch) {
    return "Del mismo artista";
  }

  if (info.collabMatch) {
    return `Colaboración con ${seed.artist || "este artista"}`;
  }

  if (info.exactGenreMatches > 0 && track.genres?.[0]) {
    return `Mismo estilo: ${track.genres[0]}`;
  }

  const favorites = new Set(
    (options.favoriteArtists || []).map(artistIdentity)
  );
  if (trackArtists.some(a => favorites.has(a))) {
    return "De uno de tus artistas favoritos";
  }

  if (info.profileArtistScore >= 6 || info.profileGenreScore >= 6) {
    return "Basado en lo que más escuchas";
  }

  if (info.clusterMatches > 0) {
    return "Del mismo género musical";
  }

  return "Similar a tu reproducción actual";
}

/* =========================================================
   14. ARTIST DIVERSITY
========================================================= */

function diversifyTracks(tracks, options = {}) {
  const maxPerArtist = clamp(Number(options.maxPerArtist) || 3, 1, 20);

  if (options.diversify === false) {
    return tracks;
  }

  const output = [];
  const remaining = [...tracks];
  const counts = new Map();
  let lastArtist = "";

  while (remaining.length) {
    let index = remaining.findIndex(track => {
      const artist = artistIdentity(track);
      const count = counts.get(artist) || 0;
      return !artist || (count < maxPerArtist && artist !== lastArtist);
    });

    if (index < 0) {
      index = remaining.findIndex(track => {
        const artist = artistIdentity(track);
        const count = counts.get(artist) || 0;
        return !artist || count < maxPerArtist;
      });
    }

    if (index < 0) {
      output.push(...remaining);
      break;
    }

    const [track] = remaining.splice(index, 1);
    const artist = artistIdentity(track);

    counts.set(artist, (counts.get(artist) || 0) + 1);
    lastArtist = artist;
    output.push(track);
  }

  return output;
}

/* =========================================================
   15. RESULT FLAGS
========================================================= */

function withFlag(list, degraded = false) {
  Object.defineProperty(list, "degraded", {
    value: Boolean(degraded),
    writable: true,
    configurable: true,
    enumerable: false
  });

  return list;
}

/* =========================================================
   16. MAIN RECOMMENDATIONS
========================================================= */

export async function getRecommendations(track, options = {}) {
  const { signal, limit = 20, exclude = [], lazy = false } = options;

  const seed = seedFrom(track);
  if (!seed) return withFlag([], false);

  if (signal?.aborted) throw abortError();

  const want = clamp(Number(limit) || 20, 1, MAX_RECOMMENDATIONS);
  const key = `${seed.key}|${lazy ? 1 : 0}`;

  const cached = cacheGet(key);

  let tracks;
  let degraded = false;

  if (cached) {
    tracks = cached.tracks;
    degraded = cached.degraded;
  } else {
    if (breakerOpen()) {
      return withFlag([], true);
    }

    let pending = inflight.get(key);

    if (!pending) {
      pending = fetchRecommendations(seed, lazy, options)
        .then(result => {
          cacheSet(key, result.tracks, result.degraded);
          return result;
        })
        .finally(() => {
          inflight.delete(key);
        });

      inflight.set(key, pending);
    }

    const result = await withSignal(pending, signal);
    tracks = result.tracks;
    degraded = result.degraded;
  }

  if (signal?.aborted) throw abortError();

  const seedId = seed.videoId;
  const seedName = trackIdentity(seed);

  const candidates = tracks.filter(item => {
    if (seedId && item.videoId === seedId) return false;
    if (seed.title && trackIdentity(item) === seedName) return false;

    return !isExcluded(item, { ...options, exclude });
  });

  const scored = candidates.map(item => {
    const affinity = computeAffinity(item, seed, options);
    const recommendationScore = getRecommendationScore(item, seed, options);
    return {
      ...item,
      recommendationScore,
      recommendationReason: recommendationReason(item, seed, options, affinity),
      _genreMismatch: affinity.genreMismatch
    };
  });

  // Si hay suficientes candidatos compatibles, descartar choques graves de género.
  const compatible = scored.filter(
    item => !item._genreMismatch && item.recommendationScore > -25
  );
  const pool = compatible.length >= Math.min(want, 5) ? compatible : scored;

  const ranked = pool
    .sort((a, b) => b.recommendationScore - a.recommendationScore)
    .map(({ _genreMismatch, ...cleanItem }) => cleanItem);

  const diversified = diversifyTracks(ranked, options);

  return withFlag(
    diversified.slice(0, want),
    degraded && !diversified.length
  );
}

/* =========================================================
   17. RESOLUTION CACHE
========================================================= */

function resolveCacheGet(key) {
  const storage = getStorage("local");
  const store = readStore(storage, RESOLVE_KEY);
  const entry = store[key];

  if (!isObject(entry) || Number(entry.exp) <= Date.now()) {
    return { hit: false, track: null };
  }

  const track = entry.track ? normalizeRec(entry.track) : null;
  if (entry.track && (!track || !track.videoId)) {
    return { hit: false, track: null };
  }

  updateStoredEntry(storage, RESOLVE_KEY, store, entry, MAX_RESOLVE_ENTRIES);

  return { hit: true, track };
}

function resolveCacheSet(key, track, negative = false) {
  const storage = getStorage("local");
  if (!storage) return;

  const store = readStore(storage, RESOLVE_KEY);
  store[key] = {
    exp: Date.now() + (negative ? TTL_MISS : TTL_RESOLVE),
    lastUsed: Date.now(),
    track: negative ? null : track
  };

  writeStore(storage, RESOLVE_KEY, store, MAX_RESOLVE_ENTRIES);
}

/* =========================================================
   18. TRACK RESOLUTION
========================================================= */

export async function resolveRecommendation(track, { signal } = {}) {
  if (!isObject(track)) return null;

  const artist = String(track.artist || track.channelTitle || "").trim();
  const title = String(track.title || "").trim();

  if (!isValidString(artist, 200) || !isValidString(title, 300)) {
    return null;
  }

  if (signal?.aborted) throw abortError();

  const existingId = validVideoId(track.videoId)
    ? track.videoId
    : validVideoId(track.id)
      ? track.id
      : "";

  if (existingId) {
    return { ...normalizeRec({ ...track, videoId: existingId }) };
  }

  const key = `${normalizeText(artist)}|${normalizeText(title)}`;
  const cached = resolveCacheGet(key);

  if (cached.hit) {
    return cached.track ? { ...cached.track } : null;
  }

  let pending = resolving.get(key);

  if (!pending) {
    pending = (async () => {
      const result = await requestWithRetry({
        action: "resolve",
        artist,
        title
      });

      if (!result?.ok) {
        const status = Number(result?.status || 0);
        if (status === 429 || status >= 500 || status === 0) {
          recordFailure(new Error(`HTTP ${status || "network"}`));
        }

        throw new Error(
          result?.data?.error || "No se pudo buscar la canción."
        );
      }

      resetBreaker();

      const found = normalizeRec(result.data?.track);
      const resolved =
        found?.videoId && validVideoId(found.videoId) ? found : null;

      if (resolved) {
        resolveCacheSet(key, resolved);
      } else if (!result.data?.degraded) {
        resolveCacheSet(key, null, true);
      }

      return resolved;
    })().finally(() => {
      resolving.delete(key);
    });

    resolving.set(key, pending);
  }

  const resolved = await withSignal(pending, signal);
  return resolved ? { ...resolved } : null;
}

/* =========================================================
   19. ARTIST RADIO
========================================================= */

export async function startArtistRadio(artist, options = {}) {
  const name = String(artist || "").trim().slice(0, 120);
  if (!name) return withFlag([], false);

  const { signal, limit = 15 } = options;
  const want = clamp(Number(limit) || 15, 1, MAX_RECOMMENDATIONS);

  const list = await getRecommendations(
    { artist: name, title: "" },
    {
      ...options,
      signal,
      limit: MAX_RECOMMENDATIONS,
      lazy: true,
      maxPerArtist: options.maxPerArtist || 5
    }
  );

  const own = normalizeText(name);
  const sorted = [...list].sort((a, b) => {
    const aMatch = extractArtists(a).includes(own);
    const bMatch = extractArtists(b).includes(own);
    return Number(bMatch) - Number(aMatch);
  });

  return withFlag(sorted.slice(0, want), list.degraded);
}

/* =========================================================
   20. CACHE & STATUS UTILITIES
========================================================= */

export function clearRecommendationCache() {
  cacheClear();
}

export function clearResolutionCache() {
  const storage = getStorage("local");
  try {
    storage?.removeItem(RESOLVE_KEY);
  } catch {}
}

export function clearRecommendationState() {
  cacheClear();
  clearResolutionCache();
  resetBreaker();
  inflight.clear();
  resolving.clear();
  sessionSkips.clear();
}

export function getRecommendationStatus() {
  return {
    cacheEntries: memory.size,
    pendingRecommendations: inflight.size,
    pendingResolutions: resolving.size,
    circuitBreakerOpen: breakerOpen(),
    failures,
    profile: getListeningProfile()
  };
}