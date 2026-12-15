/* SHUNEL ARTWORK ENGINE 2.0
 * Arquitectura modular para portadas de canciones, álbumes, fotografías de artistas,
 * personalización mediante packs, caché versionada con LRU/TTL y control de concurrencia.
 *
 * REGLA ABSOLUTA:
 * Una fotografía de artista NUNCA se utiliza como portada de canción o álbum.
 */

import { getTrackMetadata } from './metadata.js';
import { applyModToTrack, getArtistArtworkEntry } from './mods.js';

export const ENGINE_VERSION = '2.0.0';

const FALLBACK_ARTWORK = '/assets/logo.png';
const DEEZER_PROXY = 'https://proxy.cors.dev/https://api.deezer.com';
const ITUNES_SEARCH = 'https://itunes.apple.com/search';
const MUSICBRAINZ_API = 'https://musicbrainz.org/ws/2';
const COVER_ART_ARCHIVE = 'https://coverartarchive.org';

const LEGACY_CACHE_KEY = 'shunel_artist_artwork_v1';
const CACHE_VERSION = 2;
const CACHE_KEYS = Object.freeze({
  track: 'shunel_artwork_cache_v2_track',
  album: 'shunel_artwork_cache_v2_album',
  artist: 'shunel_artwork_cache_v2_artist'
});

const CACHE_TTL_MS = Object.freeze({
  track: 7 * 24 * 60 * 60 * 1000,
  album: 14 * 24 * 60 * 60 * 1000,
  artist: 14 * 24 * 60 * 60 * 1000
});

const MAX_CACHE_ENTRIES = 200;
const MAX_CACHE_BYTES = 256 * 1024;
const DEFAULT_TIMEOUT_MS = 8000;
const MAX_CONCURRENT_REQUESTS = 4;
const MAX_RETRIES = 2;
const MIN_CONFIDENCE_SCORE = 0.55;
const MIN_IMAGE_DIMENSION = 120;

const CSS_VARS = Object.freeze({
  track: '--shunel-artwork',
  album: '--shunel-album-artwork',
  artist: '--shunel-artist-artwork'
});

// ============================================================================
// Estado interno del controlador
// ============================================================================

let activeTrackKey = '';
let activeArtwork = FALLBACK_ARTWORK;
let activeAlbumArtwork = FALLBACK_ARTWORK;
let activeArtistArtwork = '';
let activeTrack = null;
let activeGeneration = 0;
let requestController = null;
let initialized = false;
let cacheMigrated = false;

const memoryCache = {
  track: null,
  album: null,
  artist: null
};

// Map<string, { promise: Promise<any>, controller: AbortController, refCount: number }>
const inFlightRequests = new Map();
const activeConsumers = new Set();

// Cola de concurrencia de red
let activeNetworkCount = 0;
const networkQueue = [];

// Listeners registrados para poder desmontarlos limpiamente
const registeredListeners = [];

// Métricas y diagnóstico
const diagnostics = {
  version: ENGINE_VERSION,
  requestsTotal: 0,
  requestsDeduplicated: 0,
  requestsAborted: 0,
  requestsFailed: 0,
  cacheHits: { track: 0, album: 0, artist: 0 },
  cacheMisses: { track: 0, album: 0, artist: 0 },
  cacheEvictions: 0,
  storageErrors: 0,
  imageValidationFailures: 0,
  lastError: null
};

// ============================================================================
// Utilidades de normalización y validación
// ============================================================================

