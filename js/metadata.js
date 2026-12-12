/* =========================================================
   SHUNEL — METADATA CLIENT v4.3
   Frontend ES Module

   API: /api/metadata
   Local cache: shunel_metadata_v3:

   Public exports preserved:
   - getTrackMetadata(track, options = {})
   - enrichTrack(track, options = {})
   - metadataUtils
   ========================================================= */

/* =========================================================
   1. CONFIGURATION
   ========================================================= */

const API_ENDPOINT = '/api/metadata';
const CACHE_PREFIX = 'shunel_metadata_v3:';

const CACHE_TTL = Object.freeze({
  artwork: 7 * 24 * 60 * 60 * 1000,
  empty: 5 * 60 * 1000
});

const DEFAULT_TIMEOUT = 9000;
const MAX_TIMEOUT = 15000;
const MAX_CACHE_ENTRIES = 180;
const MAX_TITLE_LENGTH = 260;
const MAX_ARTIST_LENGTH = 200;
const MAX_ALBUM_LENGTH = 180;

const inFlightRequests = new Map();

/* =========================================================
   2. SAFE UTILITIES
   ========================================================= */

function clean(value, maxLength = 200) {
  if (value === null || value === undefined || typeof value === 'object') {
    return '';
  }

  return String(value)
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

function isValidArtwork(value) {
  if (typeof value !== 'string' || !value.trim()) return false;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password;
  } catch {
    return false;
  }
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isAbortSignal(value) {
  return value && typeof value === 'object' &&
    typeof value.addEventListener === 'function' &&
    typeof value.aborted === 'boolean';
}

/* =========================================================
   3. ARTIST RESOLUTION
   ========================================================= */

function normalizeArtistList(value) {
  if (!Array.isArray(value)) return '';
  return value.map(item => {
    if (typeof item === 'string') return clean(item, 100);
    if (isPlainObject(item)) return clean(item.name || item.artist?.name, 100);
    return '';
  }).filter(Boolean).join(', ');
}

function getTrackArtist(track) {
  if (!isPlainObject(track)) return '';

  // channelTitle identifies the uploader. Some search adapters mistakenly
  // copy it into track.artist, so reject any artist candidate that is the
  // same normalized value as the channel name.
  const channel = normalizeText(clean(track.channelTitle, MAX_ARTIST_LENGTH));
  const candidates = [
    clean(track.artist, MAX_ARTIST_LENGTH),
    clean(track.artistName, MAX_ARTIST_LENGTH),
    clean(track.artist_credit, MAX_ARTIST_LENGTH),
    normalizeArtistList(track.artists),
    clean(track.metadata?.artist, MAX_ARTIST_LENGTH),
    clean(track.metadata?.artistName, MAX_ARTIST_LENGTH)
  ].filter(Boolean);

  return candidates.find(candidate => {
    const normalized = normalizeText(candidate);
    return normalized && (!channel || normalized !== channel);
  }) || '';
}

/* =========================================================
   4. TITLE AND ALBUM EXTRACTION
   ========================================================= */

function splitArtistTitle(rawTitle, rawArtist, channelTitle = '') {
  let title = clean(rawTitle, MAX_TITLE_LENGTH);
  if (!title || rawArtist) return { title, artist: rawArtist };

  // If the uploader prepended its channel name, remove that label first.
  // Example: "Fan Channel - Bad Bunny - TURiSTA". The channel itself
  // must never be sent to MusicBrainz as the performer.
  const uploader = clean(channelTitle, 120);
  let uploaderWasPrefix = false;
  if (uploader) {
    const escapedUploader = uploader.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const uploaderPrefix = new RegExp('^' + escapedUploader + '\\s*[-–—:|/]+\\s*', 'i');
    if (uploaderPrefix.test(title)) {
      title = title.replace(uploaderPrefix, '').trim();
      uploaderWasPrefix = true;
    }
  }

  // Infer only from a clear "Artist - Track" title pattern.
  const match = title.match(/^([^|:–—-]{2,90})\s+[-–—]\s+(.{2,180})$/);
  if (!match) return { title, artist: uploaderWasPrefix ? uploader : '' };

  const possibleArtist = clean(match[1], 90);
  const possibleTitle = clean(match[2], 180);
  if (!possibleArtist || !possibleTitle) return { title, artist: '' };
  if (/^(official|audio|video|lyrics?|topic|vevo)$/i.test(possibleArtist)) {
    return { title, artist: '' };
  }

  return { title: possibleTitle, artist: possibleArtist };
}

function stripArtistPrefix(title, artist) {
  let result = title;
  const variants = [
    artist,
    ...String(artist || '').split(/\s*(?:,|&|\+|\/|\bfeat\.?\b|\bft\.?\b|\bwith\b|\band\b)\s*/i)
  ].map(value => clean(value, 120)).filter(Boolean).sort((a, b) => b.length - a.length);

  for (const variant of variants) {
    const escaped = variant.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const expression = new RegExp('^' + escaped + '\\s*[-–—:|/]+\\s*', 'i');
    if (expression.test(result)) {
      result = result.replace(expression, '').trim();
      break;
    }
  }
  return result;
}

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

function cleanTrackIdentity(rawTitle, rawArtist = '', rawAlbum = '', channelTitle = '') {
  const originalTitle = clean(rawTitle, MAX_TITLE_LENGTH);
  let artist = clean(rawArtist, MAX_ARTIST_LENGTH);
  let title = originalTitle;
  let album = clean(rawAlbum, MAX_ALBUM_LENGTH);

  if (!title) return { title: '', artist, album, originalTitle };

  const inferred = splitArtistTitle(title, artist, channelTitle);
  title = inferred.title;
  artist = inferred.artist;
  title = stripArtistPrefix(title, artist);

  // Avoid interpreting every standalone capital I as an album separator.
  const separator = title.match(/\s+(?:\||｜)\s+(?=[A-ZÁÉÍÓÚÑ0-9])/);
  if (separator) {
    const possibleAlbum = title.slice(separator.index + separator[0].length).trim();
    if (!album && possibleAlbum) album = possibleAlbum;
    title = title.slice(0, separator.index).trim();
  }

  title = removeVideoDecorations(title)
    .replace(/\s+/g, ' ')
    .replace(/^[\s\-–—:|]+|[\s\-–—:|]+$/g, '')
    .trim();

  album = album
    .replace(/\s*[\[(].*?[\])]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  return {
    title: title || originalTitle,
    artist,
    album,
    originalTitle
  };
}

/* =========================================================
   5. VERSIONED LOCAL CACHE
   ========================================================= */

function createCacheKey(title, artist, album) {
  return [normalizeText(title), normalizeArtist(artist), normalizeText(album)].join('::');
}

function getStorage() {
  try {
    return typeof localStorage !== 'undefined' ? localStorage : null;
  } catch {
    return null;
  }
}

function readCache(key) {
  const storage = getStorage();
  if (!storage) return null;

  try {
    const raw = storage.getItem(CACHE_PREFIX + key);
    if (!raw) return null;
    const entry = JSON.parse(raw);

    if (!isPlainObject(entry) || !Number.isFinite(entry.expiresAt) || !isPlainObject(entry.data)) {
      storage.removeItem(CACHE_PREFIX + key);
      return null;
    }

    if (Date.now() >= entry.expiresAt) {
      storage.removeItem(CACHE_PREFIX + key);
      return null;
    }

    return entry.data;
  } catch {
    try { storage.removeItem(CACHE_PREFIX + key); } catch { /* Storage may be blocked. */ }
    return null;
  }
}

function writeCache(key, data, ttl) {
  const storage = getStorage();
  if (!storage) return;

  try {
    storage.setItem(CACHE_PREFIX + key, JSON.stringify({
      version: 3,
      savedAt: Date.now(),
      expiresAt: Date.now() + ttl,
      data
    }));
    pruneCache(storage);
  } catch {
    // Quota errors must never interrupt playback.
  }
}

function pruneCache(storage) {
  try {
    const entries = [];
    for (let index = 0; index < storage.length; index++) {
      const key = storage.key(index);
      if (!key || !key.startsWith(CACHE_PREFIX)) continue;
      try {
        const value = JSON.parse(storage.getItem(key));
        entries.push({ key, savedAt: Number(value?.savedAt) || 0 });
      } catch {
        storage.removeItem(key);
      }
    }

    if (entries.length <= MAX_CACHE_ENTRIES) return;
    entries.sort((a, b) => a.savedAt - b.savedAt);
    for (const entry of entries.slice(0, entries.length - MAX_CACHE_ENTRIES)) {
      storage.removeItem(entry.key);
    }
  } catch {
    // Cache maintenance is optional.
  }
}

/* =========================================================
   6. REQUEST ERRORS AND HTTP
   ========================================================= */

function createAbortError(message = 'La petición fue cancelada.') {
  const error = new Error(message);
  error.name = 'AbortError';
  return error;
}

function createTimeoutError() {
  const error = new Error('La consulta de metadatos excedió el tiempo disponible.');
  error.name = 'TimeoutError';
  error.code = 'ETIMEDOUT';
  return error;
}

function createHttpError(status, message = '') {
  const error = new Error(message || 'La API de metadatos respondió con HTTP ' + status);
  error.name = 'HttpError';
  error.status = status;
  return error;
}

async function requestMetadata(url, options = {}) {
  const timeout = Math.max(1000, Math.min(Number(options.timeout) || DEFAULT_TIMEOUT, MAX_TIMEOUT));
  const controller = new AbortController();
  const externalSignal = isAbortSignal(options.signal) ? options.signal : null;
  let timedOut = false;

  const relayAbort = () => controller.abort();
  if (externalSignal?.aborted) throw createAbortError();
  externalSignal?.addEventListener('abort', relayAbort, { once: true });

  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeout);

  try {
    const response = await fetch(url, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal: controller.signal
    });

    const body = await response.text();
    if (!response.ok) {
      let message = '';
      try { message = clean(JSON.parse(body)?.error, 180); } catch { /* Non-JSON error body. */ }
      throw createHttpError(response.status, message);
    }

    let data;
    try {
      data = JSON.parse(body);
    } catch {
      const error = new Error('La API devolvió una respuesta JSON inválida.');
      error.name = 'InvalidResponseError';
      throw error;
    }

    if (!isPlainObject(data)) {
      const error = new Error('La API devolvió un formato de respuesta inesperado.');
      error.name = 'InvalidResponseError';
      throw error;
    }
    return data;
  } catch (error) {
    if (externalSignal?.aborted) throw createAbortError();
    if (timedOut || (error?.name === 'AbortError' && !externalSignal?.aborted)) throw createTimeoutError();
    throw error;
  } finally {
    clearTimeout(timer);
    externalSignal?.removeEventListener('abort', relayAbort);
  }
}

