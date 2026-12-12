/* =========================================================
   SHUNEL — METADATA API v4.3
   MusicBrainz Recording -> Releases / Release Groups
   -> Cover Art Archive

   Runtime: Node.js / Vercel
   Module system: CommonJS

   Compatible response and handler contract with v4.2.
   ========================================================= */

'use strict';

const USER_AGENT = 'Shunel/4.3 (https://github.com/Diamond15tt/Shunel)';
const MUSICBRAINZ_URL = 'https://musicbrainz.org/ws/2/recording/';
const COVER_ART_URL = 'https://coverartarchive.org/release-group';

const REQUEST_TIMEOUT_MS = 2300;
const TOTAL_BUDGET_MS = 8200;
const POSITIVE_CACHE_TTL = 12 * 60 * 60 * 1000;
const NEGATIVE_CACHE_TTL = 5 * 60 * 1000;
const MAX_CACHE_ENTRIES = 180;
const MAX_PENDING_REQUESTS = 120;
const MAX_RECORDINGS = 12;
const MAX_GROUPS_TO_CHECK = 3;

const MBID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const memoryCache = new Map();
const pendingRequests = new Map();

/* =========================================================
   1. INPUT NORMALIZATION
   ========================================================= */

function clean(value, maxLength = 180) {
  const input = Array.isArray(value) ? value[0] : value;
  if (input === null || input === undefined || typeof input === 'object') return '';
  return String(input)
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLength);
}