function isObject(value) {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function normaliseText(value) {
  return String(value || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/['’`]/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function normaliseArtist(value) {
  return normaliseText(
    String(value || '').replace(/\s+-\s+topic$/i, '')
  );
}

function splitArtists(value) {
  return String(value || '')
    .replace(/\s+-\s+topic$/i, '')
    .split(/\s*(?:,|;|\||&|\bfeat\.?\b|\bft\.?\b|\bfeaturing\b|\bx\b)\s*/i)
    .map(normaliseArtist)
    .filter(Boolean);
}

function cleanTrackTitle(value) {
  return String(value || '')
    .replace(/\((?:official\s*(?:music\s*)?video|audio|lyric\s*video|visualizer|hd|4k)\)/gi, '')
    .replace(/\[(?:official\s*(?:music\s*)?video|audio|lyric\s*video|visualizer|hd|4k)\]/gi, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function detectVersionTags(title) {
  const raw = String(title || '').toLowerCase();
  return {
    isLive: /\b(live|en vivo|ao vivo|unplugged|concert)\b/i.test(raw),
    isRemix: /\b(remix|rework|edit|vip|bootleg|club mix)\b/i.test(raw),
    isAcoustic: /\b(acoustic|acustico|acústico)\b/i.test(raw),
    isDeluxe: /\b(deluxe|remaster(?:ed)?|anniversary|expanded)\b/i.test(raw)
  };
}

function validImageUrl(value) {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 2048) return false;

  if (/^\/assets\/[a-z0-9_./-]+$/i.test(trimmed)) {
    return !trimmed.includes('..');
  }

  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'https:' && Boolean(parsed.hostname);
  } catch {
    return false;
  }
}

function trackKey(track) {
  if (!isObject(track)) return '';
  const idPart = track.isrc || track.mbid || track.recordingId || track.videoId || track.id || '';
  const titlePart = normaliseText(cleanTrackTitle(track.title || ''));
  const artistPart = normaliseArtist(track.artist || track.channelTitle || '');
  return `${idPart}|${titlePart}|${artistPart}`;
}

function albumKey(input) {
  if (!isObject(input)) return '';
  const idPart = input.releaseGroupId || input.deezerAlbumId || input.albumId || '';
  const albumPart = normaliseText(input.album || input.albumTitle || input.title || '');
  const artistPart = normaliseArtist(input.artist || input.albumArtist || input.channelTitle || '');
  return `${idPart}|${albumPart}|${artistPart}`;
}

export function validateArtworkMetadata(input) {
  if (!isObject(input)) return null;

  const title = cleanTrackTitle(input.title || '');
  const artist = String(input.artist || input.channelTitle || '').replace(/\s+-\s+topic$/i, '').trim();
  const album = String(input.album || input.albumTitle || input.metadata?.album || '').trim();
  const duration = Number.isFinite(Number(input.duration)) ? Number(input.duration) : null;

  const ids = {
    videoId: String(input.videoId || input.id || '').trim() || null,
    isrc: String(input.isrc || input.metadata?.isrc || '').trim().toUpperCase() || null,
    mbRecordingId: String(input.mbid || input.recordingId || input.metadata?.mbRecordingId || '').trim() || null,
    mbReleaseGroupId: String(input.releaseGroupId || input.metadata?.mbReleaseGroupId || '').trim() || null,
    deezerTrackId: String(input.deezerTrackId || input.metadata?.deezerTrackId || '').trim() || null,
    deezerAlbumId: String(input.deezerAlbumId || input.metadata?.deezerAlbumId || '').trim() || null,
    deezerArtistId: String(input.deezerArtistId || input.metadata?.deezerArtistId || '').trim() || null
  };

  if (!title && !artist && !album && !ids.videoId && !ids.isrc && !ids.mbRecordingId) {
    return null;
  }

  return {
    ...input,
    title,
    artist,
    album,
    duration,
    ids,
    artists: splitArtists(artist),
    tags: detectVersionTags(title)
  };
}

// ============================================================================
// Artwork Cache Engine (v2 con TTL, LRU, límites y migración)
// ============================================================================

function getStorage() {
  try {
    if (typeof globalThis !== 'undefined' && globalThis.localStorage) {
      return globalThis.localStorage;
    }
  } catch {
    diagnostics.storageErrors += 1;
  }
  return null;
}

function emptyStore() {
  return { version: CACHE_VERSION, entries: {} };
}

function isValidCacheEntry(entry, now = Date.now()) {
  if (!isObject(entry)) return false;
  if (!validImageUrl(entry.url)) return false;
  if (typeof entry.expiresAt !== 'number' || entry.expiresAt <= now) return false;
  return true;
}

export function migrateArtworkCache() {
  if (cacheMigrated) return false;
  cacheMigrated = true;

  const storage = getStorage();
  if (!storage) return false;

  try {
    const rawLegacy = storage.getItem(LEGACY_CACHE_KEY);
    if (!rawLegacy) return false;

    const legacy = JSON.parse(rawLegacy);
    if (!isObject(legacy)) {
      storage.removeItem(LEGACY_CACHE_KEY);
      return false;
    }

    const now = Date.now();
    const artistStore = loadCategoryStore('artist');
    let migratedCount = 0;

    for (const [key, url] of Object.entries(legacy)) {
      if (key && validImageUrl(url) && !artistStore.entries[key]) {
        artistStore.entries[key] = {
          url,
          source: 'legacy-migration',
          confidence: 0.7,
          verified: false,
          createdAt: now,
          lastAccessedAt: now,
          expiresAt: now + CACHE_TTL_MS.artist
        };
        migratedCount += 1;
      }
    }

    if (migratedCount > 0) {
      persistCategoryStore('artist', artistStore);
    }
    storage.removeItem(LEGACY_CACHE_KEY);
    return migratedCount > 0;
  } catch (error) {
    diagnostics.storageErrors += 1;
    diagnostics.lastError = error?.message || 'Error al migrar caché.';
    return false;
  }
}

function loadCategoryStore(category) {
  if (!CACHE_KEYS[category]) return emptyStore();
  if (memoryCache[category]) return memoryCache[category];

  const storage = getStorage();
  if (!storage) {
    memoryCache[category] = emptyStore();
    return memoryCache[category];
  }

  try {
    const raw = storage.getItem(CACHE_KEYS[category]);
    if (!raw) {
      memoryCache[category] = emptyStore();
      return memoryCache[category];
    }

    const parsed = JSON.parse(raw);
    if (!isObject(parsed) || parsed.version !== CACHE_VERSION || !isObject(parsed.entries)) {
      memoryCache[category] = emptyStore();
      return memoryCache[category];
    }

    const now = Date.now();
    const cleanEntries = {};
    for (const [k, v] of Object.entries(parsed.entries)) {
      if (isValidCacheEntry(v, now)) {
        cleanEntries[k] = v;
      } else {
        diagnostics.cacheEvictions += 1;
      }
    }

    memoryCache[category] = { version: CACHE_VERSION, entries: cleanEntries };
    return memoryCache[category];
  } catch (error) {
    diagnostics.storageErrors += 1;
    diagnostics.lastError = error?.message || 'Error al leer caché.';
    memoryCache[category] = emptyStore();
    return memoryCache[category];
  }
}

function enforceCacheLimits(store) {
  const entries = Object.entries(store.entries);
  if (entries.length <= MAX_CACHE_ENTRIES) {
    const serialized = JSON.stringify(store);
    if (serialized.length <= MAX_CACHE_BYTES) return serialized;
  }

  // Ordenar por LRU (más antiguo primero)
  entries.sort((a, b) => (a[1].lastAccessedAt || 0) - (b[1].lastAccessedAt || 0));

  while (entries.length > MAX_CACHE_ENTRIES) {
    const [oldestKey] = entries.shift();
    delete store.entries[oldestKey];
    diagnostics.cacheEvictions += 1;
  }

  let serialized = JSON.stringify(store);
  while (serialized.length > MAX_CACHE_BYTES && entries.length > 0) {
    const [oldestKey] = entries.shift();
    delete store.entries[oldestKey];
    diagnostics.cacheEvictions += 1;
    serialized = JSON.stringify(store);
  }
  return serialized;
}

function persistCategoryStore(category, store) {
  memoryCache[category] = store;
  const storage = getStorage();
  if (!storage) return false;

  let serialized = enforceCacheLimits(store);
  try {
    storage.setItem(CACHE_KEYS[category], serialized);
    return true;
  } catch (error) {
    diagnostics.storageErrors += 1;
    diagnostics.lastError = error?.message || 'Cuota de almacenamiento excedida.';
    // Intentar liberar el 30% más antiguo y reintentar una vez
    try {
      const keys = Object.keys(store.entries)
        .sort((a, b) => (store.entries[a].lastAccessedAt || 0) - (store.entries[b].lastAccessedAt || 0));
      const removeCount = Math.max(1, Math.ceil(keys.length * 0.3));
      for (let i = 0; i < removeCount; i += 1) {
        delete store.entries[keys[i]];
        diagnostics.cacheEvictions += 1;
      }
      serialized = JSON.stringify(store);
      storage.setItem(CACHE_KEYS[category], serialized);
      return true;
    } catch {
      return false;
    }
  }
}

export function getArtworkCache(category, key) {
  migrateArtworkCache();
  if (!CACHE_KEYS[category] || !key) return null;

  const store = loadCategoryStore(category);
  const entry = store.entries[key];
  const now = Date.now();

  if (!isValidCacheEntry(entry, now)) {
    if (entry) {
      delete store.entries[key];
      diagnostics.cacheEvictions += 1;
    }
    diagnostics.cacheMisses[category] += 1;
    return null;
  }

  entry.lastAccessedAt = now;
  diagnostics.cacheHits[category] += 1;
  return { ...entry };
}

export function setArtworkCache(category, key, data) {
  migrateArtworkCache();
  if (!CACHE_KEYS[category] || !key || !isObject(data) || !validImageUrl(data.url)) {
    return false;
  }

  const now = Date.now();
  const ttl = typeof data.ttlMs === 'number' && data.ttlMs > 0
    ? data.ttlMs
    : CACHE_TTL_MS[category];

  const store = loadCategoryStore(category);
  store.entries[key] = {
    url: data.url,
    source: String(data.source || 'unknown'),
    confidence: typeof data.confidence === 'number' ? data.confidence : 0.8,
    verified: Boolean(data.verified),
    createdAt: now,
    lastAccessedAt: now,
    expiresAt: now + ttl
  };

  return persistCategoryStore(category, store);
}

export function cleanArtworkCache(category = null) {
  const categories = category && CACHE_KEYS[category] ? [category] : Object.keys(CACHE_KEYS);
  const now = Date.now();
  let removed = 0;

  for (const cat of categories) {
    const store = loadCategoryStore(cat);
    for (const [key, entry] of Object.entries(store.entries)) {
      if (!isValidCacheEntry(entry, now)) {
        delete store.entries[key];
        removed += 1;
        diagnostics.cacheEvictions += 1;
      }
    }
    persistCategoryStore(cat, store);
  }
  return removed;
}

// ============================================================================
// Red, concurrencia, deduplicación y cancelación segura
// ============================================================================

function createAbortError() {
  const err = new Error('Solicitud cancelada.');
  err.name = 'AbortError';
  return err;
}

function raceWithSignal(promise, signal) {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(createAbortError());

  return new Promise((resolve, reject) => {
    const onAbort = () => reject(createAbortError());
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      value => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      err => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      }
    );
  });
}

function enqueueNetworkTask(task) {
  return new Promise((resolve, reject) => {
    const run = () => {
      activeNetworkCount += 1;
      Promise.resolve()
        .then(task)
        .then(resolve, reject)
        .finally(() => {
          activeNetworkCount -= 1;
          const next = networkQueue.shift();
          if (next) next();
        });
    };

    if (activeNetworkCount < MAX_CONCURRENT_REQUESTS) {
      run();
    } else {
      networkQueue.push(run);
    }
  });
}

async function fetchJsonWithResilience(url, options = {}) {
  const { signal, timeoutMs = DEFAULT_TIMEOUT_MS, retries = MAX_RETRIES } = options;
  if (signal?.aborted) throw createAbortError();

  return enqueueNetworkTask(async () => {
    let attempt = 0;
    while (attempt <= retries) {
      if (signal?.aborted) throw createAbortError();

      const localController = new AbortController();
      const onOuterAbort = () => localController.abort();
      signal?.addEventListener('abort', onOuterAbort, { once: true });
      const timer = setTimeout(() => localController.abort(), timeoutMs);

      try {
        const response = await fetch(url, {
          method: 'GET',
          credentials: 'omit',
          signal: localController.signal,
          headers: { Accept: 'application/json' }
        });

        clearTimeout(timer);
        signal?.removeEventListener('abort', onOuterAbort);

        if (response.status === 429 || response.status >= 500) {
          if (attempt < retries) {
            const retryAfter = Number(response.headers?.get?.('Retry-After'));
            const baseDelay = Number.isFinite(retryAfter) && retryAfter > 0
              ? retryAfter * 1000
              : 300 * (2 ** attempt);
            const jitter = Math.floor(Math.random() * 150);
            await new Promise(r => setTimeout(r, Math.min(baseDelay + jitter, 5000)));
            attempt += 1;
            continue;
          }
          throw new Error(`HTTP ${response.status} al consultar ${url}`);
        }

        if (!response.ok) {
          throw new Error(`HTTP ${response.status}`);
        }

        const contentType = response.headers?.get?.('content-type') || '';
        if (contentType && /text\/html/i.test(contentType)) {
          throw new Error('Respuesta HTML inesperada en lugar de JSON.');
        }

        return await response.json();
      } catch (error) {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onOuterAbort);

        if (signal?.aborted) {
          diagnostics.requestsAborted += 1;
          throw createAbortError();
        }

        if (attempt < retries && error?.name !== 'SyntaxError') {
          const delay = 250 * (2 ** attempt) + Math.floor(Math.random() * 120);
          await new Promise(r => setTimeout(r, delay));
          attempt += 1;
          continue;
        }
        throw error;
      }
    }
    throw new Error('Se agotaron los reintentos de red.');
  });
}

