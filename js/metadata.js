
/* ==========================================================================
   SHUNEL — METADATA ENGINE v8.0
   Advanced Music Metadata Resolution
   Frontend ES Module

   Architecture:
   - Spotify-inspired metadata resolution principles
   - Strict track identity normalization
   - Artist and collaboration resolution
   - Intelligent metadata caching
   - True LRU memory cache
   - Persistent localStorage cache
   - Safe request deduplication
   - Independent subscriber cancellation
   - Global request deadlines
   - Exponential backoff with jitter
   - Retry-After support
   - Exclusive HALF_OPEN circuit breaker
   - Strict API response validation
   - Playback-safe track enrichment
   - Detailed diagnostics

   API:
   /api/metadata

   CACHE:
   shunel_metadata_v3:

   PUBLIC API — PRESERVED:
   - getTrackMetadata(track, options = {})
   - enrichTrack(track, options = {})
   - metadataUtils

   ADDITIONAL EXPORTS:
   - clearMetadataCache()
   - getMetadataDiagnostics()

   Compatibility:
   - app.js
   - artwork.js
   - player.js
   - library.js
   - queue.js

   No external dependencies.
========================================================================== */


/* ==========================================================================
   1. CONFIGURATION
========================================================================== */

const CONFIG = Object.freeze({
  endpoint: '/api/metadata',

  cachePrefix: 'shunel_metadata_v3:',
  cacheVersion: 3,

  cache: Object.freeze({
    positiveTTL: 7 * 24 * 60 * 60 * 1000,
    negativeTTL: 5 * 60 * 1000,
    maxEntries: 180,
    maxEntryBytes: 32 * 1024
  }),

  request: Object.freeze({
    defaultTimeout: 9000,
    minTimeout: 1000,
    maxTimeout: 15000,
    maxRetries: 2,
    maxRetryDelay: 4000,
    maxResponseBytes: 256 * 1024
  }),

  circuit: Object.freeze({
    failureThreshold: 4,
    cooldown: 20000
  }),

  limits: Object.freeze({
    title: 260,
    artist: 200,
    album: 180,
    date: 30,
    identifier: 64,
    artworkUrl: 2048
  }),

  diagnostics: Object.freeze({
    maxErrorLength: 250
  })
});

const API_ENDPOINT = CONFIG.endpoint;
const CACHE_PREFIX = CONFIG.cachePrefix;
const CACHE_VERSION = CONFIG.cacheVersion;

const CACHE_TTL = Object.freeze({
  artwork: CONFIG.cache.positiveTTL,
  empty: CONFIG.cache.negativeTTL
});

const DEFAULT_TIMEOUT = CONFIG.request.defaultTimeout;
const MIN_TIMEOUT = CONFIG.request.minTimeout;
const MAX_TIMEOUT = CONFIG.request.maxTimeout;

const MAX_RETRIES = CONFIG.request.maxRetries;
const MAX_RETRY_DELAY = CONFIG.request.maxRetryDelay;
const MAX_CACHE_ENTRIES = CONFIG.cache.maxEntries;

const MAX_TITLE_LENGTH = CONFIG.limits.title;
const MAX_ARTIST_LENGTH = CONFIG.limits.artist;
const MAX_ALBUM_LENGTH = CONFIG.limits.album;

const MAX_ERROR_BODY_PREVIEW = 512;

const CIRCUIT_FAILURE_THRESHOLD = CONFIG.circuit.failureThreshold;
const CIRCUIT_COOLDOWN_MS = CONFIG.circuit.cooldown;

const RETRYABLE_CLIENT_STATUS = new Set([408, 425, 429]);

const inFlightRequests = new Map();
const memoryCache = new Map();

let memoryIndexLoaded = false;
let latencySamples = 0;

const circuitBreaker = {
  state: 'CLOSED',
  consecutiveFailures: 0,
  openedAt: 0,
  nextAttemptAt: 0,
  probeInFlight: false
};


/* ==========================================================================
   2. DIAGNOSTICS
========================================================================== */

const diagnostics = {
  version: '8.0.0',

  requestsTotal: 0,
  httpRequestsTotal: 0,
  requestsDeduplicated: 0,
  requestsRetried: 0,
  requestsAborted: 0,
  requestsFailed: 0,
  requestsSucceeded: 0,
  requestsCircuitBlocked: 0,

  http2xx: 0,
  http4xxErrors: 0,
  http5xxErrors: 0,

  timeoutErrors: 0,
  networkErrors: 0,
  validationErrors: 0,
  storageErrors: 0,

  cacheHits: 0,
  cacheMisses: 0,
  cacheEvictions: 0,
  positiveCacheHits: 0,
  negativeCacheHits: 0,

  fallbackRequests: 0,
  artworkFound: 0,
  artworkMissing: 0,

  avgLatencyMs: 0,
  lastLatencyMs: 0,

  lastStatus: null,
  lastError: null,
  lastRequestAt: null,
  lastSuccessAt: null,
  lastCacheHitAt: null,

  circuitOpens: 0
};


/* ==========================================================================
   3. SAFE UTILITIES
========================================================================== */

function clean(value, maxLength = 200) {
  if (typeof value !== 'string' && typeof value !== 'number') {
    return '';
  }

  if (typeof value === 'number' && !Number.isFinite(value)) {
    return '';
  }

  const limit = Number.isFinite(maxLength) && maxLength > 0
    ? Math.floor(maxLength)
    : 0;

  if (!limit) return '';

  return String(value)
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, limit);
}


function normalizeText(value) {
  if (typeof value !== 'string' && typeof value !== 'number') {
    return '';
  }

  return String(value)
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/\$/g, 's')
    .replace(/&/g, ' and ')
    .replace(/['’`]/g, '')
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}


function normalizeArtist(value) {
  const base = normalizeText(value);

  if (!base) return '';

  const stripped = base
    .replace(
      /(?:^|\s)(?:official|topic|vevo|records?|channel|hd|hq|letras?|lyrics?)(?=\s|$)/g,
      ' '
    )
    .replace(/\s+/g, ' ')
    .trim();

  return stripped || base;
}


function isPlainObject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }

  const prototype = Object.getPrototypeOf(value);

  return (
    prototype === Object.prototype ||
    prototype === null
  );
}


function isAbortSignal(value) {
  return Boolean(
    value &&
    typeof value === 'object' &&
    typeof value.addEventListener === 'function' &&
    typeof value.removeEventListener === 'function' &&
    typeof value.aborted === 'boolean'
  );
}


function safeNumber(value, fallback = 0) {
  const number = Number(value);

  return Number.isFinite(number)
    ? number
    : fallback;
}


function safeTimestamp(value, fallback = Date.now()) {
  const timestamp = safeNumber(value, fallback);

  if (timestamp <= 0 || timestamp > Date.now() + 86400000) {
    return fallback;
  }

  return timestamp;
}


