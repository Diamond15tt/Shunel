
const YOUTUBE_SEARCH_URL = "https://www.googleapis.com/youtube/v3/search";
const YOUTUBE_FIELDS = "items(id/videoId,snippet(title,channelTitle,description,publishedAt,thumbnails(default/url,medium/url,high/url)))";

const REQUEST_TIMEOUT_MS = 8000;
const CACHE_TTL_MS = 10 * 60 * 1000;
const CACHE_MAX_ENTRIES = 80;
const MAX_LIMIT = 20;

const cache = new Map();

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
  return typeof value === "string" &&
    /^[a-zA-Z0-9_-]{11}$/.test(value);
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

        const code = parseInt(
          key.slice(hex ? 2 : 1),
          hex ? 16 : 10
        );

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

function mapVideo(item) {
  const snippet = item?.snippet || {};
  const channelTitle = decodeHtml(
    snippet.channelTitle || "Canal desconocido"
  ).trim();

  const artist = channelTitle
    .replace(/\s+-\s+Topic$/i, "")
    .trim();

  const title = decodeHtml(snippet.title || "").trim();
  const thumbnails = snippet.thumbnails || {};
  const videoId = item?.id?.videoId || "";

  if (!validVideoId(videoId) || !title || !artist) {
    return null;
  }

  const official =
    /\s-\sTopic$/i.test(channelTitle) ||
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

function titleMatchScore(candidateTitle, wantedTitle) {
  const candidate = normalize(candidateTitle);
  const wanted = normalize(wantedTitle);

  if (!candidate || !wanted) return 0;

  if (candidate === wanted) return 100;

  if (
    candidate.includes(wanted) ||
    wanted.includes(candidate)
  ) {
    return 80;
  }

  const words = wanted
    .split(" ")
    .filter(word => word.length > 1);

  if (!words.length) return 0;

  const matched = words.filter(
    word => candidate.includes(word)
  ).length;

  return Math.round((matched / words.length) * 60);
}

function rankResolveResults(tracks, artist, title) {
  return tracks
    .map(track => {
      const titleScore = titleMatchScore(
        track.title,
        title
      );

      const artistName = normalize(artist);
      const channelName = normalize(track.artist);

      const artistScore =
        channelName === artistName
          ? 35
          : (
              channelName.includes(artistName) ||
              artistName.includes(channelName)
            )
            ? 18
            : 0;

      const officialScore = track.isOfficial ? 5 : 0;

      return {
        track,
        score: titleScore + artistScore + officialScore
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

  const timeout = setTimeout(
    () => controller.abort(),
    REQUEST_TIMEOUT_MS
  );

  try {
    const response = await fetch(
      `${YOUTUBE_SEARCH_URL}?${params.toString()}`,
      {
        method: "GET",
        headers: {
          Accept: "application/json"
        },
        signal: controller.signal
      }
    );

    const data = await response.json().catch(() => null);

    if (
      !response.ok ||
      !data ||
      !Array.isArray(data.items)
    ) {
      const reason =
        data?.error?.errors?.[0]?.reason || "";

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

      const error = new Error(
        "YouTube no pudo completar las recomendaciones."
      );

      error.statusCode = 502;
      throw error;
    }

    return data.items
      .map(mapVideo)
      .filter(Boolean);

  } catch (error) {
    if (error?.name === "AbortError") {
      const timeoutError = new Error(
        "YouTube tardó demasiado en responder."
      );

      timeoutError.statusCode = 504;
      throw timeoutError;
    }

    throw error;

  } finally {
    clearTimeout(timeout);
  }
}

export default async function handler(req, res) {
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");

    return send(res, 405, {
      error: "Método no permitido."
    });
  }

  const body = readBody(req);

  const action =
    body.action === "resolve"
      ? "resolve"
      : "recommend";

  const artist = cleanText(body.artist, 200);
  const title = cleanText(body.title, 300);
  const videoId = cleanText(body.videoId, 20);
  const limit = parseLimit(body.limit);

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
    return send(res, 400, {
      error: "El ID de YouTube no es válido."
    });
  }

  const apiKey = process.env.YOUTUBE_API_KEY;

  if (!apiKey) {
    console.error(
      "[Shunel API] Falta YOUTUBE_API_KEY."
    );

    return send(res, 500, {
      error: "El servicio de recomendaciones no está configurado."
    });
  }

  const query =
    action === "resolve"
      ? `${artist} ${title}`
      : title
        ? `${artist} ${title} canciones similares`
        : `${artist} canciones`;

  const cacheKey = [
    action,
    normalize(query),
    action === "resolve" ? 10 : limit
  ].join("|");

  const cached = getCached(cacheKey);

  if (cached) {
    return send(res, 200, cached);
  }

  try {
    const tracks = await searchYouTube(
      query,
      action === "resolve" ? 10 : 25,
      apiKey
    );

    if (action === "resolve") {
      const ranked = rankResolveResults(
        tracks,
        artist,
        title
      );

      const best = ranked[0];

      const resolved =
        best && best.score >= 45
          ? best.track
          : null;

      const payload = {
        success: true,
        track: resolved,
        degraded: false
      };

      setCached(cacheKey, payload);

      return send(res, 200, payload);
    }

    const seedTitle = normalize(title);
    const seedArtist = normalize(artist);

    const filtered = tracks.filter(track => {
      if (videoId && track.videoId === videoId) {
        return false;
      }

      if (
        seedTitle &&
        normalize(track.title) === seedTitle &&
        (
          !seedArtist ||
          normalize(track.artist) === seedArtist
        )
      ) {
        return false;
      }

      return true;
    });

    const ranked = filtered
      .map((track, index) => {
        const sameArtist =
          seedArtist &&
          normalize(track.artist) === seedArtist;

        return {
          ...track,
          score:
            Math.max(0, 100 - index * 3) +
            (sameArtist ? 8 : 0) +
            (track.isOfficial ? 3 : 0)
        };
      })
      .slice(0, limit);

    const payload = {
      success: true,
      tracks: ranked,
      degraded: false
    };

    setCached(cacheKey, payload);

    return send(res, 200, payload);

  } catch (error) {
    const status = Number(error?.statusCode) || 502;

    console.error(
      "[Shunel API] Recommendation error:",
      error?.message || error
    );

    return send(res, status, {
      success: false,
      error:
        error?.message ||
        "No se pudieron cargar las recomendaciones."
    });
  }
}