export function deduplicateRequests(bucket, key, factory, signal) {
  const mapKey = `${bucket}:${key}`;
  diagnostics.requestsTotal += 1;

  let entry = inFlightRequests.get(mapKey);
  if (entry) {
    diagnostics.requestsDeduplicated += 1;
  } else {
    const sharedController = new AbortController();
    const promise = Promise.resolve()
      .then(() => factory(sharedController.signal))
      .finally(() => {
        const current = inFlightRequests.get(mapKey);
        if (current && current.promise === promise) {
          inFlightRequests.delete(mapKey);
        }
      });

    entry = { promise, controller: sharedController, refCount: 0 };
    inFlightRequests.set(mapKey, entry);
  }

  entry.refCount += 1;
  const cleanupConsumer = () => {
    entry.refCount = Math.max(0, entry.refCount - 1);
    if (entry.refCount === 0 && inFlightRequests.get(mapKey) === entry) {
      entry.controller.abort();
    }
  };

  if (signal) {
    signal.addEventListener('abort', cleanupConsumer, { once: true });
  }

  return raceWithSignal(entry.promise, signal).finally(() => {
    if (signal) signal.removeEventListener('abort', cleanupConsumer);
    entry.refCount = Math.max(0, entry.refCount - 1);
  });
}

export function cancelArtworkRequest(controller = null) {
  if (controller) {
    controller.abort();
    activeConsumers.delete(controller);
    return;
  }
  requestController?.abort();
  requestController = null;
  for (const consumer of activeConsumers) {
    consumer.abort();
  }
  activeConsumers.clear();
}