function safeJsonSize(value) {
  try {
    return new Blob([JSON.stringify(value)]).size;
  } catch {
    return Infinity;
  }
}


function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}


function isTopicChannel(value) {
  return /\s+-\s+topic$/i.test(clean(value, 200));
}


function stripTopicSuffix(value) {
  return clean(value, 200)
    .replace(/\s+-\s+topic$/i, '')
    .trim();
}


function createAbortError(message = 'La petición fue cancelada.') {
  const error = new Error(message);
  error.name = 'AbortError';
  return error;
}


function createTimeoutError(
  message = 'La consulta de metadatos excedió el tiempo disponible.'
) {
  const error = new Error(message);

  error.name = 'TimeoutError';
  error.code = 'ETIMEDOUT';

  return error;
}


function createHttpError(status, message = '', extra = {}) {
  const isServer = status >= 500 && status <= 599;

  const error = new Error(
    message ||
    (
      isServer
        ? `Error interno del servidor de metadatos (HTTP ${status}).`
        : `La API de metadatos respondió con HTTP ${status}.`
    )
  );

  error.name = 'HttpError';
  error.status = status;
  error.isServerError = isServer;
  error.retryable = isRetryableStatus(status);

  if (extra.contentType) {
    error.contentType = extra.contentType;
  }

  return error;
}


function createInvalidResponseError(message) {
  const error = new Error(message);
  error.name = 'InvalidResponseError';
  return error;
}


function createCircuitOpenError() {
  const remaining = Math.max(
    1,
    Math.ceil((circuitBreaker.nextAttemptAt - Date.now()) / 1000)
  );

  const error = new Error(
    `Servicio de metadatos temporalmente pausado. Reintento en ${remaining}s.`
  );

  error.name = 'CircuitOpenError';
  error.retryAfterMs = Math.max(
    0,
    circuitBreaker.nextAttemptAt - Date.now()
  );

  return error;
}


function isRetryableStatus(status) {
  return (
    RETRYABLE_CLIENT_STATUS.has(status) ||
    (status >= 500 && status <= 599)
  );
}


function recordLatency(ms) {
  if (!Number.isFinite(ms) || ms < 0) return;

  latencySamples += 1;

  diagnostics.lastLatencyMs = Math.round(ms);

  diagnostics.avgLatencyMs = Math.round(
    diagnostics.avgLatencyMs +
    (ms - diagnostics.avgLatencyMs) / latencySamples
  );
}


function updateLastError(error) {
  diagnostics.lastError = clean(
    error?.message || 'Error desconocido',
    CONFIG.diagnostics.maxErrorLength
  );
}


/* ==========================================================================
   4. ARTWORK VALIDATION
========================================================================== */

function isPrivateOrLocalHostname(hostname) {
  const host = String(hostname || '')
    .toLowerCase()
    .replace(/^\[|\]$/g, '');

  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host === '::1' ||
    host === '0.0.0.0'
  ) {
    return true;
  }

  if (
    host.startsWith('fc') ||
    host.startsWith('fd') ||
    host.startsWith('fe80:')
  ) {
    return true;
  }

  const match = host.match(
    /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/
  );

  if (!match) return false;

  const [, a, b, c, d] = match.map(Number);

  if ([a, b, c, d].some(part => part < 0 || part > 255)) {
    return true;
  }

  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 192 && b === 0 && c === 0) ||
    (a === 198 && (b === 18 || b === 19)) ||
    (a === 198 && b === 51 && c === 100) ||
    (a === 203 && b === 0 && c === 113) ||
    (a >= 224)
  );
}


function isValidArtwork(value) {
  if (typeof value !== 'string') return false;

  const trimmed = value.trim();

  if (
    !trimmed ||
    trimmed.length > CONFIG.limits.artworkUrl
  ) {
    return false;
  }

  try {
    const url = new URL(trimmed);

    return (
      url.protocol === 'https:' &&
      Boolean(url.hostname) &&
      !isPrivateOrLocalHostname(url.hostname) &&
      !url.username &&
      !url.password &&
      !url.port.match(/^(?:0|22|23|25|53|445|3306|5432|6379|27017)$/)
    );
  } catch {
    return false;
  }
}


/* ==========================================================================
   5. ARTIST RESOLUTION
========================================================================== */

function normalizeArtistList(value) {
  if (!Array.isArray(value)) return '';

  const artists = value
    .map(item => {
      if (typeof item === 'string') {
        return clean(item, 100);
      }

      if (!isPlainObject(item)) return '';

      const nested = isPlainObject(item.artist)
        ? item.artist.name
        : '';

      return clean(
        item.name ||
        nested ||
        item.artistName ||
        '',
        100
      );
    })
    .filter(Boolean);

  return [...new Set(artists)].join(', ');
}


function normalizeArtistCredit(value) {
  if (typeof value === 'string') {
    return clean(value, MAX_ARTIST_LENGTH);
  }

  if (!Array.isArray(value)) {
    if (!isPlainObject(value)) return '';

    return clean(
      value.name ||
      value.artist?.name ||
      '',
      MAX_ARTIST_LENGTH
    );
  }

  return value
    .map(item => {
      if (typeof item === 'string') {
        return clean(item, 100);
      }

      if (!isPlainObject(item)) return '';

      const artist = clean(
        item.name ||
        item.artist?.name ||
        '',
        100
      );

      const joinphrase = clean(item.joinphrase || '', 30);

      return artist + joinphrase;
    })
    .join('')
    .trim()
    .slice(0, MAX_ARTIST_LENGTH);
}


function getTrackArtist(track) {
  if (!isPlainObject(track)) return '';

  const rawChannel = clean(
    track.channelTitle,
    MAX_ARTIST_LENGTH
  );

  const channel = normalizeText(rawChannel);

  const candidates = [
    clean(track.artist, MAX_ARTIST_LENGTH),
    clean(track.artistName, MAX_ARTIST_LENGTH),
    normalizeArtistCredit(track.artist_credit),
    normalizeArtistCredit(track.artistCredit),
    normalizeArtistList(track.artists),
    clean(track.metadata?.artist, MAX_ARTIST_LENGTH),
    clean(track.metadata?.artistName, MAX_ARTIST_LENGTH)
  ].filter(Boolean);

  const matched = candidates.find(candidate => {
    const normalized = normalizeText(candidate);

    if (!normalized) return false;

    if (!channel) return true;

    return (
      normalized !== channel ||
      isTopicChannel(rawChannel)
    );
  });

  if (matched) {
    return stripTopicSuffix(matched);
  }

  if (isTopicChannel(rawChannel)) {
    return stripTopicSuffix(rawChannel);
  }

  return '';
}


/* ==========================================================================
   6. TITLE INTELLIGENCE
========================================================================== */

