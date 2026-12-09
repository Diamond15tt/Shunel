/* =========================================================
   SHUNEL — VERCEL API (/api/recommend.js)
   Motor de recomendaciones musicales reales + YouTube Resolver

   Mejoras clave:
   - Usa Deezer Related Artists + Top Tracks e iTunes (0 cuota YouTube)
     para recomendar música del mismo género/escena (ej. Bad Bunny ->
     Feid, Rauw Alejandro, Mora, Karol G; nunca pop genérico).
   - Solo usa YouTube Search como fallback o para resolver videoId.
   - Filtra compilaciones, mixes largos, reacciones, karaoke y covers.
   - Valida duración con YouTube videos.list (1 unidad de cuota) al resolver.
   - Deduplicación in-flight en el servidor + caché LRU con TTL.
   ========================================================= */

const YOUTUBE_SEARCH_URL = "https://www.googleapis.com/youtube/v3/search";
const YOUTUBE_VIDEOS_URL = "https://www.googleapis.com/youtube/v3/videos";
const YOUTUBE_FIELDS =
  "items(id/videoId,snippet(title,channelTitle,description,publishedAt,thumbnails(default/url,medium/url,high/url)))";

const DEEZER_API = "https://api.deezer.com";
const ITUNES_API = "https://itunes.apple.com/search";

const REQUEST_TIMEOUT_MS = 8000;
const CACHE_TTL_MS = 15 * 60 * 1000;
const CACHE_MAX_ENTRIES = 120;
const MAX_LIMIT = 20;

const COMPILATION_OR_NOISE_RE =
  /\b(?:top\s*\d+|mix\b|playlist|full\s*album|album\s*completo|1\s*hora|1\s*hour|megamix|enganchado|karaoke|instrumental|8d\s*audio|nightcore|slowed|reverb|sped\s*up|tutorial|reaction|reaccion|parodia|parody|ringtone|live\s*session\s*reaction)\b/i;

const cache = new Map();
const inflight = new Map();

function send(res, status, payload) {
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Content-Type-Options", "nosniff");
  return res.status(status).json(payload);
}

function readBody(req) {
  if (req.body && typeof req.body === "object" && !Array.isArray(req.body)) {
    return req.body;
  }

  if (typeof req.body === "string") {
    try {
      const parsed = JSON.parse(req.body);
      return parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? parsed
        : {};
    } catch {
      return {};
    }
  }

  return {};
}

function cleanText(value, maxLength) {
  if (typeof value !== "string") return "";

  return value
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLength);
}

function normalize(value) {
  return String(value || "")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/\b(feat|ft|featuring)\b.*$/i, "")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

function validVideoId(value) {
  return typeof value === "string" && /^[a-zA-Z0-9_-]{11}$/.test(value);
}

function parseLimit(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) return 15;
  return Math.max(1, Math.min(MAX_LIMIT, Math.floor(number)));
}

function getCached(key) {
  const entry = cache.get(key);
  if (!entry) return null;

  if (entry.expiresAt <= Date.now()) {
    cache.delete(key);
    return null;
  }

  cache.delete(key);
  cache.set(key, entry);
  return entry.value;
}

function setCached(key, value) {
  cache.delete(key);

  while (cache.size >= CACHE_MAX_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }

  cache.set(key, {
    value,
    expiresAt: Date.now() + CACHE_TTL_MS
  });
}