// ============================================================================
// Validación de recursos de imagen
// ============================================================================

export async function validateImageResource(url, options = {}) {
  if (!validImageUrl(url)) return { valid: false, url: '', reason: 'invalid-url' };
  if (/^\/assets\//i.test(url)) return { valid: true, url, width: null, height: null };

  const { signal, minDimension = MIN_IMAGE_DIMENSION, timeoutMs = DEFAULT_TIMEOUT_MS } = options;
  if (signal?.aborted) throw createAbortError();

  if (typeof Image === 'undefined') {
    return { valid: true, url, width: null, height: null, unverifiedInNode: true };
  }

  return new Promise((resolve, reject) => {
    const img = new Image();
    let settled = false;

    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      img.onload = null;
      img.onerror = null;
    };

    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(createAbortError());
    };

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      diagnostics.imageValidationFailures += 1;
      resolve({ valid: false, url, reason: 'timeout' });
    }, timeoutMs);

    signal?.addEventListener('abort', onAbort, { once: true });

    img.onload = async () => {
      if (settled) return;
      try {
        if (typeof img.decode === 'function') {
          await img.decode().catch(() => {});
        }
      } catch { /* ignorar error de decode si onload ya disparó */ }

      if (settled) return;
      settled = true;
      cleanup();

      const width = img.naturalWidth || 0;
      const height = img.naturalHeight || 0;
      if (width > 0 && height > 0 && (width < minDimension || height < minDimension)) {
        diagnostics.imageValidationFailures += 1;
        resolve({ valid: false, url, width, height, reason: 'too-small' });
        return;
      }
      resolve({ valid: true, url, width, height });
    };

    img.onerror = () => {
      if (settled) return;
      settled = true;
      cleanup();
      diagnostics.imageValidationFailures += 1;
      resolve({ valid: false, url, reason: 'load-error' });
    };

    img.decoding = 'async';
    img.src = url;
  });
}

// ============================================================================
// Puntuación y ranking de candidatos
// ============================================================================

export function rankArtworkCandidates(candidates, query, category = 'track') {
  if (!Array.isArray(candidates) || !candidates.length) return [];

  const qTitle = normaliseText(cleanTrackTitle(query?.title || ''));
  const qAlbum = normaliseText(query?.album || '');
  const qArtists = Array.isArray(query?.artists) && query.artists.length
    ? query.artists
    : splitArtists(query?.artist || '');
  const qTags = query?.tags || detectVersionTags(query?.title || '');
  const qDuration = Number.isFinite(Number(query?.duration)) ? Number(query.duration) : null;

  const scored = candidates
    .filter(c => isObject(c) && validImageUrl(c.url))
    .map(candidate => {
      let score = 0;

      // Coincidencia exacta por identificadores fuertes
      if (query?.ids?.isrc && candidate.isrc && query.ids.isrc === candidate.isrc) score += 0.65;
      if (query?.ids?.mbRecordingId && candidate.mbRecordingId === query.ids.mbRecordingId) score += 0.6;
      if (query?.ids?.mbReleaseGroupId && candidate.mbReleaseGroupId === query.ids.mbReleaseGroupId) score += 0.6;
      if (query?.ids?.deezerAlbumId && String(candidate.deezerAlbumId) === String(query.ids.deezerAlbumId)) score += 0.6;
      if (query?.ids?.deezerArtistId && String(candidate.deezerArtistId) === String(query.ids.deezerArtistId)) score += 0.65;

      const cArtists = splitArtists(candidate.artist || '');
      const artistOverlap = qArtists.some(qa =>
        cArtists.some(ca => ca === qa || (qa.length >= 4 && ca.includes(qa)))
      );

      if (category === 'artist') {
        const exactArtist = qArtists.some(qa => cArtists.includes(qa));
        score += exactArtist ? 0.85 : artistOverlap ? 0.55 : 0;
      } else if (category === 'album') {
        const cAlbum = normaliseText(candidate.album || candidate.title || '');
        const albumMatch = qAlbum && cAlbum && (cAlbum === qAlbum || cAlbum.includes(qAlbum) || qAlbum.includes(cAlbum));
        if (!artistOverlap && qArtists.length > 0 && score < 0.5) {
          return { ...candidate, score: 0 };
        }
        if (albumMatch) score += cAlbum === qAlbum ? 0.5 : 0.35;
        if (artistOverlap) score += 0.35;
      } else {
        const cTitle = normaliseText(cleanTrackTitle(candidate.title || ''));
        const titleExact = qTitle && cTitle === qTitle;
        const titlePartial = qTitle && cTitle && (cTitle.includes(qTitle) || qTitle.includes(cTitle));

        // Regla: una coincidencia de título sin coincidencia de artista es insuficiente
        if (!artistOverlap && qArtists.length > 0 && score < 0.5) {
          return { ...candidate, score: 0 };
        }

        if (titleExact) score += 0.45;
        else if (titlePartial) score += 0.25;

        if (artistOverlap) score += 0.35;

        const cTags = detectVersionTags(candidate.title || '');
        if (qTags.isLive === cTags.isLive) score += 0.05;
        else score -= 0.15;

        if (qTags.isRemix === cTags.isRemix) score += 0.05;
        else score -= 0.15;

        if (qDuration && Number.isFinite(Number(candidate.duration))) {
          const diff = Math.abs(qDuration - Number(candidate.duration));
          if (diff <= 4) score += 0.1;
          else if (diff > 20) score -= 0.1;
        }
      }

      if (typeof candidate.sourceBoost === 'number') {
        score += candidate.sourceBoost;
      }

      return { ...candidate, score: Math.max(0, Math.min(1, Number(score.toFixed(3)))) };
    })
    .filter(c => c.score >= MIN_CONFIDENCE_SCORE)
    .sort((a, b) => b.score - a.score);

  return scored;
}