function splitArtistTitle(rawTitle, rawArtist, channelTitle = '') {
  let title = clean(rawTitle, MAX_TITLE_LENGTH);

  const artist = stripTopicSuffix(rawArtist);

  if (!title || artist) {
    return { title, artist };
  }

  const uploader = clean(channelTitle, 120);
  let uploaderWasPrefix = false;

  if (uploader) {
    const expression = new RegExp(
      '^' + escapeRegExp(uploader) + '\\s*[-–—:|/]+\\s*',
      'i'
    );

    if (expression.test(title)) {
      title = title.replace(expression, '').trim();
      uploaderWasPrefix = true;
    }
  }

  const match =
    title.match(/^([^|:–—]{2,90}?)\s+[-–—]\s+(.{2,180})$/) ||
    title.match(/^([\p{L}\p{N}\s.&-]{2,60}?)[-–—](.{2,160})$/u);

  if (!match) {
    return {
      title,
      artist:
        isTopicChannel(uploader) && !uploaderWasPrefix
          ? stripTopicSuffix(uploader)
          : ''
    };
  }

  const possibleArtist = clean(match[1], 90);
  const possibleTitle = clean(match[2], 180);

  if (!possibleArtist || !possibleTitle) {
    return { title, artist: '' };
  }

  if (
    /^(official|audio|video|lyrics?|letra|topic|vevo|hd|4k)$/i.test(
      possibleArtist
    )
  ) {
    return { title, artist: '' };
  }

  return {
    title: possibleTitle,
    artist: possibleArtist
  };
}


function stripArtistPrefix(title, artist) {
  let result = clean(title, MAX_TITLE_LENGTH);

  const variants = [
    artist,
    ...String(artist || '').split(
      /\s*(?:,|&|\+|\/|\bfeat\.?\b|\bft\.?\b|\bwith\b|\band\b|\bx\b)\s*/i
    )
  ]
    .map(value => clean(value, 120))
    .filter(Boolean)
    .sort((a, b) => b.length - a.length);

  for (const variant of variants) {
    const expression = new RegExp(
      '^' + escapeRegExp(variant) + '\\s*[-–—:|/]+\\s*',
      'i'
    );

    if (expression.test(result)) {
      result = result.replace(expression, '').trim();
      break;
    }
  }

  return result;
}


function extractFeaturedFromTitle(title) {
  let result = String(title || '');
  const featured = [];

  result = result.replace(
    /\s*[\[(]\s*(?:feat\.?|ft\.?|featuring|with|con)\s+([^\]\)]+)[\])]/gi,
    (_, names) => {
      featured.push(clean(names, 120));
      return ' ';
    }
  );

  result = result.replace(
    /\s+(?:feat\.?|ft\.?|featuring)\s+([^|(\[]+)$/i,
    (_, names) => {
      featured.push(clean(names, 120));
      return '';
    }
  );

  return {
    title: result.replace(/\s+/g, ' ').trim(),
    featured: [...new Set(featured.filter(Boolean))].join(', ')
  };
}


function removeVideoDecorations(value) {
  const labels = [
    'official music video',
    'official lyric video',
    'official visualizer',
    'official audio',
    'official video',
    'video oficial',
    'audio oficial',
    'lyric video',
    'music video',
    'videoclip oficial',
    'videoclip',
    'con letra',
    'letra oficial',
    'subtitulado',
    'sub espanol',
    'sub español',
    'visualizer',
    'lyrics',
    'lyric',
    'letra',
    'official',
    'video',
    'audio',
    'explicit',
    'clean version',
    'radio edit',
    'hd',
    '4k',
    'hq'
  ].join('|');

  let result = String(value || '');

  result = result.replace(
    new RegExp(
      '\\s*[\\[(][^\\])]*(?:' + labels + ')[^\\])]*[\\])]\\s*',
      'gi'
    ),
    ' '
  );

  result = result.replace(
    /\s*[\[(]\s*(?:prod\.?\s*(?:by)?\s+[^\]\)]+)[\])]/gi,
    ' '
  );

  result = result.replace(
    new RegExp('\\s+(?:' + labels + ')\\s*$', 'i'),
    ''
  );

  result = result.replace(/\s*#[\p{L}\p{N}_]+/gu, ' ');

  return result.replace(/\s+/g, ' ').trim();
}


function extractVersion(title) {
  const patterns = [
    /\b(remix)\b/i,
    /\b(live)\b/i,
    /\b(acoustic)\b/i,
    /\b(instrumental)\b/i,
    /\b(remastered(?:\s+\d{4})?)\b/i,
    /\b(extended mix)\b/i,
    /\b(sped up)\b/i,
    /\b(slowed(?:\s*[\+\-]?\s*reverb)?)\b/i,
    /\b(karaoke)\b/i,
    /\b(demo)\b/i,
    /\b(radio edit)\b/i
  ];

  for (const pattern of patterns) {
    const match = String(title || '').match(pattern);

    if (match) {
      return clean(match[1], 60).toLowerCase();
    }
  }

  return '';
}