function decodeHtml(value) {
  return String(value || "").replace(
    /&(#x?[0-9a-f]+|amp|lt|gt|quot|apos);/gi,
    (match, entity) => {
      const key = entity.toLowerCase();
      if (key === "amp") return "&";
      if (key === "lt") return "<";
      if (key === "gt") return ">";
      if (key === "quot") return '"';
      if (key === "apos") return "'";

      if (key[0] === "#") {
        const hex = key[1] === "x";
        const code = parseInt(key.slice(hex ? 2 : 1), hex ? 16 : 10);
        if (
          !Number.isFinite(code) ||
          code < 0 ||
          code > 0x10ffff ||
          (code >= 0xd800 && code <= 0xdfff)
        ) {
          return match;
        }
        try {
          return String.fromCodePoint(code);
        } catch {
          return match;
        }
      }

      return match;
    }
  );
}

async function fetchJsonWithTimeout(url, timeoutMs = REQUEST_TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const response = await fetch(url, {
      method: "GET",
      headers: { Accept: "application/json" },
      signal: controller.signal
    });

    if (!response.ok) return null;
    return await response.json().catch(() => null);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/* =========================================================
   DEEZER + ITUNES (FUENTES MUSICALES REALES, 0 CUOTA YT)
========================================================= */

function mapDeezerTrack(item, reason = "") {
  if (!item?.title || !item?.artist?.name) return null;

  return {
    videoId: "",
    id: "",
    title: cleanText(item.title, 220),
    artist: cleanText(item.artist.name, 160),
    thumbnail:
      item.album?.cover_big ||
      item.album?.cover_medium ||
      item.artist?.picture_medium ||
      "",
    durationSeconds: Number(item.duration) || undefined,
    popularity: Number.isFinite(Number(item.rank))
      ? Math.min(100, Math.round(Number(item.rank) / 10000))
      : 60,
    explicit: Boolean(item.explicit_lyrics),
    source: "catalog",
    needsResolve: true,
    searchQuery: `${item.artist.name} ${item.title}`,
    reason: reason || undefined
  };
}

async function fetchDeezerRecommendations(artist, title, limit = 20) {
  if (!artist) return [];

  const artistSearchUrl = `${DEEZER_API}/search/artist?q=${encodeURIComponent(artist)}&limit=3`;
  const artistData = await fetchJsonWithTimeout(artistSearchUrl, 5000);
  const targetArtist = artistData?.data?.[0];

  if (!targetArtist?.id) return [];

  const [relatedData, topData] = await Promise.all([
    fetchJsonWithTimeout(`${DEEZER_API}/artist/${targetArtist.id}/related?limit=10`, 5000),
    fetchJsonWithTimeout(`${DEEZER_API}/artist/${targetArtist.id}/top?limit=8`, 5000)
  ]);

  const relatedArtists = Array.isArray(relatedData?.data)
    ? relatedData.data.slice(0, 6)
    : [];

  const relatedTracksResponses = await Promise.all(
    relatedArtists.map(rel =>
      fetchJsonWithTimeout(`${DEEZER_API}/artist/${rel.id}/top?limit=4`, 4500)
    )
  );

  const collected = [];

  for (const item of topData?.data || []) {
    const mapped = mapDeezerTrack(item, "Del mismo artista");
    if (mapped) collected.push(mapped);
  }

  relatedTracksResponses.forEach((resp, idx) => {
    const relName = relatedArtists[idx]?.name || artist;
    for (const item of resp?.data || []) {
      const mapped = mapDeezerTrack(item, `Similar a ${artist}`);
      if (mapped) {
        mapped.sources = ["deezer-related", relName];
        collected.push(mapped);
      }
    }
  });

  // También incluir radio del artista en Deezer para mayor variedad
  const radioData = await fetchJsonWithTimeout(
    `${DEEZER_API}/artist/${targetArtist.id}/radio?limit=12`,
    4500
  );
  for (const item of radioData?.data || []) {
    const mapped = mapDeezerTrack(item, `Radio de ${artist}`);
    if (mapped) collected.push(mapped);
  }

  return collected.slice(0, limit * 2);
}

async function fetchITunesFallback(artist, genres = [], limit = 15) {
  const term = [artist, genres[0]].filter(Boolean).join(" ").trim();
  if (!term) return [];

  const params = new URLSearchParams({
    term,
    entity: "song",
    media: "music",
    limit: String(Math.min(25, limit))
  });

  const data = await fetchJsonWithTimeout(`${ITUNES_API}?${params.toString()}`, 5000);
  if (!Array.isArray(data?.results)) return [];

  return data.results
    .filter(item => item.trackName && item.artistName)
    .map(item => ({
      videoId: "",
      id: "",
      title: cleanText(item.trackName, 220),
      artist: cleanText(item.artistName, 160),
      thumbnail: String(item.artworkUrl100 || "").replace("100x100bb", "600x600bb"),
      genres: item.primaryGenreName ? [item.primaryGenreName] : [],
      durationSeconds: item.trackTimeMillis
        ? Math.round(item.trackTimeMillis / 1000)
        : undefined,
      explicit: item.trackExplicitness === "explicit",
      source: "catalog",
      needsResolve: true,
      searchQuery: `${item.artistName} ${item.trackName}`
    }));
}

/* =========================================================
   YOUTUBE SEARCH & DURATION CHECK
========================================================= */

function parseChannelAndTitle(rawTitle, channelTitle) {
  const cleanChannel = channelTitle.replace(/\s+-\s+Topic$/i, "").trim();
  const isTopic = /\s-\s+Topic$/i.test(channelTitle);

  if (isTopic) {
    return { artist: cleanChannel, title: rawTitle };
  }

  const dashMatch = rawTitle.match(/^([^-\u2013\u2014]{2,55})\s*[-\u2013\u2014]\s*(.+)$/);
  if (dashMatch) {
    return {
      artist: dashMatch[1].trim(),
      title: dashMatch[2].trim()
    };
  }

  return { artist: cleanChannel, title: rawTitle };
}

function mapVideo(item) {
  const snippet = item?.snippet || {};
  const channelTitle = decodeHtml(
    snippet.channelTitle || "Canal desconocido"
  ).trim();

  const rawTitle = decodeHtml(snippet.title || "").trim();
  const thumbnails = snippet.thumbnails || {};
  const videoId = item?.id?.videoId || "";

  if (!validVideoId(videoId) || !rawTitle) {
    return null;
  }

  if (COMPILATION_OR_NOISE_RE.test(rawTitle)) {
    return null;
  }

  const { artist, title } = parseChannelAndTitle(rawTitle, channelTitle);
  if (!artist || !title) return null;

  const official =
    /\s-\s+Topic$/i.test(channelTitle) ||
    /\b(vevo|official)\b/i.test(channelTitle);

  return {
    videoId,
    id: videoId,
    title,
    artist,
    channel: channelTitle,
    channelTitle,
    thumbnail:
      thumbnails.high?.url ||
      thumbnails.medium?.url ||
      thumbnails.default?.url ||
      "",
    source: "youtube",
    needsResolve: false,
    isOfficial: official
  };
}

function parseIsoDuration(iso) {
  const match = String(iso || "").match(/PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?/);
  if (!match) return 0;
  const h = Number(match[1] || 0);
  const m = Number(match[2] || 0);
  const s = Number(match[3] || 0);
  return h * 3600 + m * 60 + s;
}

async function enrichDurations(tracks, apiKey) {
  const ids = tracks.map(t => t.videoId).filter(validVideoId).slice(0, 15);
  if (!ids.length) return tracks;

  const params = new URLSearchParams({
    part: "contentDetails",
    id: ids.join(","),
    fields: "items(id,contentDetails/duration)",
    key: apiKey
  });

  const data = await fetchJsonWithTimeout(
    `${YOUTUBE_VIDEOS_URL}?${params.toString()}`,
    4000
  );
  if (!Array.isArray(data?.items)) return tracks;

  const durationMap = new Map();
  for (const item of data.items) {
    durationMap.set(item.id, parseIsoDuration(item.contentDetails?.duration));
  }

  return tracks
    .map(track => ({
      ...track,
      durationSeconds: durationMap.get(track.videoId) || track.durationSeconds
    }))
    .filter(track => {
      if (!track.durationSeconds) return true;
      return track.durationSeconds >= 50 && track.durationSeconds <= 660;
    });
}

function titleMatchScore(candidateTitle, wantedTitle) {
  const candidate = normalize(candidateTitle);
  const wanted = normalize(wantedTitle);

  if (!candidate || !wanted) return 0;
  if (candidate === wanted) return 100;
  if (candidate.includes(wanted) || wanted.includes(candidate)) return 80;

  const words = wanted.split(" ").filter(word => word.length > 1);
  if (!words.length) return 0;

  const matched = words.filter(word => candidate.includes(word)).length;
  return Math.round((matched / words.length) * 60);
}

function rankResolveResults(tracks, artist, title) {
  return tracks
    .map(track => {
      const titleScore = titleMatchScore(track.title, title);
      const artistName = normalize(artist);
      const channelName = normalize(track.artist);

      const artistScore =
        channelName === artistName
          ? 35
          : channelName.includes(artistName) || artistName.includes(channelName)
            ? 18
            : 0;

      const officialScore = track.isOfficial ? 8 : 0;
      const topicScore = /\s-\s+Topic$/i.test(track.channelTitle) ? 10 : 0;

      return {
        track,
        score: titleScore + artistScore + officialScore + topicScore
      };
    })
    .sort((a, b) => b.score - a.score);
}

async function searchYouTube(query, maxResults, apiKey) {
  const params = new URLSearchParams({
    part: "snippet",
    q: query,
    type: "video",
    videoCategoryId: "10",
    videoEmbeddable: "true",
    videoSyndicated: "true",
    order: "relevance",
    maxResults: String(maxResults),
    safeSearch: "moderate",
    fields: YOUTUBE_FIELDS,
    key: apiKey
  });

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

  try {
    const response = await fetch(
      `${YOUTUBE_SEARCH_URL}?${params.toString()}`,
      {
        method: "GET",
        headers: { Accept: "application/json" },
        signal: controller.signal
      }
    );

    const data = await response.json().catch(() => null);

    if (!response.ok || !data || !Array.isArray(data.items)) {
      const reason = data?.error?.errors?.[0]?.reason || "";

      if (
        reason === "quotaExceeded" ||
        reason === "dailyLimitExceeded" ||
        reason === "rateLimitExceeded"
      ) {
        const error = new Error(
          "Se alcanzó el límite diario de búsquedas. Inténtalo más tarde."
        );
        error.statusCode = 429;
        throw error;
      }

      const error = new Error("YouTube no pudo completar las recomendaciones.");
      error.statusCode = 502;
      throw error;
    }

    return data.items.map(mapVideo).filter(Boolean);
  } catch (error) {
    if (error?.name === "AbortError") {
      const timeoutError = new Error("YouTube tardó demasiado en responder.");
      timeoutError.statusCode = 504;
      throw timeoutError;
    }
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}

/* =========================================================
   HANDLER PRINCIPAL
========================================================= */

export default async function handler(req, res) {
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    return send(res, 405, { error: "Método no permitido." });
  }

  const body = readBody(req);
  const action = body.action === "resolve" ? "resolve" : "recommend";

  const artist = cleanText(body.artist, 200);
  const title = cleanText(body.title, 300);
  const videoId = cleanText(body.videoId, 20);
  const limit = parseLimit(body.limit);

  const genres = Array.isArray(body.genres)
    ? body.genres.filter(g => typeof g === "string").slice(0, 6)
    : [];
  const topArtists = Array.isArray(body.topArtists)
    ? body.topArtists.filter(a => typeof a === "string").slice(0, 6)
    : [];

  if (action === "resolve" && (!artist || !title)) {
    return send(res, 400, {
      error: "Se necesita el artista y el título para buscar la canción."
    });
  }

  if (
    action !== "resolve" &&
    !artist &&
    !title &&
    !validVideoId(videoId)
  ) {
    return send(res, 400, {
      error: "Faltan datos de la canción para generar recomendaciones."
    });
  }

  if (videoId && !validVideoId(videoId)) {
    return send(res, 400, { error: "El ID de YouTube no es válido." });
  }

  const apiKey = process.env.YOUTUBE_API_KEY;
  if (!apiKey) {
    console.error("[Shunel API] Falta YOUTUBE_API_KEY.");
    return send(res, 500, {
      error: "El servicio de recomendaciones no está configurado."
    });
  }

  const cacheKey = [
    action,
    normalize(artist),
    normalize(title),
    normalize(genres[0] || ""),
    action === "resolve" ? 10 : limit
  ].join("|");

  const cached = getCached(cacheKey);
  if (cached) {
    return send(res, 200, cached);
  }

  if (inflight.has(cacheKey)) {
    try {
      const sharedPayload = await inflight.get(cacheKey);
      return send(res, 200, sharedPayload);
    } catch (error) {
      return send(res, Number(error?.statusCode) || 502, {
        success: false,
        error: error?.message || "No se pudieron cargar las recomendaciones."
      });
    }
  }

  const task = (async () => {
    if (action === "resolve") {
      const query = `${artist} ${title} audio`;
      const rawTracks = await searchYouTube(query, 8, apiKey);
      const validTracks = await enrichDurations(rawTracks, apiKey);
      const ranked = rankResolveResults(validTracks, artist, title);

      const best = ranked[0];
      const resolved = best && best.score >= 45 ? best.track : null;

      const payload = {
        success: true,
        track: resolved,
        degraded: false
      };

      setCached(cacheKey, payload);
      return payload;
    }

    // 1. Intentar fuentes musicales reales (Deezer Related + iTunes) sin gastar cuota YT
    const seedArtist = artist || topArtists[0] || "";
    const [deezerTracks, itunesTracks] = await Promise.all([
      fetchDeezerRecommendations(seedArtist, title, limit),
      fetchITunesFallback(seedArtist, genres, limit)
    ]);

    let pool = [...deezerTracks, ...itunesTracks];

    // 2. Fallback a YouTube limpio solo si Deezer/iTunes no devolvieron suficiente
    if (pool.length < 6) {
      const ytQuery = seedArtist
        ? `${seedArtist} official audio`
        : `${title} official audio`;
      const ytTracks = await searchYouTube(ytQuery, 20, apiKey).catch(() => []);
      const filteredYt = await enrichDurations(ytTracks, apiKey);
      pool = [...pool, ...filteredYt];
    }

    const seedTitleNorm = normalize(title);
    const seedArtistNorm = normalize(artist);
    const seen = new Set();
    const deduped = [];

    for (const track of pool) {
      if (videoId && track.videoId === videoId) continue;

      const tNorm = normalize(track.title);
      const aNorm = normalize(track.artist);
      if (seedTitleNorm && tNorm === seedTitleNorm && aNorm === seedArtistNorm) {
        continue;
      }

      const identity = `${aNorm}|${tNorm}`;
      if (seen.has(identity)) continue;
      seen.add(identity);
      deduped.push(track);
    }

    const finalTracks = deduped.slice(0, limit).map((track, index) => ({
      ...track,
      score: Math.max(0, 100 - index * 2) + (track.isOfficial ? 3 : 0)
    }));

    const payload = {
      success: true,
      tracks: finalTracks,
      degraded: false
    };

    setCached(cacheKey, payload);
    return payload;
  })();

  inflight.set(cacheKey, task);

  try {
    const payload = await task;
    return send(res, 200, payload);
  } catch (error) {
    const status = Number(error?.statusCode) || 502;
    console.error("[Shunel API] Recommendation error:", error?.message || error);

    return send(res, status, {
      success: false,
      error: error?.message || "No se pudieron cargar las recomendaciones."
    });
  } finally {
    inflight.delete(cacheKey);
  }
}