// ============================================================================
// Proveedores de Track / Album / Artist Artwork
// ============================================================================

async function fetchDeezerTrackCandidates(meta, signal) {
  const candidates = [];
  if (meta.ids.deezerAlbumId) {
    const album = await fetchJsonWithResilience(
      `${DEEZER_PROXY}/album/${encodeURIComponent(meta.ids.deezerAlbumId)}`,
      { signal }
    ).catch(() => null);
    const url = album?.cover_xl || album?.cover_big || album?.cover_medium || '';
    if (validImageUrl(url)) {
      candidates.push({
        url,
        title: meta.title,
        album: album?.title || meta.album,
        artist: album?.artist?.name || meta.artist,
        deezerAlbumId: album?.id,
        source: 'deezer-album-id',
        sourceBoost: 0.15
      });
    }
  }

  const queryParts = [meta.title, meta.artist].filter(Boolean).join(' ').trim();
  if (!queryParts) return candidates;

  const data = await fetchJsonWithResilience(
    `${DEEZER_PROXY}/search/track?q=${encodeURIComponent(queryParts)}&limit=6`,
    { signal }
  ).catch(() => null);

  if (Array.isArray(data?.data)) {
    for (const item of data.data) {
      const url = item?.album?.cover_xl || item?.album?.cover_big || item?.album?.cover_medium || '';
      if (!validImageUrl(url)) continue;
      candidates.push({
        url,
        title: item?.title || '',
        album: item?.album?.title || '',
        artist: item?.artist?.name || '',
        duration: item?.duration,
        deezerAlbumId: item?.album?.id,
        source: 'deezer-track',
        sourceBoost: 0.1
      });
    }
  }
  return candidates;
}

async function fetchItunesTrackCandidates(meta, signal) {
  const term = [meta.title, meta.artist].filter(Boolean).join(' ').trim();
  if (!term) return [];

  const data = await fetchJsonWithResilience(
    `${ITUNES_SEARCH}?term=${encodeURIComponent(term)}&media=music&entity=song&limit=6`,
    { signal }
  ).catch(() => null);

  if (!Array.isArray(data?.results)) return [];
  return data.results
    .map(item => {
      const rawUrl = item?.artworkUrl100 || item?.artworkUrl60 || '';
      const hiRes = rawUrl.replace(/100x100bb/i, '600x600bb');
      return {
        url: validImageUrl(hiRes) ? hiRes : rawUrl,
        title: item?.trackName || '',
        album: item?.collectionName || '',
        artist: item?.artistName || '',
        duration: item?.trackTimeMillis ? Math.round(item.trackTimeMillis / 1000) : null,
        source: 'itunes',
        sourceBoost: 0.08
      };
    })
    .filter(c => validImageUrl(c.url));
}

async function fetchCoverArtArchiveCandidates(meta, signal) {
  const candidates = [];
  if (meta.ids.mbReleaseGroupId) {
    const url = `${COVER_ART_ARCHIVE}/release-group/${encodeURIComponent(meta.ids.mbReleaseGroupId)}/front-500`;
    candidates.push({
      url,
      title: meta.title,
      album: meta.album,
      artist: meta.artist,
      mbReleaseGroupId: meta.ids.mbReleaseGroupId,
      source: 'cover-art-archive',
      sourceBoost: 0.15
    });
  } else if (meta.ids.mbRecordingId) {
    const mb = await fetchJsonWithResilience(
      `${MUSICBRAINZ_API}/recording/${encodeURIComponent(meta.ids.mbRecordingId)}?inc=releases&fmt=json`,
      { signal }
    ).catch(() => null);
    const releaseId = mb?.releases?.[0]?.id;
    if (releaseId) {
      candidates.push({
        url: `${COVER_ART_ARCHIVE}/release/${encodeURIComponent(releaseId)}/front-500`,
        title: mb?.title || meta.title,
        artist: meta.artist,
        mbRecordingId: meta.ids.mbRecordingId,
        source: 'musicbrainz-caa',
        sourceBoost: 0.12
      });
    }
  }
  return candidates;
}