function cleanTrackIdentity(
  rawTitle,
  rawArtist = '',
  rawAlbum = '',
  channelTitle = ''
) {
  const originalTitle = clean(
    rawTitle,
    MAX_TITLE_LENGTH
  );

  let artist = clean(
    rawArtist,
    MAX_ARTIST_LENGTH
  );

  let title = originalTitle;

  let album = clean(
    rawAlbum,
    MAX_ALBUM_LENGTH
  );

  if (!title) {
    return {
      title: '',
      artist,
      album,
      originalTitle,
      featured: '',
      version: ''
    };
  }

  const inferred = splitArtistTitle(
    title,
    artist,
    channelTitle
  );

  title = inferred.title;
  artist = inferred.artist;

  title = stripArtistPrefix(title, artist);

  const separator = title.match(
    /\s+(?:\||｜)\s+(?=[\p{L}\p{N}])/u
  );

  if (separator) {
    const possibleAlbum = title
      .slice(separator.index + separator[0].length)
      .trim();

    if (!album && possibleAlbum) {
      album = possibleAlbum;
    }

    title = title.slice(0, separator.index).trim();
  }

  const featuredData = extractFeaturedFromTitle(title);

  title = removeVideoDecorations(featuredData.title)
    .replace(/\s+/g, ' ')
    .replace(/^[\s\-–—:|]+|[\s\-–—:|]+$/g, '')
    .trim();

  album = removeVideoDecorations(album)
    .replace(/\s*[\[(].*?[\])]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  return {
    title: title || originalTitle,
    artist,
    album,
    originalTitle,
    featured: featuredData.featured,
    version: extractVersion(originalTitle)
  };
}


/* ==========================================================================
   7. TRACK IDENTITY AND MATCHING
========================================================================== */

function createCacheKey(title, artist, album) {
  return [
    normalizeText(title),
    normalizeArtist(artist),
    normalizeText(album)
  ].join('::');
}


function createIdentityFingerprint(identity) {
  return [
    normalizeText(identity.title),
    normalizeArtist(identity.artist),
    normalizeText(identity.album),
    normalizeText(identity.version)
  ].join('::');
}


function calculateTextSimilarity(a, b) {
  const first = normalizeText(a);
  const second = normalizeText(b);

  if (!first || !second) return 0;
  if (first === second) return 1;

  const firstTokens = new Set(first.split(' '));
  const secondTokens = new Set(second.split(' '));

  const intersection = [...firstTokens]
    .filter(token => secondTokens.has(token))
    .length;

  const union = new Set([
    ...firstTokens,
    ...secondTokens
  ]).size;

  return union ? intersection / union : 0;
}


function compareTrackIdentity(first, second) {
  if (!isPlainObject(first) || !isPlainObject(second)) {
    return {
      score: 0,
      exact: false,
      confidence: 'none'
    };
  }

  const titleScore = calculateTextSimilarity(
    first.title,
    second.title
  );

  const artistScore = calculateTextSimilarity(
    first.artist,
    second.artist
  );

  const albumScore = first.album && second.album
    ? calculateTextSimilarity(first.album, second.album)
    : 0;

  const hasAlbum = Boolean(first.album && second.album);

  const score = (
    titleScore * 0.55 +
    artistScore * 0.35 +
    albumScore * 0.10
  );

  const exact =
    normalizeText(first.title) === normalizeText(second.title) &&
    normalizeArtist(first.artist) === normalizeArtist(second.artist);

  return {
    score: Number(score.toFixed(4)),
    titleScore,
    artistScore,
    albumScore,
    exact,
    confidence:
      score >= 0.95 ? 'high' :
      score >= 0.78 ? 'medium' :
      score >= 0.50 ? 'low' :
      'none'
  };
}


/* ==========================================================================
   8. STORAGE ACCESS
========================================================================== */

function getStorage() {
  try {
    return typeof localStorage !== 'undefined'
      ? localStorage
      : null;
  } catch {
    diagnostics.storageErrors += 1;
    return null;
  }
}


function removeStorageKey(storage, key) {
  if (!storage) return;

  try {
    storage.removeItem(CACHE_PREFIX + key);
  } catch {
    diagnostics.storageErrors += 1;
  }
}


function touchCacheEntry(key, entry) {
  entry.lastAccessedAt = Date.now();

  memoryCache.delete(key);
  memoryCache.set(key, entry);
}


function validateCachedData(data) {
  if (!isPlainObject(data)) return false;

  if (
    typeof data.title !== 'string' ||
    typeof data.artist !== 'string' ||
    typeof data.album !== 'string' ||
    typeof data.artwork !== 'string' ||
    typeof data.found !== 'boolean'
  ) {
    return false;
  }

  if (data.artwork && !isValidArtwork(data.artwork)) {
    return false;
  }

  return true;
}


/* ==========================================================================
   9. LRU CACHE
========================================================================== */

function ensureMemoryIndex() {
  if (memoryIndexLoaded) return;

  memoryIndexLoaded = true;

  const storage = getStorage();

  if (!storage) return;

  const now = Date.now();

  try {
    const storageKeys = [];

    for (let i = 0; i < storage.length; i += 1) {
      const fullKey = storage.key(i);

      if (
        fullKey &&
        fullKey.startsWith(CACHE_PREFIX)
      ) {
        storageKeys.push(fullKey);
      }
    }

    const invalidKeys = [];
    const loadedEntries = [];

    for (const fullKey of storageKeys) {
      const shortKey = fullKey.slice(CACHE_PREFIX.length);

      try {
        const raw = storage.getItem(fullKey);

        if (!raw) {
          invalidKeys.push(fullKey);
          continue;
        }

        const entry = JSON.parse(raw);

        if (
          !isPlainObject(entry) ||
          entry.version !== CACHE_VERSION ||
          !Number.isFinite(entry.expiresAt) ||
          !isPlainObject(entry.data) ||
          !validateCachedData(entry.data) ||
          now >= entry.expiresAt
        ) {
          invalidKeys.push(fullKey);
          continue;
        }

        loadedEntries.push([
          shortKey,
          {
            savedAt: safeTimestamp(entry.savedAt, now),
            lastAccessedAt: safeTimestamp(
              entry.lastAccessedAt || entry.savedAt,
              now
            ),
            expiresAt: entry.expiresAt,
            data: entry.data
          }
        ]);

      } catch {
        invalidKeys.push(fullKey);
      }
    }

    loadedEntries.sort(
      (a, b) =>
        a[1].lastAccessedAt - b[1].lastAccessedAt
    );

    for (const [key, entry] of loadedEntries) {
      memoryCache.set(key, entry);
    }

    for (const fullKey of invalidKeys) {
      try {
        storage.removeItem(fullKey);
        diagnostics.cacheEvictions += 1;
      } catch {
        diagnostics.storageErrors += 1;
      }
    }

    pruneMemoryAndStorage(storage);

  } catch {
    diagnostics.storageErrors += 1;
  }
}


function pruneMemoryAndStorage(storage = getStorage()) {
  if (memoryCache.size <= MAX_CACHE_ENTRIES) return;

  const excess = memoryCache.size - MAX_CACHE_ENTRIES;

  const oldestKeys = [
    ...memoryCache.keys()
  ].slice(0, excess);

  for (const key of oldestKeys) {
    memoryCache.delete(key);
    removeStorageKey(storage, key);

    diagnostics.cacheEvictions += 1;
  }
}


function readCache(key) {
  ensureMemoryIndex();

  const entry = memoryCache.get(key);

  if (!entry) {
    diagnostics.cacheMisses += 1;
    return null;
  }

  if (
    !Number.isFinite(entry.expiresAt) ||
    Date.now() >= entry.expiresAt ||
    !validateCachedData(entry.data)
  ) {
    memoryCache.delete(key);
    removeStorageKey(getStorage(), key);

    diagnostics.cacheEvictions += 1;
    diagnostics.cacheMisses += 1;

    return null;
  }

  touchCacheEntry(key, entry);

  diagnostics.cacheHits += 1;
  diagnostics.lastCacheHitAt = Date.now();

  if (entry.data.found) {
    diagnostics.positiveCacheHits += 1;
  } else {
    diagnostics.negativeCacheHits += 1;
  }

  return entry.data;
}


function writeCache(key, data, ttl) {
  ensureMemoryIndex();

  if (!validateCachedData(data)) {
    diagnostics.validationErrors += 1;
    return false;
  }

  const now = Date.now();

  const record = {
    version: CACHE_VERSION,
    savedAt: now,
    lastAccessedAt: now,
    expiresAt: now + ttl,
    data
  };

  if (
    safeJsonSize(record) >
    CONFIG.cache.maxEntryBytes
  ) {
    diagnostics.storageErrors += 1;
    return false;
  }

  memoryCache.delete(key);
  memoryCache.set(key, record);

  pruneMemoryAndStorage();

  const storage = getStorage();

  if (!storage) return true;

  const serialized = JSON.stringify(record);

  try {
    storage.setItem(
      CACHE_PREFIX + key,
      serialized
    );

    return true;

  } catch {
    diagnostics.storageErrors += 1;

    // Limpieza limitada de entradas antiguas.
    const candidates = [
      ...memoryCache.keys()
    ].filter(candidate => candidate !== key);

    const count = Math.max(
      1,
      Math.ceil(candidates.length * 0.25)
    );

    for (const candidate of candidates.slice(0, count)) {
      removeStorageKey(storage, candidate);
    }

    try {
      storage.setItem(
        CACHE_PREFIX + key,
        serialized
      );

      return true;

    } catch {
      diagnostics.storageErrors += 1;
      return false;
    }
  }
}


export function clearMetadataCache() {
  memoryCache.clear();
  memoryIndexLoaded = false;

  const storage = getStorage();

  if (!storage) return;

  try {
    const keys = [];

    for (let i = 0; i < storage.length; i += 1) {
      const key = storage.key(i);

      if (key && key.startsWith(CACHE_PREFIX)) {
        keys.push(key);
      }
    }

    for (const key of keys) {
      storage.removeItem(key);
    }

  } catch {
    diagnostics.storageErrors += 1;
  }
}


/* ==========================================================================
   10. CIRCUIT BREAKER
========================================================================== */

function assertCircuitAvailable() {
  if (circuitBreaker.state === 'CLOSED') {
    return;
  }

  const now = Date.now();

  if (circuitBreaker.state === 'OPEN') {
    if (now < circuitBreaker.nextAttemptAt) {
      diagnostics.requestsCircuitBlocked += 1;
      throw createCircuitOpenError();
    }

    circuitBreaker.state = 'HALF_OPEN';
    circuitBreaker.probeInFlight = false;
  }

  if (
    circuitBreaker.state === 'HALF_OPEN' &&
    circuitBreaker.probeInFlight
  ) {
    diagnostics.requestsCircuitBlocked += 1;
    throw createCircuitOpenError();
  }

  if (circuitBreaker.state === 'HALF_OPEN') {
    circuitBreaker.probeInFlight = true;
  }
}


function reportCircuitSuccess() {
  circuitBreaker.state = 'CLOSED';
  circuitBreaker.consecutiveFailures = 0;
  circuitBreaker.openedAt = 0;
  circuitBreaker.nextAttemptAt = 0;
  circuitBreaker.probeInFlight = false;
}


function reportCircuitFailure(error) {
  const backendFailure = Boolean(
    error?.isServerError ||
    error?.name === 'TimeoutError' ||
    (
      error?.name === 'TypeError' &&
      error?.name !== 'AbortError'
    )
  );

  if (!backendFailure) {
    if (circuitBreaker.state === 'HALF_OPEN') {
      circuitBreaker.state = 'OPEN';
      circuitBreaker.probeInFlight = false;
      circuitBreaker.nextAttemptAt =
        Date.now() + CIRCUIT_COOLDOWN_MS;
    }

    return;
  }

  circuitBreaker.consecutiveFailures += 1;

  if (
    circuitBreaker.state === 'HALF_OPEN' ||
    circuitBreaker.consecutiveFailures >= CIRCUIT_FAILURE_THRESHOLD
  ) {
    const now = Date.now();

    circuitBreaker.state = 'OPEN';
    circuitBreaker.openedAt = now;
    circuitBreaker.nextAttemptAt =
      now + CIRCUIT_COOLDOWN_MS;

    circuitBreaker.probeInFlight = false;

    diagnostics.circuitOpens += 1;
  }
}


/* ==========================================================================
   11. ABORTABLE DELAY
========================================================================== */

function abortableDelay(ms, signal) {
  if (signal?.aborted) {
    return Promise.reject(createAbortError());
  }

  if (ms <= 0) {
    return Promise.resolve();
  }

  return new Promise((resolve, reject) => {
    let settled = false;
    let timer;

    const finish = (callback, value) => {
      if (settled) return;

      settled = true;

      clearTimeout(timer);

      signal?.removeEventListener(
        'abort',
        onAbort
      );

      callback(value);
    };

    const onAbort = () => {
      finish(reject, createAbortError());
    };

    timer = setTimeout(
      () => finish(resolve),
      ms
    );

    signal?.addEventListener(
      'abort',
      onAbort,
      { once: true }
    );
  });
}


/* ==========================================================================
   12. RETRY POLICY
========================================================================== */

function getRetryDelay(response, attempt, remainingMs) {
  let delay = 0;

  const retryAfter = response?.headers?.get?.(
    'Retry-After'
  );

  if (retryAfter) {
    const seconds = Number(retryAfter);

    if (
      Number.isFinite(seconds) &&
      seconds >= 0
    ) {
      delay = Math.min(
        seconds * 1000,
        MAX_RETRY_DELAY
      );

    } else {
      const date = Date.parse(retryAfter);

      if (Number.isFinite(date)) {
        delay = Math.max(
          0,
          Math.min(
            date - Date.now(),
            MAX_RETRY_DELAY
          )
        );
      }
    }
  }

  if (!delay) {
    const base = 250 * (2 ** attempt);
    const jitter = Math.floor(Math.random() * 120);

    delay = Math.min(
      base + jitter,
      MAX_RETRY_DELAY
    );
  }

  return Math.min(
    delay,
    Math.max(0, remainingMs - 200)
  );
}


function getNetworkRetryDelay(attempt, remainingMs) {
  const base = 200 * (2 ** attempt);
  const jitter = Math.floor(Math.random() * 100);

  return Math.min(
    base + jitter,
    Math.max(0, remainingMs - 200)
  );
}


/* ==========================================================================
   13. SERVER ERROR PARSING
========================================================================== */

function extractServerErrorMessage(body, contentType = '') {
  if (!body || typeof body !== 'string') {
    return '';
  }

  if (
    contentType.includes('json') ||
    body.trim().startsWith('{')
  ) {
    try {
      const parsed = JSON.parse(body);

      if (isPlainObject(parsed)) {
        return clean(
          parsed.error ||
          parsed.message ||
          parsed.detail ||
          parsed.error_description ||
          '',
          180
        );
      }

    } catch {
      // JSON inválido.
    }
  }

  if (
    contentType.includes('html') ||
    /<html/i.test(body)
  ) {
    const title = body.match(
      /<title[^>]*>([^<]{1,120})<\/title>/i
    );

    return title
      ? clean(title[1], 120)
      : '';
  }

  return clean(
    body.slice(0, MAX_ERROR_BODY_PREVIEW),
    140
  );
}


/* ==========================================================================
   14. RESPONSE SIZE VALIDATION
========================================================================== */

async function readResponseBody(response) {
  const contentLength = Number(
    response.headers?.get?.('content-length')
  );

  if (
    Number.isFinite(contentLength) &&
    contentLength > CONFIG.request.maxResponseBytes
  ) {
    throw createInvalidResponseError(
      'La respuesta de metadatos supera el tamaño permitido.'
    );
  }

  const body = await response.text();

  if (
    new TextEncoder().encode(body).byteLength >
    CONFIG.request.maxResponseBytes
  ) {
    throw createInvalidResponseError(
      'La respuesta de metadatos supera el tamaño permitido.'
    );
  }

  return body;
}


/* ==========================================================================
   15. HTTP REQUEST ENGINE
========================================================================== */

async function requestMetadata(url, options = {}) {
  assertCircuitAvailable();

  const totalTimeout = Math.max(
    MIN_TIMEOUT,
    Math.min(
      Number(options.timeout) || DEFAULT_TIMEOUT,
      MAX_TIMEOUT
    )
  );

  const deadline = Number.isFinite(options.deadline)
    ? Math.min(options.deadline, Date.now() + totalTimeout)
    : Date.now() + totalTimeout;

  const externalSignal = isAbortSignal(options.signal)
    ? options.signal
    : null;

  const startedAt = Date.now();

  let attempt = 0;

  while (attempt <= MAX_RETRIES) {
    if (externalSignal?.aborted) {
      throw createAbortError();
    }

    const remainingMs = deadline - Date.now();

    if (remainingMs <= 50) {
      const error = createTimeoutError();

      diagnostics.timeoutErrors += 1;
      reportCircuitFailure(error);

      throw error;
    }

    const controller = new AbortController();

    let timedOut = false;

    const relayAbort = () => controller.abort();

    externalSignal?.addEventListener(
      'abort',
      relayAbort,
      { once: true }
    );

    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, remainingMs);

    try {
      diagnostics.httpRequestsTotal += 1;

      const response = await fetch(url, {
        method: 'GET',
        headers: {
          Accept: 'application/json'
        },
        credentials: 'same-origin',
        cache: 'no-store',
        signal: controller.signal
      });

      diagnostics.lastStatus = response.status;

      const contentType = (
        response.headers?.get?.('content-type') || ''
      ).toLowerCase();

      if (
        isRetryableStatus(response.status) &&
        attempt < MAX_RETRIES
      ) {
        const currentRemaining = deadline - Date.now();

        const delay = getRetryDelay(
          response,
          attempt,
          currentRemaining
        );

        try {
          await response.body?.cancel();
        } catch {
          // Ignorar fallo de cancelación del stream.
        }

        if (currentRemaining - delay <= 100) {
          throw createTimeoutError();
        }

        diagnostics.requestsRetried += 1;

        clearTimeout(timer);
        externalSignal?.removeEventListener(
          'abort',
          relayAbort
        );

        attempt += 1;

        await abortableDelay(
          delay,
          externalSignal
        );

        continue;
      }

      if (response.status === 204) {
        diagnostics.validationErrors += 1;

        throw createInvalidResponseError(
          'La API devolvió 204 sin contenido.'
        );
      }

      const body = await readResponseBody(response);

      if (!response.ok) {
        const message = extractServerErrorMessage(
          body,
          contentType
        );

        const error = createHttpError(
          response.status,
          message,
          { contentType }
        );

        if (error.isServerError) {
          diagnostics.http5xxErrors += 1;
        } else {
          diagnostics.http4xxErrors += 1;
        }

        reportCircuitFailure(error);

        throw error;
      }

      if (
        contentType &&
        !contentType.includes('json') &&
        !contentType.includes('javascript')
      ) {
        diagnostics.validationErrors += 1;

        throw createInvalidResponseError(
          `Content-Type inesperado: ${clean(contentType, 60)}`
        );
      }

      let data;

      try {
        data = JSON.parse(body);
      } catch {
        diagnostics.validationErrors += 1;

        throw createInvalidResponseError(
          'La API devolvió una respuesta JSON inválida.'
        );
      }

      if (!isPlainObject(data)) {
        diagnostics.validationErrors += 1;

        throw createInvalidResponseError(
          'La API devolvió un formato inesperado.'
        );
      }

      diagnostics.http2xx += 1;

      reportCircuitSuccess();

      recordLatency(
        Date.now() - startedAt
      );

      return data;

    } catch (error) {
      if (externalSignal?.aborted) {
        throw createAbortError();
      }

      if (timedOut) {
        const timeoutError = createTimeoutError();

        diagnostics.timeoutErrors += 1;
        reportCircuitFailure(timeoutError);

        throw timeoutError;
      }

      if (
        error?.name === 'AbortError' ||
        error?.name === 'HttpError' ||
        error?.name === 'InvalidResponseError' ||
        error?.name === 'CircuitOpenError'
      ) {
        throw error;
      }

      if (error?.name === 'TimeoutError') {
        diagnostics.timeoutErrors += 1;
        reportCircuitFailure(error);
        throw error;
      }

      const isNetworkError =
        error?.name === 'TypeError';

      if (isNetworkError) {
        diagnostics.networkErrors += 1;
      }

      const currentRemaining = deadline - Date.now();

      if (
        isNetworkError &&
        attempt < MAX_RETRIES &&
        currentRemaining > 350
      ) {
        const delay = getNetworkRetryDelay(
          attempt,
          currentRemaining
        );

        diagnostics.requestsRetried += 1;

        attempt += 1;

        await abortableDelay(
          delay,
          externalSignal
        );

        continue;
      }

      reportCircuitFailure(error);

      throw error;

    } finally {
      clearTimeout(timer);

      externalSignal?.removeEventListener(
        'abort',
        relayAbort
      );
    }
  }

  const error = createTimeoutError();

  diagnostics.timeoutErrors += 1;
  reportCircuitFailure(error);

  throw error;
}