/* =========================================================
   7. API RESPONSE VALIDATION
   ========================================================= */

function normalizeApiResponse(data, identity, artist) {
  if (typeof data.artwork !== 'string' || typeof data.title !== 'string') {
    const error = new Error('La respuesta de metadatos no contiene los campos necesarios.');
    error.name = 'InvalidResponseError';
    throw error;
  }

  const artwork = isValidArtwork(data.artwork) ? data.artwork.trim() : '';
  const responseArtist = clean(data.artist || artist || identity.artist, MAX_ARTIST_LENGTH);

  return {
    title: clean(data.title, 180) || identity.title,
    artist: responseArtist,
    album: clean(data.album || identity.album, MAX_ALBUM_LENGTH),
    date: clean(data.date, 30),
    artwork,
    musicbrainzId: clean(data.musicbrainzId, 60),
    source: artwork && data.source === 'musicbrainz-cover-art-archive'
      ? data.source
      : artwork ? 'musicbrainz-cover-art-archive' : 'none',
    found: Boolean(artwork)
  };
}

/* =========================================================
   8. API URL
   ========================================================= */

function buildApiUrl(identity, forceRefresh = false) {
  const parameters = new URLSearchParams();
  parameters.set('title', identity.title);
  if (identity.artist) parameters.set('artist', identity.artist);
  if (identity.album) parameters.set('album', identity.album);
  if (forceRefresh) parameters.set('refresh', '1');
  return API_ENDPOINT + '?' + parameters.toString();
}