async function fetchArtistArtwork(nameOrMeta, signal) {
  const name = isObject(nameOrMeta) ? (nameOrMeta.artist || nameOrMeta.name || '') : String(nameOrMeta || '');
  const deezerArtistId = isObject(nameOrMeta) ? nameOrMeta.ids?.deezerArtistId : null;
  const key = normaliseArtist(name) || (deezerArtistId ? `id:${deezerArtistId}` : '');
  if (!key) return null;

  const cached = getArtworkCache('artist', key);
  if (cached) return { url: cached.url, source: cached.source, confidence: cached.confidence };

  return deduplicateRequests('artist', key, async sharedSignal => {
    let candidates = [];

    if (deezerArtistId) {
      const artist = await fetchJsonWithResilience(
        `${DEEZER_PROXY}/artist/${encodeURIComponent(deezerArtistId)}`,
        { signal: sharedSignal }
      ).catch(() => null);
      const url = artist?.picture_xl || artist?.picture_big || artist?.picture_medium || '';
      if (validImageUrl(url)) {
        candidates.push({
          url,
          artist: artist?.name || name,
          deezerArtistId: artist?.id,
          source: 'deezer-artist-id',
          sourceBoost: 0.2
        });
      }
    }

    if (!candidates.length && name) {
      const data = await fetchJsonWithResilience(
        `${DEEZER_PROXY}/search/artist?q=${encodeURIComponent(name)}&limit=5`,
        { signal: sharedSignal }
      ).catch(() => null);

      if (Array.isArray(data?.data)) {
        candidates = data.data
          .map(item => ({
            url: item?.picture_xl || item?.picture_big || item?.picture_medium || '',
            artist: item?.name || '',
            deezerArtistId: item?.id,
            source: 'deezer-artist',
            sourceBoost: 0.05
          }))
          .filter(c => validImageUrl(c.url));
      }
    }

    const ranked = rankArtworkCandidates(candidates, { artist: name, ids: { deezerArtistId } }, 'artist');
    for (const candidate of ranked) {
      const check = await validateImageResource(candidate.url, { signal: sharedSignal });
      if (check.valid) {
        setArtworkCache('artist', key, {
          url: candidate.url,
          source: candidate.source,
          confidence: candidate.score,
          verified: !check.unverifiedInNode
        });
        return { url: candidate.url, source: candidate.source, confidence: candidate.score };
      }
    }
    return null;
  }, signal);
}

// ============================================================================
// Motores públicos por categoría
// ============================================================================

export async function getTrackArtwork(track, options = {}) {
  const meta = validateArtworkMetadata(track);
  if (!meta) return FALLBACK_ARTWORK;

  const moddedTrack = applyModToTrack(track);
  const originalArtwork = validImageUrl(track.artwork)
    ? track.artwork
    : validImageUrl(track.thumbnail)
      ? track.thumbnail
      : validImageUrl(track.metadata?.artwork)
        ? track.metadata.artwork
        : '';

  if (moddedTrack?.modPackId && validImageUrl(moddedTrack.artwork) && moddedTrack.artwork !== originalArtwork) {
    const check = await validateImageResource(moddedTrack.artwork, { signal: options.signal });
    if (check.valid) return moddedTrack.artwork;
  }

  const key = trackKey(meta);
  if (key && !options.force) {
    const cached = getArtworkCache('track', key);
    if (cached) return cached.url;
  }

  return deduplicateRequests('track', key || meta.title, async sharedSignal => {
    const candidates = [];

    // 1. Metadata existente de Shunel
    try {
      const metadata = await getTrackMetadata(track, { signal: sharedSignal, force: options.force });
      if (validImageUrl(metadata?.artwork)) {
        candidates.push({
          url: metadata.artwork,
          title: metadata.title || meta.title,
          artist: metadata.artist || meta.artist,
          album: metadata.album || meta.album,
          source: 'shunel-metadata',
          sourceBoost: 0.15
        });
      }
    } catch (error) {
      if (error?.name === 'AbortError') throw error;
    }

    const highConfidenceMeta = rankArtworkCandidates(candidates, meta, 'track').find(c => c.score >= 0.8);
    if (highConfidenceMeta) {
      const check = await validateImageResource(highConfidenceMeta.url, { signal: sharedSignal });
      if (check.valid) {
        if (key) {
          setArtworkCache('track', key, {
            url: highConfidenceMeta.url,
            source: highConfidenceMeta.source,
            confidence: highConfidenceMeta.score,
            verified: !check.unverifiedInNode
          });
        }
        return highConfidenceMeta.url;
      }
    }

    // 2. Cover Art Archive / MusicBrainz si hay IDs
    const caaCandidates = await fetchCoverArtArchiveCandidates(meta, sharedSignal);
    candidates.push(...caaCandidates);

    // 3. Deezer Track/Album (NUNCA artist picture)
    const deezerCandidates = await fetchDeezerTrackCandidates(meta, sharedSignal);
    candidates.push(...deezerCandidates);

    // 4. iTunes
    if (candidates.length === 0) {
      const itunesCandidates = await fetchItunesTrackCandidates(meta, sharedSignal);
      candidates.push(...itunesCandidates);
    }

    const ranked = rankArtworkCandidates(candidates, meta, 'track');
    for (const candidate of ranked) {
      const check = await validateImageResource(candidate.url, { signal: sharedSignal });
      if (check.valid) {
        if (key) {
          setArtworkCache('track', key, {
            url: candidate.url,
            source: candidate.source,
            confidence: candidate.score,
            verified: !check.unverifiedInNode
          });
        }
        return candidate.url;
      }
    }

    if (validImageUrl(originalArtwork)) {
      const check = await validateImageResource(originalArtwork, { signal: sharedSignal });
      if (check.valid) return originalArtwork;
    }

    return FALLBACK_ARTWORK;
  }, options.signal);
}