/* ==========================================================================
   16. REQUEST DEDUPLICATION
========================================================================== */

function subscribeToRequest(entry, signal) {
  const token = {};

  entry.subscribers.add(token);

  return new Promise((resolve, reject) => {
    let released = false;

    const release = () => {
      if (released) return;

      released = true;

      signal?.removeEventListener(
        'abort',
        onAbort
      );

      entry.subscribers.delete(token);

      if (
        !entry.settled &&
        entry.subscribers.size === 0
      ) {
        if (
          inFlightRequests.get(entry.key) === entry
        ) {
          inFlightRequests.delete(entry.key);
        }

        entry.controller.abort();
      }
    };

    const onAbort = () => {
      diagnostics.requestsAborted += 1;

      release();

      reject(createAbortError());
    };

    if (signal?.aborted) {
      onAbort();
      return;
    }

    signal?.addEventListener(
      'abort',
      onAbort,
      { once: true }
    );

    entry.promise.then(
      value => {
        if (released) return;

        release();
        resolve(value);
      },
      error => {
        if (released) return;

        release();
        reject(error);
      }
    );
  });
}


function deduplicateMetadataRequest(
  cacheKey,
  factory,
  signal
) {
  if (signal?.aborted) {
    diagnostics.requestsAborted += 1;

    return Promise.reject(
      createAbortError()
    );
  }

  diagnostics.requestsTotal += 1;

  let entry = inFlightRequests.get(cacheKey);

  if (entry && !entry.settled) {
    diagnostics.requestsDeduplicated += 1;

    return subscribeToRequest(
      entry,
      signal
    );
  }

  const controller = new AbortController();

  entry = {
    key: cacheKey,
    controller,
    subscribers: new Set(),
    settled: false,
    promise: null
  };

  const currentEntry = entry;

  currentEntry.promise = Promise.resolve()
    .then(() => {
      if (controller.signal.aborted) {
        throw createAbortError();
      }

      return factory(controller.signal);
    })
    .finally(() => {
      currentEntry.settled = true;

      if (
        inFlightRequests.get(cacheKey) === currentEntry
      ) {
        inFlightRequests.delete(cacheKey);
      }
    });

  inFlightRequests.set(
    cacheKey,
    currentEntry
  );

  return subscribeToRequest(
    currentEntry,
    signal
  );
}