/* =========================================================
   9. METADATA LOOKUP + SAFE REQUEST DEDUPLICATION
   ========================================================= */

export async function getTrackMetadata(track, options = {}) {
  if (!isPlainObject(track)) return null;
  if (!isPlainObject(options)) options = {};

  const rawTitle = clean(
    track.title || track.name || track.trackName || track.videoTitle || '',
    MAX_TITLE_LENGTH
  );
  const artist = getTrackArtist(track);
  const identity = cleanTrackIdentity(
    rawTitle,
    artist,
    track.album || track.metadata?.album || '',
    track.channelTitle || ''
  );

  if (!identity.title) return null;

  const cacheKey = createCacheKey(identity.title, identity.artist, identity.album);
  const forceRefresh = Boolean(options.forceRefresh || options.refresh);

  if (!forceRefresh) {
    const cached = readCache(cacheKey);
    if (cached) return { ...cached, cached: true };
  }

  const url = buildApiUrl(identity, forceRefresh);
  const signal = isAbortSignal(options.signal) ? options.signal : null;

  // Do not share a cancellable request: one caller must not cancel another caller's work.
  if (!signal && !forceRefresh && inFlightRequests.has(cacheKey)) {
    const shared = await inFlightRequests.get(cacheKey);
    return { ...shared, cached: false, shared: true };
  }

  const request = (async () => {
    const data = await requestMetadata(url, {
      signal,
      timeout: options.timeout
    });
    const result = normalizeApiResponse(data, identity, identity.artist);
    writeCache(cacheKey, result, result.artwork ? CACHE_TTL.artwork : CACHE_TTL.empty);
    return result;
  })();

  if (!signal && !forceRefresh) {
    inFlightRequests.set(cacheKey, request);
    try {
      return { ...(await request), cached: false };
    } finally {
      if (inFlightRequests.get(cacheKey) === request) inFlightRequests.delete(cacheKey);
    }
  }

  return { ...(await request), cached: false };
}