function normalizeText(value) {
  return String(value || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/\$/g, 's')
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function normalizeArtist(value) {
  return normalizeText(value)
    .replace(/\b(?:official|topic|vevo|music|records?|tv|channel|hd|hq)\b/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function isValidMbid(value) {
  return typeof value === 'string' && MBID_REGEX.test(value);
}

function isSafeHttps(value) {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password;
  } catch {
    return false;
  }
}

function splitArtists(value) {
  const source = clean(value, 240);
  if (!source) return [];
  return [...new Set(source
    .split(/\s*(?:,|;|&|\+|\/|\bfeat\.?\b|\bft\.?\b|\bwith\b|\band\b)\s*/i)
    .map(normalizeArtist)
    .filter(Boolean))];
}

function artistsMatch(expected, candidate) {
  const a = normalizeArtist(expected);
  const b = normalizeArtist(candidate);
  if (!a || !b) return false;
  if (a === b) return true;

  const aParts = splitArtists(expected);
  const bParts = splitArtists(candidate);
  if (aParts.some(x => bParts.some(y => x === y))) return true;

  // Avoid broad substring matches such as a short name inside an unrelated name.
  const boundaryMatch = (left, right) => {
    if (left.length < 5 || right.length < 5) return false;
    return new RegExp('(?:^| )' + escapeRegExp(left) + '(?:$| )').test(right) ||
      new RegExp('(?:^| )' + escapeRegExp(right) + '(?:$| )').test(left);
  };
  return boundaryMatch(a, b);
}

/* =========================================================
   2. TRACK IDENTITY EXTRACTION
   ========================================================= */

function removeVideoDecorations(value) {
  const labels = [
    'official lyric video', 'official visualizer', 'official audio',
    'official video', 'lyric video', 'video oficial', 'audio oficial',
    'visualizer', 'lyrics', 'lyric', 'official', 'video', 'audio',
    'hd', '4k'
  ].join('|');

  let result = String(value || '');
  result = result.replace(new RegExp('\\s*[\\[(][^\\])]*(?:' + labels + ')[^\\])]*[\\])]\\s*', 'gi'), ' ');
  result = result.replace(new RegExp('\\s+(?:' + labels + ')\\s*$', 'i'), '');
  return result.replace(/\s+/g, ' ').trim();
}

function stripArtistPrefix(title, artist) {
  let result = title;
  const variants = [artist, ...splitArtists(artist)]
    .map(value => clean(value, 120))
    .filter(Boolean)
    .sort((a, b) => b.length - a.length);

  for (const variant of variants) {
    const expression = new RegExp('^' + escapeRegExp(variant) + '\\s*[-–—:|/]+\\s*', 'i');
    if (expression.test(result)) {
      result = result.replace(expression, '').trim();
      break;
    }
  }
  return result;
}

function inferArtistFromTitle(title) {
  const value = clean(title, 260);
  // Only infer from the common, explicit "Artist - Track" form.
  const match = value.match(/^([^|:–—-]{2,90})\s+[-–—]\s+(.{2,180})$/);
  if (!match) return { artist: '', title: value };
  const possibleArtist = clean(match[1], 90);
  const possibleTitle = clean(match[2], 180);
  if (!possibleArtist || !possibleTitle) return { artist: '', title: value };
  if (/^(official|audio|video|lyrics?|topic|vevo)$/i.test(possibleArtist)) {
    return { artist: '', title: value };
  }
  return { artist: possibleArtist, title: possibleTitle };
}

function cleanTrackTitle(rawTitle, rawArtist = '', rawAlbum = '') {
  const original = clean(rawTitle, 260);
  let title = original;
  let artist = clean(rawArtist, 200);
  let album = clean(rawAlbum, 180);

  if (!artist) {
    const inferred = inferArtistFromTitle(title);
    if (inferred.artist) {
      artist = inferred.artist;
      title = inferred.title;
    }
  }

  title = stripArtistPrefix(title, artist);

  // Album extraction is intentionally conservative: only explicit separators.
  const albumSeparator = title.match(/\s+(?:\||｜)\s+(?=[A-ZÁÉÍÓÚÑ0-9])/);
  if (albumSeparator) {
    if (!album) album = title.slice(albumSeparator.index + albumSeparator[0].length).trim();
    title = title.slice(0, albumSeparator.index).trim();
  }

  title = removeVideoDecorations(title)
    .replace(/\s+/g, ' ')
    .replace(/^[\s\-–—:|]+|[\s\-–—:|]+$/g, '')
    .trim();

  // Keep meaningful version descriptors such as Remix, Live and Acoustic.
  album = album
    .replace(/\s*[\[(].*?[\])]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  return {
    title: title || original,
    artist,
    album,
    originalTitle: original
  };
}

function toLucene(value) {
  return String(value || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[+\-&|!(){}[\]^"~*?:\\/]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 100);
}

function getCacheKey(title, artist, album) {
  return [normalizeText(title), normalizeArtist(artist), normalizeText(album), 'front-500-v43'].join('::');
}

/* =========================================================
   3. PROCESS CACHE (LRU + TTL)
   ========================================================= */

function readCache(key) {
  const entry = memoryCache.get(key);
  if (!entry) return null;
  if (Date.now() >= entry.expiresAt) {
    memoryCache.delete(key);
    return null;
  }
  memoryCache.delete(key);
  memoryCache.set(key, entry);
  return entry.data;
}

function writeCache(key, data, ttl) {
  memoryCache.set(key, { data, expiresAt: Date.now() + ttl });
  while (memoryCache.size > MAX_CACHE_ENTRIES) {
    memoryCache.delete(memoryCache.keys().next().value);
  }
}

/* =========================================================
   4. DEADLINE-AWARE HTTP
   ========================================================= */

function createTimeoutError() {
  const error = new Error('La petición excedió el tiempo disponible.');
  error.name = 'AbortError';
  error.code = 'ETIMEDOUT';
  return error;
}

async function fetchWithTimeout(url, options = {}, timeoutMs = REQUEST_TIMEOUT_MS, deadline = Infinity, readBody = true) {
  const controller = new AbortController();
  const parentSignal = options.signal;
  const relayAbort = () => controller.abort(parentSignal.reason);

  if (parentSignal?.aborted) relayAbort();
  else parentSignal?.addEventListener('abort', relayAbort, { once: true });

  const remaining = Math.max(1, Math.min(timeoutMs, deadline - Date.now()));
  const timer = setTimeout(() => controller.abort(createTimeoutError()), remaining);

  try {
    const response = await fetch(url, { ...options, signal: controller.signal });
    let body = '';
    if (readBody) {
      body = await response.text();
    } else if (response.body) {
      await response.body.cancel().catch(() => {});
    }
    return { response, body };
  } catch (error) {
    if (controller.signal.aborted && !parentSignal?.aborted) throw createTimeoutError();
    throw error;
  } finally {
    clearTimeout(timer);
    parentSignal?.removeEventListener('abort', relayAbort);
  }
}

function parseJson(body, serviceName) {
  try {
    const data = JSON.parse(body);
    if (!data || typeof data !== 'object') throw new Error('JSON inválido');
    return data;
  } catch {
    const error = new Error('Respuesta JSON inválida de ' + serviceName);
    error.statusCode = 502;
    throw error;
  }
}

function getArtistCredit(credit, fallback = '') {
  if (!Array.isArray(credit)) return fallback;
  const result = credit.map(item => {
    const name = clean(item?.name || item?.artist?.name, 100);
    const joinphrase = typeof item?.joinphrase === 'string' ? item.joinphrase : '';
    return name + joinphrase;
  }).join('').trim();
  return result || fallback;
}

/* =========================================================
   5. MATCH SCORING
   ========================================================= */

function tokenOverlap(a, b) {
  const left = normalizeText(a).split(' ').filter(token => token.length > 1);
  const right = new Set(normalizeText(b).split(' ').filter(token => token.length > 1));
  if (!left.length) return 0;
  return left.filter(token => right.has(token)).length / left.length;
}

function scoreRecording(recording, title, artist, relaxedArtist = false) {
  const expected = normalizeText(title);
  const candidate = normalizeText(recording?.title);
  if (!expected || !candidate) return -1000;

  let score = 0;
  if (expected === candidate) score += 110;
  else if (expected.includes(candidate) || candidate.includes(expected)) score += 58;
  else score += tokenOverlap(title, recording.title) * 38;

  const credit = getArtistCredit(recording?.['artist-credit']);
  if (artist) {
    if (artistsMatch(artist, credit)) score += 65;
    else score += relaxedArtist ? -18 : -65;
  }

  const mbScore = Number(recording?.score);
  if (Number.isFinite(mbScore)) score += Math.min(12, Math.max(0, mbScore / 8));
  if (recording?.video === 'true') score -= 3;
  return score;
}

function scoreReleaseGroup(group, title, artist, albumHint, relaxedArtist = false) {
  if (!isValidMbid(group?.id)) return -1000;
  const groupTitle = normalizeText(group.title);
  const expectedAlbum = normalizeText(albumHint);
  let score = 0;

  if (expectedAlbum) {
    if (groupTitle === expectedAlbum) score += 100;
    else if (groupTitle.includes(expectedAlbum) || expectedAlbum.includes(groupTitle)) score += 55;
    else score -= 12;
  }

  const credit = getArtistCredit(group?.['artist-credit']);
  if (artist && credit) {
    if (artistsMatch(artist, credit)) score += 38;
    else score += relaxedArtist ? -14 : -38;
  } else if (artist && !credit) {
    score += 0; // Missing release-group credit is not proof of a mismatch.
  }

  const primary = String(group?.['primary-type'] || '').toLowerCase();
  const secondary = Array.isArray(group?.['secondary-types'])
    ? group['secondary-types'].map(value => String(value).toLowerCase()) : [];

  if (primary === 'album') score += 16;
  else if (primary === 'single' || primary === 'ep') score += 8;
  if (secondary.includes('compilation')) score -= 12;
  if (secondary.includes('live')) score -= 5;
  if (secondary.includes('bootleg') || secondary.includes('pseudo-release')) score -= 30;
  if (secondary.includes('remix')) score -= 5;
  if (/^\d{4}/.test(clean(group?.['first-release-date'], 20))) score += 2;
  score += tokenOverlap(title, group.title) * (expectedAlbum ? 4 : 10);
  return score;
}

/* =========================================================
   6. MUSICBRAINZ SEARCH STRATEGIES
   ========================================================= */

function buildSearchUrl(title, artist) {
  const titleTerm = toLucene(title);
  const artistTerm = toLucene(artist);
  if (!titleTerm) return null;

  const query = artistTerm
    ? 'recording:"' + titleTerm + '" AND artist:"' + artistTerm + '"'
    : 'recording:"' + titleTerm + '"';

  const url = new URL(MUSICBRAINZ_URL);
  url.search = new URLSearchParams({ query, fmt: 'json', limit: String(MAX_RECORDINGS), inc: 'releases' }).toString();
  return url.toString();
}

async function searchRecordings(title, artist, deadline) {
  const url = buildSearchUrl(title, artist);
  if (!url) return [];

  const result = await fetchWithTimeout(url, {
    headers: { 'User-Agent': USER_AGENT, Accept: 'application/json' }
  }, REQUEST_TIMEOUT_MS, deadline);

  if (!result.response.ok) {
    const error = new Error('MusicBrainz HTTP ' + result.response.status);
    error.statusCode = result.response.status === 429 || result.response.status === 503 ? 503 : 502;
    throw error;
  }

  const data = parseJson(result.body, 'MusicBrainz');
  return Array.isArray(data.recordings) ? data.recordings : [];
}

function rankReleaseGroups(recordings, title, artist, albumHint, relaxedArtist = false) {
  const ranked = recordings.map(recording => ({
    recording,
    score: scoreRecording(recording, title, artist, relaxedArtist)
  })).filter(item => item.score >= (relaxedArtist ? 52 : 58))
    .sort((a, b) => b.score - a.score);

  const groups = new Map();
  for (const item of ranked.slice(0, 7)) {
    const releases = Array.isArray(item.recording?.releases) ? item.recording.releases : [];
    for (const release of releases) {
      const raw = release?.['release-group'];
      if (!isValidMbid(raw?.id)) continue;
      const group = {
        ...raw,
        'artist-credit': raw['artist-credit'] || release['artist-credit']
      };
      const score = item.score + scoreReleaseGroup(group, title, artist, albumHint, relaxedArtist);
      const previous = groups.get(group.id);
      if (!previous || score > previous.score) {
        groups.set(group.id, {
          group,
          score,
          releaseDate: clean(release.date, 20),
          releaseTitle: clean(release.title, 180)
        });
      }
    }
  }
  return [...groups.values()].sort((a, b) => b.score - a.score);
}

/* =========================================================
   7. COVER ART ARCHIVE LOOKUP
   ========================================================= */

async function resolveCoverArt(mbid, deadline) {
  if (!isValidMbid(mbid) || Date.now() >= deadline - 100) return '';
  const endpoint = COVER_ART_URL + '/' + encodeURIComponent(mbid) + '/front-500';

  // HEAD is cheap when supported by the archive/CDN.
  try {
    const head = await fetchWithTimeout(endpoint, {
      method: 'HEAD', redirect: 'follow',
      headers: { 'User-Agent': USER_AGENT, Accept: 'image/*' }
    }, 1300, deadline, false);
    const type = head.response.headers.get('content-type') || '';
    const finalUrl = head.response.url || endpoint;
    if (head.response.ok && (!type || type.toLowerCase().startsWith('image/')) && isSafeHttps(finalUrl)) return finalUrl;
  } catch { /* Try GET below. */ }

  if (Date.now() >= deadline - 100) return '';
  try {
    const get = await fetchWithTimeout(endpoint, {
      method: 'GET', redirect: 'follow',
      headers: { 'User-Agent': USER_AGENT, Accept: 'image/*', Range: 'bytes=0-0' }
    }, 1500, deadline, false);
    const type = get.response.headers.get('content-type') || '';
    const finalUrl = get.response.url || endpoint;
    if (get.response.ok && type.toLowerCase().startsWith('image/') && isSafeHttps(finalUrl)) return finalUrl;
  } catch { /* No artwork for this release group. */ }
  return '';
}

async function checkCandidates(recordings, title, artist, albumHint, deadline, relaxedArtist) {
  const candidates = rankReleaseGroups(recordings, title, artist, albumHint, relaxedArtist);
  for (const candidate of candidates.slice(0, MAX_GROUPS_TO_CHECK)) {
    if (Date.now() >= deadline - 150) break;
    const artwork = await resolveCoverArt(candidate.group.id, deadline);
    if (!artwork) continue;
    return {
      artwork,
      album: clean(candidate.group.title || candidate.releaseTitle, 160),
      date: clean(candidate.group['first-release-date'] || candidate.releaseDate, 20),
      musicbrainzId: candidate.group.id,
      artist: getArtistCredit(candidate.group['artist-credit'], artist)
    };
  }
  return null;
}

async function findBestCover(title, artist, albumHint, deadline) {
  const attempts = [];
  if (artist) attempts.push({ artist, relaxed: false });
  // A title-only pass recovers videos whose uploader/channel is not the performer.
  attempts.push({ artist: '', relaxed: true });

  let lastError = null;
  for (const attempt of attempts) {
    if (Date.now() >= deadline - 250) break;
    try {
      const recordings = await searchRecordings(title, attempt.artist, deadline);
      if (!recordings.length) continue;
      const result = await checkCandidates(
        recordings, title, artist, albumHint, deadline,
        Boolean(attempt.relaxed)
      );
      if (result) return result;
    } catch (error) {
      lastError = error;
      // A failed first strategy must not prevent the fallback if budget remains.
      if (Date.now() >= deadline - 500) break;
    }
  }
  if (lastError && Date.now() >= deadline - 100) throw lastError;
  return null;
}

/* =========================================================
   8. RESPONSE AND CACHE HEADERS
   ========================================================= */

function setCacheHeaders(res, status, hasArtwork) {
  const cacheControl = status >= 400
    ? 'no-store'
    : hasArtwork
      ? 'public, s-maxage=86400, stale-while-revalidate=3600'
      : 'public, s-maxage=300, stale-while-revalidate=300';
  res.setHeader('Cache-Control', cacheControl);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Vary', 'Accept-Encoding');
}

function sendJson(res, status, payload) {
  if (res.writableEnded || res.headersSent) return;
  setCacheHeaders(res, status, Boolean(payload?.artwork));
  return res.status(status).json(payload);
}

/* =========================================================
   9. METADATA RESOLVER
   ========================================================= */

async function resolveMetadata(titleInput, artistInput, albumInput, deadline) {
  const identity = cleanTrackTitle(titleInput, artistInput, albumInput);
  if (!identity.title) {
    const error = new Error('Falta el título de la canción.');
    error.statusCode = 400;
    throw error;
  }

  const result = await findBestCover(identity.title, identity.artist, identity.album, deadline);
  if (!result) {
    return {
      payload: {
        title: identity.title,
        artist: identity.artist,
        album: identity.album,
        date: '', artwork: '', musicbrainzId: '', source: 'none'
      },
      ttl: NEGATIVE_CACHE_TTL
    };
  }

  return {
    payload: {
      title: identity.title,
      artist: result.artist || identity.artist,
      album: result.album || identity.album,
      date: result.date,
      artwork: isSafeHttps(result.artwork) ? result.artwork : '',
      musicbrainzId: result.musicbrainzId,
      source: 'musicbrainz-cover-art-archive'
    },
    ttl: POSITIVE_CACHE_TTL
  };
}

/* =========================================================
   10. VERCEL SERVERLESS HANDLER
   ========================================================= */

module.exports = async function handler(req, res) {
  const method = String(req?.method || 'GET').toUpperCase();
  try {
    if (method === 'OPTIONS') {
      res.setHeader('Allow', 'GET, HEAD, OPTIONS');
      res.setHeader('Cache-Control', 'no-store');
      return res.status(204).end();
    }

    if (method !== 'GET' && method !== 'HEAD') {
      res.setHeader('Allow', 'GET, HEAD, OPTIONS');
      return sendJson(res, 405, { error: 'Método no permitido.' });
    }

    const query = req?.query || {};
    let title = clean(query.title, 260);
    let artist = clean(query.artist, 200);
    let album = clean(query.album, 180);

    if (req?.url) {
      try {
        const parsed = new URL(req.url, 'https://shunel.vercel.app');
        title ||= clean(parsed.searchParams.get('title'), 260);
        artist ||= clean(parsed.searchParams.get('artist'), 200);
        album ||= clean(parsed.searchParams.get('album'), 180);
      } catch { /* Keep parsed framework query values. */ }
    }

    if (!title) return sendJson(res, 400, { error: 'Falta el título de la canción.' });

    const identity = cleanTrackTitle(title, artist, album);
    title = identity.title;
    artist = identity.artist;
    album = identity.album;

    const key = getCacheKey(title, artist, album);
    const forceRefresh = ['1', 'true', 'yes'].includes(clean(query.refresh, 8).toLowerCase());
    const cached = forceRefresh ? null : readCache(key);
    if (cached) {
      setCacheHeaders(res, 200, Boolean(cached.artwork));
      if (method === 'HEAD') return res.status(200).end();
      return res.status(200).json(cached);
    }

    let task = pendingRequests.get(key);
    if (!task) {
      if (pendingRequests.size >= MAX_PENDING_REQUESTS) {
        return sendJson(res, 503, { error: 'El servicio está ocupado. Inténtalo de nuevo.', source: 'error' });
      }

      const deadline = Date.now() + TOTAL_BUDGET_MS;
      task = resolveMetadata(title, artist, album, deadline)
        .then(result => {
          writeCache(key, result.payload, result.ttl);
          return result.payload;
        })
        .finally(() => pendingRequests.delete(key));
      pendingRequests.set(key, task);
    }

    const payload = await task;
    setCacheHeaders(res, 200, Boolean(payload.artwork));
    if (method === 'HEAD') return res.status(200).end();
    return res.status(200).json(payload);
  } catch (error) {
    const status = Number(error?.statusCode) ||
      (error?.name === 'AbortError' || error?.code === 'ETIMEDOUT' ? 504 : 502);
    const safeStatus = status >= 400 && status <= 599 ? status : 500;
    let message = 'No se pudieron obtener los metadatos musicales.';
    if (safeStatus === 400) message = clean(error?.message, 180);
    else if (safeStatus === 503) message = 'MusicBrainz está temporalmente ocupado. Inténtalo de nuevo.';
    else if (safeStatus === 504) message = 'La búsqueda de portadas excedió el tiempo disponible.';

    if (method === 'HEAD') {
      setCacheHeaders(res, safeStatus, false);
      return res.status(safeStatus).end();
    }
    return sendJson(res, safeStatus, { error: message, source: 'error' });
  }
};