/* ==========================================================================
   17. API RESPONSE NORMALIZATION
========================================================================== */

function normalizeApiResponse(data, identity, artist) {
  if (
    !isPlainObject(data) ||
    typeof data.title !== 'string' ||
    (
      data.artwork !== null &&
      data.artwork !== undefined &&
      typeof data.artwork !== 'string'
    )
  ) {
    diagnostics.validationErrors += 1;

    throw createInvalidResponseError(
      'La respuesta de metadatos no contiene los campos necesarios.'
    );
  }

  const rawArtwork = typeof data.artwork === 'string'
    ? data.artwork
    : '';

  const artwork = isValidArtwork(rawArtwork)
    ? rawArtwork.trim()
    : '';

  const responseArtist = clean(
    data.artist || artist || identity.artist,
    MAX_ARTIST_LENGTH
  );

  const result = {
    title: clean(data.title, 180) || identity.title,

    artist: responseArtist,

    album: clean(
      data.album || identity.album,
      MAX_ALBUM_LENGTH
    ),

    date: clean(data.date, 30),

    artwork,

    musicbrainzId: clean(
      data.musicbrainzId,
      60
    ),

    mbReleaseGroupId: clean(
      data.releaseGroupId || data.mbReleaseGroupId,
      60
    ),

    isrc: clean(
      data.isrc,
      24
    ).toUpperCase(),

    deezerAlbumId: clean(
      data.deezerAlbumId,
      32
    ),

    deezerArtistId: clean(
      data.deezerArtistId,
      32
    ),

    source: artwork && data.source
      ? clean(data.source, 60)
      : artwork
        ? 'musicbrainz-cover-art-archive'
        : 'none',

    found: Boolean(artwork)
  };

  return result;
}