export async function getAlbumArtwork(input, options = {}) {
  const meta = validateArtworkMetadata(input);
  if (!meta) return FALLBACK_ARTWORK;

  const key = albumKey(meta);
  if (key && !options.force) {
    const cached = getArtworkCache('album', key);
    if (cached) return cached.url;
  }

  return deduplicateRequests('album', key || meta.album || meta.title, async sharedSignal => {
    const candidates = [
      ...(await fetchCoverArtArchiveCandidates(meta, sharedSignal)),
      ...(await fetchDeezerTrackCandidates(meta, sharedSignal)),
      ...(await fetchItunesTrackCandidates({ ...meta, title: meta.album || meta.title }, sharedSignal))
    ];

    const ranked = rankArtworkCandidates(candidates, meta, 'album');
    for (const candidate of ranked) {
      const check = await validateImageResource(candidate.url, { signal: sharedSignal });
      if (check.valid) {
        if (key) {
          setArtworkCache('album', key, {
            url: candidate.url,
            source: candidate.source,
            confidence: candidate.score,
            verified: !check.unverifiedInNode
          });
        }
        return candidate.url;
      }
    }
    return FALLBACK_ARTWORK;
  }, options.signal);
}

export async function getArtistArtwork(artistOrTrack, options = {}) {
  const trackLike = isObject(artistOrTrack) ? artistOrTrack : { artist: String(artistOrTrack || '') };
  const entry = getArtistArtworkEntry(trackLike);
  if (entry && validImageUrl(entry.artwork)) {
    const check = await validateImageResource(entry.artwork, { signal: options.signal });
    if (check.valid) return entry.artwork;
  }

  const targetName = entry?.name || trackLike.artist || trackLike.name || trackLike.channelTitle || '';
  if (!targetName) return '';

  const result = await fetchArtistArtwork(
    { artist: targetName, ids: { deezerArtistId: entry?.ids?.deezer || trackLike.deezerArtistId } },
    options.signal
  );
  return result?.url || '';
}

export async function resolveArtwork(request, options = {}) {
  const category = options.category || request?.category || 'track';
  if (category === 'artist') return getArtistArtwork(request, options);
  if (category === 'album') return getAlbumArtwork(request, options);
  return getTrackArtwork(request, options);
}

// ============================================================================
// DOM & actualización visual por categoría
// ============================================================================

function getTargetsForCategory(category) {
  if (typeof document === 'undefined') return [];
  const targets = new Set();

  if (category === 'track') {
    const current = document.getElementById('currentThumbnail');
    const full = document.getElementById('fullPlayerThumbnail');
    if (current) targets.add(current);
    if (full) targets.add(full);
    for (const el of document.querySelectorAll('[data-shunel-artwork]')) {
      const role = el.getAttribute('data-shunel-artwork');
      if (!role || role === 'track') targets.add(el);
    }
  } else if (category === 'album') {
    for (const el of document.querySelectorAll('[data-shunel-artwork="album"]')) {
      targets.add(el);
    }
  } else if (category === 'artist') {
    for (const el of document.querySelectorAll('[data-shunel-artwork="artist"]')) {
      targets.add(el);
    }
  }
  return [...targets];
}

function setImageElement(image, url, alt, options = {}) {
  if (typeof HTMLImageElement === 'undefined' || !(image instanceof HTMLImageElement)) return;
  const isPrimaryPlayer = image.id === 'currentThumbnail' || image.id === 'fullPlayerThumbnail';
  image.loading = isPrimaryPlayer || options.eager ? 'eager' : 'lazy';
  image.decoding = 'async';
  image.alt = alt;

  const targetUrl = validImageUrl(url) ? url : FALLBACK_ARTWORK;
  if (image.getAttribute('src') === targetUrl) return;

  image.onerror = () => {
    image.onerror = null;
    image.src = FALLBACK_ARTWORK;
    if (isPrimaryPlayer && activeArtwork !== FALLBACK_ARTWORK) {
      activeArtwork = FALLBACK_ARTWORK;
      setCssArtworkVar('track', FALLBACK_ARTWORK);
    }
  };
  image.src = targetUrl;
}