/* =========================================================
   10. TRACK ENRICHMENT
   ========================================================= */

export async function enrichTrack(track, options = {}) {
  if (!isPlainObject(track)) return track;
  if (!isPlainObject(options)) options = {};

  const metadata = await getTrackMetadata(track, options);
  if (!metadata) return track;

  const previousMetadata = isPlainObject(track.metadata) ? track.metadata : {};
  const existingArtwork = clean(
    track.artwork || track.thumbnail || track.cover ||
    previousMetadata.artwork || previousMetadata.thumbnail || '',
    1200
  );

  const artwork = metadata.artwork || existingArtwork;
  const existingArtist = getTrackArtist(track);

  return {
    ...track,
    title: track.title || metadata.title,
    artist: existingArtist || metadata.artist || '',
    album: metadata.album || track.album || previousMetadata.album || '',
    artwork,
    metadata: {
      ...previousMetadata,
      title: metadata.title,
      artist: metadata.artist || existingArtist,
      album: metadata.album,
      date: metadata.date,
      artwork: metadata.artwork,
      musicbrainzId: metadata.musicbrainzId,
      artworkSource: metadata.source,
      artworkFound: metadata.found,
      metadataCheckedAt: Date.now()
    }
  };
}

/* =========================================================
   11. INTERNAL UTILITIES
   ========================================================= */

export const metadataUtils = Object.freeze({
  cleanTrackIdentity,
  splitArtistTitle,
  normalizeText,
  normalizeArtist,
  getTrackArtist,
  isValidArtwork
});