/* ==========================================================================
   18. API URL BUILDER
========================================================================== */

function buildApiUrl(identity, forceRefresh = false) {
  const parameters = new URLSearchParams();

  parameters.set('title', identity.title);

  if (identity.artist) {
    parameters.set('artist', identity.artist);
  }

  if (identity.album) {
    parameters.set('album', identity.album);
  }

  if (forceRefresh) {
    parameters.set('refresh', '1');
  }

  return `${API_ENDPOINT}?${parameters.toString()}`;
}


/* ==========================================================================
   19. LOOKUP OPTIONS
========================================================================== */

function normalizeTimeout(value) {
  return Math.max(
    MIN_TIMEOUT,
    Math.min(
      Number(value) || DEFAULT_TIMEOUT,
      MAX_TIMEOUT
    )
  );
}


function createRequestDeadline(timeout) {
  return Date.now() + normalizeTimeout(timeout);
}


function getDedupeKey(cacheKey, forceRefresh, timeout) {
  return [
    cacheKey,
    forceRefresh ? 'refresh' : 'normal',
    timeout
  ].join('::');
}


/* ==========================================================================
   20. MAIN METADATA RESOLVER
========================================================================== */

export async function getTrackMetadata(
  track,
  options = {}
) {
  if (!isPlainObject(track)) return null;

  if (!isPlainObject(options)) {
    options = {};
  }

  const signal = isAbortSignal(options.signal)
    ? options.signal
    : null;

  if (signal?.aborted) {
    diagnostics.requestsAborted += 1;
    throw createAbortError();
  }

  const rawTitle = clean(
    track.title ||
    track.name ||
    track.trackName ||
    track.videoTitle ||
    '',
    MAX_TITLE_LENGTH
  );

  const artist = getTrackArtist(track);

  const identity = cleanTrackIdentity(
    rawTitle,
    artist,
    track.album || track.metadata?.album || '',
    track.channelTitle || ''
  );

  if (!identity.title) {
    return null;
  }

  const cacheKey = createCacheKey(
    identity.title,
    identity.artist,
    identity.album
  );

  const forceRefresh = Boolean(
    options.forceRefresh ||
    options.refresh ||
    options.force
  );

  const timeout = normalizeTimeout(
    options.timeout
  );

  if (!forceRefresh) {
    const cached = readCache(cacheKey);

    if (cached) {
      return {
        ...cached,
        cached: true
      };
    }
  }

  const deadline = createRequestDeadline(timeout);

  const runLookup = async sharedSignal => {
    try {
      diagnostics.lastRequestAt = Date.now();

      const data = await requestMetadata(
        buildApiUrl(identity, forceRefresh),
        {
          signal: sharedSignal,
          timeout,
          deadline
        }
      );

      let result = normalizeApiResponse(
        data,
        identity,
        identity.artist
      );

      // Fallback: repetir sin álbum si la búsqueda inicial
      // no encuentra una portada válida.

      if (
        !result.found &&
        identity.album &&
        Date.now() < deadline - 300
      ) {
        diagnostics.fallbackRequests += 1;

        const retryIdentity = {
          ...identity,
          album: ''
        };

        try {
          const retryData = await requestMetadata(
            buildApiUrl(
              retryIdentity,
              forceRefresh
            ),
            {
              signal: sharedSignal,
              timeout,
              deadline
            }
          );

          const retryResult = normalizeApiResponse(
            retryData,
            retryIdentity,
            retryIdentity.artist
          );

          if (retryResult.found) {
            result = retryResult;
          }

        } catch (error) {
          if (error?.name === 'AbortError') {
            throw error;
          }

          // La respuesta original sigue siendo válida.
        }
      }

      if (sharedSignal?.aborted) {
        throw createAbortError();
      }

      writeCache(
        cacheKey,
        result,
        result.artwork
          ? CACHE_TTL.artwork
          : CACHE_TTL.empty
      );

      diagnostics.requestsSucceeded += 1;
      diagnostics.lastSuccessAt = Date.now();
      diagnostics.lastError = null;

      if (result.found) {
        diagnostics.artworkFound += 1;
      } else {
        diagnostics.artworkMissing += 1;
      }

      return result;

    } catch (error) {
      if (error?.name !== 'AbortError') {
        diagnostics.requestsFailed += 1;
        updateLastError(error);
      }

      throw error;
    }
  };

  const dedupeKey = getDedupeKey(
    cacheKey,
    forceRefresh,
    timeout
  );

  const result = await deduplicateMetadataRequest(
    dedupeKey,
    runLookup,
    signal
  );

  return {
    ...result,
    cached: false
  };
}