function setCssArtworkVar(category, url) {
  if (typeof document === 'undefined' || !document.documentElement?.style) return;
  const varName = CSS_VARS[category] || CSS_VARS.track;
  if (!url) {
    document.documentElement.style.removeProperty(varName);
    return;
  }
  const safeCssUrl = String(url).replace(/["\\\n\r()]/g, '');
  document.documentElement.style.setProperty(varName, `url("${safeCssUrl}")`);
}

export function applyTrackArtwork(track, url = '', options = {}) {
  const artwork = validImageUrl(url)
    ? url
    : validImageUrl(track?.artwork)
      ? track.artwork
      : validImageUrl(track?.thumbnail)
        ? track.thumbnail
        : FALLBACK_ARTWORK;

  activeArtwork = artwork;
  const alt = `${track?.title || 'Canción'}${track?.artist ? ` — ${track.artist}` : ''}`;

  for (const image of getTargetsForCategory('track')) {
    setImageElement(image, artwork, alt, options);
  }

  setCssArtworkVar('track', artwork);
  if (typeof document !== 'undefined' && typeof CustomEvent !== 'undefined') {
    document.dispatchEvent(new CustomEvent('shunel:artwork-updated', {
      detail: { category: 'track', track, artwork }
    }));
  }
  return artwork;
}

export function applyAlbumArtwork(albumOrTrack, url = '', options = {}) {
  const artwork = validImageUrl(url) ? url : FALLBACK_ARTWORK;
  activeAlbumArtwork = artwork;
  const albumTitle = albumOrTrack?.album || albumOrTrack?.title || 'Álbum';
  const alt = `Portada del álbum ${albumTitle}${albumOrTrack?.artist ? ` — ${albumOrTrack.artist}` : ''}`;

  for (const image of getTargetsForCategory('album')) {
    setImageElement(image, artwork, alt, options);
  }

  setCssArtworkVar('album', artwork);
  if (typeof document !== 'undefined' && typeof CustomEvent !== 'undefined') {
    document.dispatchEvent(new CustomEvent('shunel:artwork-updated', {
      detail: { category: 'album', track: albumOrTrack, artwork }
    }));
  }
  return artwork;
}

export function applyArtistArtwork(artistOrTrack, url = '', options = {}) {
  const artwork = validImageUrl(url) ? url : '';
  activeArtistArtwork = artwork;
  const artistName = artistOrTrack?.artist || artistOrTrack?.name || 'Artista';
  const alt = `Fotografía de ${artistName}`;

  for (const image of getTargetsForCategory('artist')) {
    setImageElement(image, artwork || FALLBACK_ARTWORK, alt, options);
  }

  setCssArtworkVar('artist', artwork);
  if (typeof document !== 'undefined' && typeof CustomEvent !== 'undefined') {
    document.dispatchEvent(new CustomEvent('shunel:artwork-updated', {
      detail: { category: 'artist', artist: artistName, artwork }
    }));
  }
  return artwork;
}

// Compatibilidad pública preservada
export function applyArtwork(track, url = '', options = {}) {
  return applyTrackArtwork(track, url, options);
}

// ============================================================================
// Coordinador principal y ciclo de vida
// ============================================================================

export async function loadArtwork(track, options = {}) {
  if (!track) return applyTrackArtwork(null, FALLBACK_ARTWORK);

  const key = trackKey(track);
  if (key && key === activeTrackKey && !options.force && activeArtwork !== FALLBACK_ARTWORK) {
    return activeArtwork;
  }

  activeGeneration += 1;
  const generation = activeGeneration;
  activeTrack = track;
  activeTrackKey = key;

  requestController?.abort();
  const localController = new AbortController();
  requestController = localController;
  activeConsumers.add(localController);

  const onExternalAbort = () => localController.abort();
  options.signal?.addEventListener?.('abort', onExternalAbort, { once: true });

  const isCurrent = () => generation === activeGeneration && key === activeTrackKey;

  try {
    // Pintado inmediato optimista si la canción ya trae thumbnail/portada válida (no de artista)
    const immediateUrl = validImageUrl(track.artwork)
      ? track.artwork
      : validImageUrl(track.thumbnail)
        ? track.thumbnail
        : '';
    if (immediateUrl) {
      applyTrackArtwork(track, immediateUrl);
    }

    const resolvedTrackArtwork = await getTrackArtwork(track, {
      signal: localController.signal,
      force: options.force
    });

    if (!isCurrent()) return activeArtwork;
    const applied = applyTrackArtwork(track, resolvedTrackArtwork);

    // En paralelo no bloqueante: actualizar contenedores dedicados de artista si existen en el DOM
    if (getTargetsForCategory('artist').length > 0) {
      void getArtistArtwork(track, { signal: localController.signal })
        .then(artistUrl => {
          if (isCurrent() && validImageUrl(artistUrl)) {
            applyArtistArtwork(track, artistUrl);
          }
        })
        .catch(() => {});
    }

    return applied;
  } catch (error) {
    if (error?.name === 'AbortError' || !isCurrent()) {
      return activeArtwork;
    }
    diagnostics.lastError = error?.message || 'Error al cargar portada.';
    diagnostics.requestsFailed += 1;
    return applyTrackArtwork(track, FALLBACK_ARTWORK);
  } finally {
    options.signal?.removeEventListener?.('abort', onExternalAbort);
    activeConsumers.delete(localController);
    if (requestController === localController) {
      requestController = null;
    }
  }
}

export function getArtworkFallback(category = 'track') {
  return category === 'artist' ? '' : FALLBACK_ARTWORK;
}

export function resetArtworkState() {
  activeGeneration += 1;
  cancelArtworkRequest();
  activeTrack = null;
  activeTrackKey = '';
  activeArtwork = FALLBACK_ARTWORK;
  activeAlbumArtwork = FALLBACK_ARTWORK;
  activeArtistArtwork = '';
  memoryCache.track = null;
  memoryCache.album = null;
  memoryCache.artist = null;
  cacheMigrated = false;
  applyTrackArtwork(null, FALLBACK_ARTWORK);
  setCssArtworkVar('album', '');
  setCssArtworkVar('artist', '');
}

export function initArtwork() {
  if (initialized || typeof document === 'undefined') return;
  initialized = true;
  migrateArtworkCache();

  const onTrackEvent = event => {
    const track = event?.detail?.track || event?.detail;
    if (validateArtworkMetadata(track)) {
      void loadArtwork(track);
    }
  };

  const onModsChanged = () => {
    if (activeTrack) {
      void loadArtwork(activeTrack, { force: true });
    }
  };

  const listeners = [
    ['shunel:track-change', onTrackEvent],
    ['shunel:play-request', onTrackEvent],
    ['shunel:mods-changed', onModsChanged]
  ];

  for (const [eventName, handler] of listeners) {
    document.addEventListener(eventName, handler);
    registeredListeners.push([eventName, handler]);
  }
}

export function destroyArtwork() {
  if (typeof document !== 'undefined') {
    for (const [eventName, handler] of registeredListeners) {
      document.removeEventListener(eventName, handler);
    }
  }
  registeredListeners.length = 0;
  initialized = false;
  cancelArtworkRequest();
  inFlightRequests.clear();
}

export function getArtworkDiagnostics() {
  return {
    ...diagnostics,
    initialized,
    activeTrackKey,
    activeArtwork,
    activeAlbumArtwork,
    activeArtistArtwork,
    inFlightCount: inFlightRequests.size,
    queuedNetworkRequests: networkQueue.length
  };
}