/* ==========================================================================
   21. PLAYBACK-SAFE TRACK ENRICHMENT
========================================================================== */

export async function enrichTrack(
  track,
  options = {}
) {
  if (!isPlainObject(track)) {
    return track;
  }

  if (!isPlainObject(options)) {
    options = {};
  }

  let metadata = null;
  let lookupError = null;

  try {
    metadata = await getTrackMetadata(
      track,
      options
    );

  } catch (error) {
    if (
      error?.name === 'AbortError' ||
      options.throwOnError === true
    ) {
      throw error;
    }

    lookupError = error;
  }

  const previousMetadata = isPlainObject(track.metadata)
    ? track.metadata
    : {};

  if (!metadata) {
    if (!lookupError) {
      return track;
    }

    return {
      ...track,

      metadata: {
        ...previousMetadata,

        artworkFound: Boolean(
          previousMetadata.artwork ||
          track.artwork ||
          track.thumbnail ||
          track.cover
        ),

        metadataError: clean(
          lookupError.message,
          200
        ),

        metadataErrorStatus:
          Number(lookupError.status) || undefined,

        metadataCheckedAt: Date.now()
      }
    };
  }

  const existingArtwork = [
    track.artwork,
    track.thumbnail,
    track.cover,
    previousMetadata.artwork,
    previousMetadata.thumbnail
  ].find(isValidArtwork) || '';

  const artwork = metadata.artwork || existingArtwork;

  const existingArtist = getTrackArtist(track);

  const enriched = {
    ...track,

    title:
      track.title ||
      metadata.title,

    artist:
      existingArtist ||
      metadata.artist ||
      '',

    album:
      metadata.album ||
      track.album ||
      previousMetadata.album ||
      '',

    isrc:
      track.isrc ||
      metadata.isrc ||
      undefined,

    artwork,

    metadata: {
      ...previousMetadata,

      title:
        metadata.title ||
        previousMetadata.title ||
        '',

      artist:
        metadata.artist ||
        existingArtist ||
        previousMetadata.artist ||
        '',

      album:
        metadata.album ||
        previousMetadata.album ||
        '',

      date:
        metadata.date ||
        previousMetadata.date ||
        '',

      // No borrar una portada previa válida.
      artwork:
        metadata.artwork ||
        previousMetadata.artwork ||
        '',

      musicbrainzId:
        metadata.musicbrainzId ||
        previousMetadata.musicbrainzId ||
        '',

      mbReleaseGroupId:
        metadata.mbReleaseGroupId ||
        previousMetadata.mbReleaseGroupId ||
        '',

      isrc:
        metadata.isrc ||
        previousMetadata.isrc ||
        '',

      deezerAlbumId:
        metadata.deezerAlbumId ||
        previousMetadata.deezerAlbumId ||
        '',

      deezerArtistId:
        metadata.deezerArtistId ||
        previousMetadata.deezerArtistId ||
        '',

      artworkSource:
        metadata.artwork
          ? metadata.source
          : previousMetadata.artworkSource || '',

      artworkFound: Boolean(
        metadata.artwork ||
        previousMetadata.artwork ||
        existingArtwork
      ),

      metadataCheckedAt: Date.now(),

      metadataError: undefined,
      metadataErrorStatus: undefined
    }
  };

  return enriched;
}


/* ==========================================================================
   22. DIAGNOSTICS
========================================================================== */

export function getMetadataDiagnostics() {
  ensureMemoryIndex();

  const activeConsumers = [
    ...inFlightRequests.values()
  ].reduce(
    (total, entry) =>
      total + entry.subscribers.size,
    0
  );

  const cacheTotal = diagnostics.cacheHits +
    diagnostics.cacheMisses;

  const cacheHitRate = cacheTotal > 0
    ? Number(
        (
          diagnostics.cacheHits /
          cacheTotal
        ).toFixed(4)
      )
    : 0;

  const dedupeRate = diagnostics.requestsTotal > 0
    ? Number(
        (
          diagnostics.requestsDeduplicated /
          diagnostics.requestsTotal
        ).toFixed(4)
      )
    : 0;

  return {
    ...diagnostics,

    cacheEntries: memoryCache.size,

    inFlightCount: inFlightRequests.size,

    activeConsumers,

    cacheHitRate,

    dedupeRate,

    circuitBreaker: {
      state: circuitBreaker.state,

      consecutiveFailures:
        circuitBreaker.consecutiveFailures,

      openedAt:
        circuitBreaker.openedAt || null,

      nextAttemptAt:
        circuitBreaker.nextAttemptAt || null,

      probeInFlight:
        circuitBreaker.probeInFlight
    },

    cachePrefix: CACHE_PREFIX,

    cacheVersion: CACHE_VERSION,

    memoryIndexLoaded,

    pendingRequests: inFlightRequests.size
  };
}


/* ==========================================================================
   23. INTERNAL UTILITIES / PUBLIC HELPERS
========================================================================== */

export const metadataUtils = Object.freeze({
  clean,

  normalizeText,
  normalizeArtist,

  normalizeArtistList,
  normalizeArtistCredit,

  getTrackArtist,

  splitArtistTitle,
  cleanTrackIdentity,

  extractFeaturedFromTitle,
  extractVersion,

  removeVideoDecorations,
  stripArtistPrefix,

  isValidArtwork,
  isTopicChannel,
  stripTopicSuffix,

  createCacheKey,
  createIdentityFingerprint,

  calculateTextSimilarity,
  compareTrackIdentity,

  validateCachedData
});


/* ==========================================================================
   END — SHUNEL METADATA ENGINE v8.0
========================================================================== */
