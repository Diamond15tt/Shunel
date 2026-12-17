import {
  searchTracks,
  searchPopularTracks,
  searchNewTracks
} from "./search.js";

import { initCostaRicaTop50 } from "./charts.js";
import YouTubePlayer from "./player.js?v=2";
import { QueueManager } from "./queue.js";
import { MusicLibrary } from "./library.js";
import { ShunelUI } from "./ui.js";
import { Storage } from "./storage.js";
import { loadLyricsForTrack, syncLyricsProgress } from "./lyrics.js";

// Módulos de Shunel
import { loadArtwork, applyArtwork, initArtwork } from "./artwork.js";
import {
  applyModToTrack,
  applyActiveMod,
  importModPack,
  listModPacks,
  enableModPack,
  disableModPack
} from "./mods.js";
import { startRadio, getRadioState, stopRadio, playRadioTrack } from "./radio.js";
import { getRecommendations, resolveRecommendation } from "./recommendations.js";
import { discoverTracks, discoverByMood } from "./discovery.js";
import { askShunelAIFull } from "./ai.js";

// El cerebro: gusto, ranking, shuffle y texto (sin DOM)
import {
  ShunelBrain,
  cleanTitle,
  cleanArtist,
  scoreSearchMatch,
  artistKey
} from "./brain.js";

/* =========================================================================
   SHUNEL — APP CONTROLLER v2 ("cerebro")
   ========================================================================= */

const ui = new ShunelUI();
const queue = new QueueManager();
const library = new MusicLibrary();
const brain = new ShunelBrain();

let player = null;
let currentTrack = null;
let searchController = null;
let chartSearchController = null;
let isPlaying = false;
let progressTimer = null;
let progressIntervalMs = 250;
let queuePanelOpen = false;
let costaRicaTop50 = null;
let top50Initialized = false;
let recommendationController = null;
let discoveryController = null;
let autoplayController = null;
let aiController = null;
let aiMessages = [];
let aiBusy = false;
let radioTracks = [];
let unresolvedToken = 0;
let lastLoadedLyricsId = "";
let lastLoadedArtworkId = "";
let lastSearchQuery = "";
let lastQueueTrigger = null;
let lastFullPlayerTrigger = null;
let lastQueueSnapshot = null;
let lastDockTapAt = 0;

const mediaSession = navigator.mediaSession || null;
const isIOSDevice =
  /iP(hone|od|ad)/.test(navigator.userAgent || "") ||
  (/Macintosh/.test(navigator.userAgent || "") && navigator.maxTouchPoints > 1);
const reducedTransparency = window.matchMedia?.("(prefers-reduced-transparency: reduce)");

// Estado de la reproducción (una sola fuente de verdad)
const playback = {
  token: 0,
  phase: "idle",
  listened: 0,
  lastTick: 0,
  lastPosition: 0,
  lastDuration: 0,
  resumeAt: 0,
  pendingResume: false,
  retryCount: 0,
  watchdogRetried: false,
  errorStreak: 0,
  prefetchToken: -1,
  resolvePrefetchId: "",
  finished: false,
  muted: false,
  watchdog: null,
  silentPauseTimer: null,
  fadeTimer: null
};

const autoplayIds = new Set();
const artworkColorCache = new Map();

// Temporizador de apagado
const sleep = { mode: "off", endsAt: 0, timer: null, fading: false };
const SLEEP_STEPS = ["off", 15, 30, 60, "track"];

// Pestañas: solo una suena a la vez
const TAB_ID = Math.random().toString(36).slice(2);
let channel = null;

const RESUME_KEY = "shunel_resume_v1";
const SHUFFLE_KEY = "shunel_shuffle_order_v1";
const HOME_TABS_KEY = "shunel_home_active_tab_v1";
const VOLUME_KEY = "shunel_volume_v1";
const SEARCH_HISTORY_KEY = "shunel_search_history_v1";
const AI_HISTORY_KEY = "shunel_ai_history_v1";
const AI_MEMORY_KEY = "shunel_ai_memory_v1";
const CHART_CACHE_KEY = "shunel_chart_cache_v1";
const YT_ID_RE = /^[a-zA-Z0-9_-]{11}$/;
const YT_STATE = { UNSTARTED: -1, ENDED: 0, PLAYING: 1, PAUSED: 2, BUFFERING: 3, CUED: 5 };

/* =========================================================================
   1. HELPERS
   ========================================================================= */

function getArtist(track) {
  return String(track?.artist || track?.channel || track?.channelTitle || "Shunel").trim();
}

function normalizeTrack(track) {
  if (!track) return null;
  const artist = getArtist(track);
  return {
    ...track,
    artist,
    channel: track.channel || artist,
    channelTitle: track.channelTitle || artist,
    videoId: track.videoId || track.id || ""
  };
}

function getTrackArtwork(track) {
  let url = track?.artwork || track?.thumbnail || track?.thumbnailUrl || track?.image || "/assets/placeholder.svg";
  url = String(url);
  if (url.startsWith("//")) url = `https:${url}`;
  return url;
}

function ensureStylesheet(href) {
  const exists = [...document.styleSheets].some(sheet => {
    try { return sheet.href && new URL(sheet.href).pathname === href; }
    catch { return false; }
  });
  if (exists) return;
  const link = document.createElement("link");
  link.rel = "stylesheet";
  link.href = href;
  document.head.appendChild(link);
}

function makeElement(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function formatTime(seconds) {
  const value = Math.max(0, Math.floor(Number(seconds) || 0));
  return `${Math.floor(value / 60)}:${String(value % 60).padStart(2, "0")}`;
}

function getRepeatMode() {
  if (typeof queue.getRepeatMode === "function") return queue.getRepeatMode();
  const mode = queue.repeat;
  return mode === "all" || mode === "one" ? mode : "off";
}

function setRepeatMode(mode) {
  const safeMode = mode === "all" || mode === "one" ? mode : "off";
  if (typeof queue.repeatMode === "function") queue.repeatMode(safeMode);
  else queue.repeat = safeMode;
}

function safeNumber(fn, fallback = 0) {
  try {
    const value = Number(fn());
    return Number.isFinite(value) ? value : fallback;
  } catch {
    return fallback;
  }
}

function getPosition() { return safeNumber(() => player?.getCurrentTime?.()); }
function getDuration() { return safeNumber(() => player?.getDuration?.()); }

function getBarVolume(fallback = 75) {
  const raw = ui.elements.volumeBar?.value;
  if (raw === undefined || raw === null || raw === "") return fallback;
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? Math.max(0, Math.min(100, parsed)) : fallback;
}

function isTypingTarget(target) {
  if (!(target instanceof Element)) return false;
  return Boolean(target.closest("input, textarea, select, [contenteditable='true']"));
}

function isModalDialogOpen() {
  return Boolean(document.querySelector("dialog[open]"));
}

function haptic(ms = 10) {
  if (isIOSDevice) return;
  try { navigator.vibrate?.(ms); } catch {}
}

let quotaWarned = false;
function safeStorageSet(storage, key, value) {
  try {
    storage.setItem(key, value);
    return true;
  } catch (error) {
    if (!quotaWarned && error?.name === "QuotaExceededError") {
      quotaWarned = true;
      ui.toastMessage("Almacenamiento lleno. Puedes exportar una copia desde Apariencia.");
    }
    return false;
  }
}

const idle = window.requestIdleCallback
  ? callback => window.requestIdleCallback(callback, { timeout: 400 })
  : callback => setTimeout(callback, 60);

/* =========================================================================
   2. RENDER AGRUPADO
   ========================================================================= */

const pendingRender = new Set();
let renderScheduled = false;

function scheduleRender(...parts) {
  parts.forEach(part => pendingRender.add(part));
  if (renderScheduled) return;
  renderScheduled = true;
  requestAnimationFrame(() => {
    renderScheduled = false;
    const queuedParts = [...pendingRender];
    pendingRender.clear();
    if (queuedParts.includes("queue")) renderQueueNow();
    if (queuedParts.includes("collections")) idle(renderCollectionsNow);
  });
}

function refreshCollections() { scheduleRender("collections"); }
function refreshQueue() { scheduleRender("queue"); }

/* =========================================================================
   3. iOS: AUDIO SILENCIOSO + AUDIO SESSION
   ========================================================================= */

const SILENT_WAV_DATA_URI =
  "data:audio/wav;base64,UklGRigAAABXQVZFZm10IBAAAAABAAEARKwAAIhYAQACABAAZGF0YQQAAACAgICA";

const silentAudio = document.createElement("audio");
silentAudio.src = SILENT_WAV_DATA_URI;
silentAudio.loop = true;
silentAudio.setAttribute("playsinline", "");
silentAudio.setAttribute("webkit-playsinline", "");

function triggerIOSAudioContext() {
  if (!isIOSDevice) return;
  clearTimeout(playback.silentPauseTimer);
  playback.silentPauseTimer = null;
  try {
    if (silentAudio.paused) {
      const result = silentAudio.play();
      if (result?.catch) result.catch(() => {});
    }
  } catch {}
}

function pauseIOSAudioContext(immediate = false) {
  if (!isIOSDevice) return;
  clearTimeout(playback.silentPauseTimer);
  playback.silentPauseTimer = null;
  if (immediate) {
    try { silentAudio.pause(); } catch {}
    return;
  }
  playback.silentPauseTimer = setTimeout(() => {
    playback.silentPauseTimer = null;
    if (!isPlaying && playback.phase !== "loading") {
      try { silentAudio.pause(); } catch {}
    }
  }, 4000);
}

if (isIOSDevice) {
  document.addEventListener("pointerdown", triggerIOSAudioContext, { once: true });
}

try {
  if (navigator.audioSession && "type" in navigator.audioSession) {
    navigator.audioSession.type = "playback";
  }
} catch {}

/* =========================================================================
   4. FONDO DINÁMICO DEL REPRODUCTOR
   ========================================================================= */

let artworkColorRequest = 0;
let artworkFetchController = null;
let showRemainingTime = false;

function applySongColor(color, secondary = "") {
  const fullPlayer = document.getElementById("fullPlayer");
  if (fullPlayer) {
    fullPlayer.style.setProperty("--song-color", color);
    if (secondary) fullPlayer.style.setProperty("--shunel-song-secondary", secondary);
  }
  document.documentElement.style.setProperty("--song-color", color);
  if (secondary) document.documentElement.style.setProperty("--shunel-song-secondary", secondary);
}

function toReadableTitleCase(text) {
  const raw = String(text || "").trim();
  if (!raw) return "";
  const letters = raw.replace(/[^a-zA-ZÁÉÍÓÚÜÑáéíóúüñ]/g, "");
  const uppers = raw.replace(/[^A-ZÁÉÍÓÚÜÑ]/g, "");
  if (letters.length > 4 && uppers.length / letters.length > 0.65) {
    const minor = new Set(["de", "del", "la", "el", "en", "y", "a", "con", "por", "para", "sin", "the", "of", "in", "on", "to"]);
    return raw
      .toLowerCase()
      .split(/\s+/)
      .map((w, idx) => (idx > 0 && minor.has(w) ? w : w.charAt(0).toUpperCase() + w.slice(1)))
      .join(" ");
  }
  return raw;
}

function polishFullPlayerMetadata(track) {
  if (!track) return;
  const artistRaw = cleanArtist(getArtist(track)) || getArtist(track);
  let titleRaw = cleanTitle(track.title || track.name || "") || track.title || "Nada sonando";
  const escapedArtist = artistRaw.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  if (escapedArtist) {
    titleRaw = titleRaw.replace(new RegExp(`^${escapedArtist}\\s*[-–—|:]\\s*`, "i"), "").trim();
  }
  const displayTitle = toReadableTitleCase(titleRaw) || titleRaw;
  const fullTitle = document.getElementById("fullPlayerTitle");
  if (fullTitle) fullTitle.textContent = displayTitle;
  const fullChannel = document.getElementById("fullPlayerChannel");
  if (fullChannel) {
    fullChannel.textContent = track.album ? `${artistRaw} · ${track.album}` : artistRaw;
  }
  const miniTitle = document.getElementById("currentTitle");
  if (miniTitle) miniTitle.textContent = displayTitle;
  const miniChannel = document.getElementById("currentChannel");
  if (miniChannel) miniChannel.textContent = artistRaw;
}

function syncThumbnailCropFlag(url) {
  const thumb = document.getElementById("fullPlayerThumbnail");
  if (!thumb) return;
  const isYt = /(?:ytimg\.com|youtube\.com)/i.test(String(url || ""));
  thumb.dataset.ytThumb = isYt ? "1" : "0";
}

function extractVibrantColorFromImage(image) {
  const canvas = document.createElement("canvas");
  const context = canvas.getContext("2d", { willReadFrequently: true });
  if (!context) throw new Error("Canvas no disponible");
  canvas.width = 48;
  canvas.height = 48;
  context.drawImage(image, 0, 0, 48, 48);
  const pixels = context.getImageData(0, 0, 48, 48).data;

  let weightedR = 0, weightedG = 0, weightedB = 0, totalWeight = 0;
  let peakR = 0, peakG = 0, peakB = 0, peakScore = 0;
  let fallbackR = 0, fallbackG = 0, fallbackB = 0, fallbackCount = 0;

  for (let i = 0; i < pixels.length; i += 4) {
    if (pixels[i + 3] < 128) continue;
    const r = pixels[i], g = pixels[i + 1], b = pixels[i + 2];
    fallbackR += r; fallbackG += g; fallbackB += b; fallbackCount++;

    const max = Math.max(r, g, b);
    const min = Math.min(r, g, b);
    const luma = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
    if (max < 28 || min > 236) continue;

    const saturation = max === 0 ? 0 : (max - min) / max;
    const lumaWeight = 1 - Math.abs(luma - 0.5) * 1.15;
    const weight = Math.max(0.1, Math.pow(saturation, 1.6) * 4.5 + Math.max(0, lumaWeight) * 0.6);

    if (saturation > 0.22 && weight > peakScore) {
      peakScore = weight;
      peakR = r; peakG = g; peakB = b;
    }

    weightedR += r * weight;
    weightedG += g * weight;
    weightedB += b * weight;
    totalWeight += weight;
  }

  if (!totalWeight && !fallbackCount) throw new Error("Sin colores");
  let useR = totalWeight ? weightedR / totalWeight : fallbackR / fallbackCount;
  let useG = totalWeight ? weightedG / totalWeight : fallbackG / fallbackCount;
  let useB = totalWeight ? weightedB / totalWeight : fallbackB / fallbackCount;

  const useSat = (Math.max(useR, useG, useB) - Math.min(useR, useG, useB)) / (Math.max(useR, useG, useB) || 1);
  if (peakScore > 0 && useSat < 0.24) {
    useR = useR * 0.35 + peakR * 0.65;
    useG = useG * 0.35 + peakG * 0.65;
    useB = useB * 0.35 + peakB * 0.65;
  }

  const avg = (useR + useG + useB) / 3;
  const scale = avg > 175 ? 0.62 : avg > 130 ? 0.78 : avg < 45 ? 1.32 : 0.94;
  useR = Math.min(235, Math.round(useR * scale));
  useG = Math.min(235, Math.round(useG * scale));
  useB = Math.min(235, Math.round(useB * scale));
  const secR = Math.max(12, Math.round(useR * 0.55));
  const secG = Math.max(12, Math.round(useG * 0.55));
  const secB = Math.max(12, Math.round(useB * 0.55));
  return {
    primary: `rgb(${useR}, ${useG}, ${useB})`,
    secondary: `rgb(${secR}, ${secG}, ${secB})`
  };
}

async function setFullPlayerBackground(track) {
  const fullPlayer = document.getElementById("fullPlayer");
  if (!fullPlayer || !track) return;

  const artUrl = getTrackArtwork(track);
  syncThumbnailCropFlag(artUrl);

  if (reducedTransparency?.matches) {
    applySongColor("#1a1a1a");
    return;
  }

  if (artworkColorCache.has(artUrl)) {
    const cached = artworkColorCache.get(artUrl);
    if (typeof cached === "string") applySongColor(cached);
    else applySongColor(cached.primary, cached.secondary);
    return;
  }

  const requestId = ++artworkColorRequest;
  artworkFetchController?.abort();
  const controller = new AbortController();
  artworkFetchController = controller;
  let objectUrl = "";

  try {
    let srcToLoad = artUrl;
    if (/^https?:\/\//i.test(artUrl)) {
      const resp = await fetch(artUrl, { mode: "cors", cache: "no-store", signal: controller.signal });
      if (resp.ok) {
        const blob = await resp.blob();
        objectUrl = URL.createObjectURL(blob);
        srcToLoad = objectUrl;
      }
    }

    const image = new Image();
    if (!objectUrl) image.crossOrigin = "anonymous";
    image.decoding = "async";

    await new Promise((resolve, reject) => {
      image.onload = resolve;
      image.onerror = reject;
      image.src = srcToLoad;
    });

    if (requestId !== artworkColorRequest) return;
    const colors = extractVibrantColorFromImage(image);
    if (artworkColorCache.size > 40) artworkColorCache.delete(artworkColorCache.keys().next().value);
    artworkColorCache.set(artUrl, colors);
    applySongColor(colors.primary, colors.secondary);
  } catch (error) {
    if (controller.signal.aborted || error?.name === "AbortError") return;
    if (requestId === artworkColorRequest) applySongColor("#242424");
  } finally {
    if (objectUrl) URL.revokeObjectURL(objectUrl);
    if (artworkFetchController === controller) artworkFetchController = null;
  }
}

window.addEventListener("shunel:artwork-updated", event => {
  const detail = event.detail || {};
  if (currentTrack && detail.track?.videoId === currentTrack.videoId) {
    setFullPlayerBackground({ ...currentTrack, artwork: detail.artwork });
    updateMediaMetadata({ ...currentTrack, artwork: detail.artwork });
  }
});

/* =========================================================================
   5. MEDIA SESSION
   ========================================================================= */

function artworkType(url) {
  const clean = String(url).split("?")[0].toLowerCase();
  if (clean.endsWith(".png")) return "image/png";
  if (clean.endsWith(".webp")) return "image/webp";
  if (clean.endsWith(".svg")) return "image/svg+xml";
  return "image/jpeg";
}

function updateMediaMetadata(track) {
  if (!mediaSession || !track) return;
  try {
    if (!("MediaMetadata" in window)) return;
    const rawArt = getTrackArtwork(track);
    const artwork = rawArt.includes("placeholder.svg") ? "/assets/logo.png" : rawArt;
    const type = artworkType(artwork);
    mediaSession.metadata = new MediaMetadata({
      title: cleanTitle(track.title || track.name) || track.title || "Reproduciendo",
      artist: cleanArtist(getArtist(track)) || getArtist(track),
      album: track.album || "Shunel",
      artwork: [
        { src: artwork, sizes: "96x96", type },
        { src: artwork, sizes: "256x256", type },
        { src: "/assets/logo.png", sizes: "360x360", type: "image/png" }
      ]
    });
  } catch (error) {
    console.warn("[Shunel] No se pudo actualizar Media Session:", error);
  }
}

function updateMediaPlaybackState(state) {
  if (!mediaSession) return;
  try {
    mediaSession.playbackState = state === true ? "playing" : state === "none" ? "none" : "paused";
  } catch (error) {
    console.warn("[Shunel] Error de estado multimedia:", error);
  }
}

function updateMediaPosition() {
  if (!mediaSession || typeof mediaSession.setPositionState !== "function" || !player) return;
  try {
    const duration = getDuration();
    const position = getPosition();
    if (!(duration > 0)) return;
    mediaSession.setPositionState({
      duration,
      playbackRate: 1,
      position: Math.min(Math.max(position, 0), duration)
    });
  } catch {}
}

function seekBy(offset) {
  if (!player || !currentTrack) return;
  const duration = getDuration();
  const target = Math.max(0, getPosition() + offset);
  seekTo(duration > 0 ? Math.min(duration - 0.5, target) : target);
}

function seekTo(seconds) {
  if (!player) return;
  const parsed = Number(seconds);
  if (!Number.isFinite(parsed)) return;
  const value = Math.max(0, parsed);
  if (playback.pendingResume) {
    playback.resumeAt = value;
    const duration = playback.lastDuration || 0;
    ui.setProgress(value, duration);
    syncLyricsProgress(value);
    const fullBar = document.getElementById("fullProgressBar");
    if (fullBar && duration > 0) {
      fullBar.style.setProperty("--progress-pct", `${Math.min(100, Math.max(0, (value / duration) * 100)).toFixed(2)}%`);
    }
    saveResumeState(true);
    return;
  }
  try { player.seekTo(value); } catch {}
  playback.lastPosition = value;
  ui.setProgress(value, getDuration());
  syncLyricsProgress(value);
  updateMediaPosition();
}

function setupMediaSession() {
  if (!mediaSession) return;
  const actions = {
    play: () => { if (currentTrack) { triggerIOSAudioContext(); resumeOrStart(); } },
    pause: () => { pauseIOSAudioContext(); player?.pause?.(); },
    stop: () => { pauseIOSAudioContext(true); player?.pause?.(); updateMediaPlaybackState(false); },
    nexttrack: () => playNext(),
    previoustrack: () => playPrevious(),
    seekto: details => { if (Number.isFinite(details.seekTime)) seekTo(details.seekTime); },
    seekbackward: details => seekBy(-(details.seekOffset || 10)),
    seekforward: details => seekBy(details.seekOffset || 10)
  };
  Object.entries(actions).forEach(([action, handler]) => {
    try { mediaSession.setActionHandler(action, handler); } catch {}
  });
}

/* =========================================================================
   6. NAVEGACIÓN
   ========================================================================= */

function navigateToView(viewName) {
  if (!viewName) return false;
  const success = ui.showView(viewName);
  if (!success) {
    console.warn(`[Shunel] Vista no encontrada: ${viewName}`);
    return false;
  }
  if (viewName === "library" || viewName === "history") {
    refreshCollections();
  }
  if (isPlaying) startProgressUpdates();
  return true;
}

function bindNavigation() {
  document.querySelectorAll("[data-view]").forEach(button => {
    button.addEventListener("click", event => {
      event.preventDefault();
      navigateToView(button.dataset.view);
      const filter = button.dataset.libraryFilter;
      if (filter) setLibraryFilter(filter);
    });
  });

  document.addEventListener("click", event => {
    const target = event.target;
    if (!(target instanceof Element)) return;
    if (target.closest("#openLyricsButton")) {
      event.preventDefault();
      closeFullPlayer();
      navigateToView("lyrics");
    }
    if (target.closest("#profileButton")) {
      navigateToView("library");
    }
  });
}

/* =========================================================================
   7. BIBLIOTECA: FILTROS Y COLECCIONES
   ========================================================================= */

function setLibraryFilter(filter) {
  const libraryList = document.getElementById("libraryList");
  const favoritesList = document.getElementById("favoritesList");
  if (!libraryList || !favoritesList) return;
  const favorites = filter === "favorites";
  libraryList.hidden = favorites;
  favoritesList.hidden = !favorites;
  document.querySelectorAll("[data-library-filter]").forEach(button => {
    const active = button.dataset.libraryFilter === filter;
    button.classList.toggle("active", active);
    button.setAttribute("aria-pressed", String(active));
  });
}

function bindLibraryFilters() {
  document.querySelectorAll("[data-library-filter]").forEach(button => {
    button.addEventListener("click", () => setLibraryFilter(button.dataset.libraryFilter));
  });
}

let lastRecentSignature = "";

function renderCollectionsNow() {
  const play = track => selectAndPlayTrack(track, { context: "user" });
  const libraryActive = document.getElementById("view-library")?.classList.contains("active");
  const historyActive = document.getElementById("view-history")?.classList.contains("active");

  if (libraryActive || !document.getElementById("libraryList")?.childElementCount) {
    ui.renderCollection("library", library.getLibrary(), track => ({
      play,
      favorite: toggleFavorite,
      isFavorite: library.isFavorite(track.videoId),
      remove: item => {
        library.remove(item.videoId);
        refreshCollections();
        ui.toastMessage("Canción eliminada de tu biblioteca.");
      },
      add: addToQueue
    }));

    ui.renderCollection("favorites", library.getFavorites(), () => ({
      play,
      favorite: toggleFavorite,
      isFavorite: true,
      add: addToQueue
    }));
  }

  if (historyActive || !document.getElementById("historyList")?.childElementCount) {
    ui.renderCollection("history", library.getHistory(), track => ({
      play,
      favorite: toggleFavorite,
      isFavorite: library.isFavorite(track.videoId),
      add: addToQueue
    }));
  }

  const recent = document.getElementById("homeRecentList");
  if (!recent) return;
  const tracks = library.getHistory().slice(0, 6);
  const signature = tracks.map(track => track.videoId).join(",");
  if (signature === lastRecentSignature && recent.childElementCount) return;
  lastRecentSignature = signature;
  recent.replaceChildren();
  if (!tracks.length) {
    recent.append(makeElement("p", "muted", "Tus canciones recientes aparecerán aquí."));
    return;
  }
  tracks.forEach(track => {
    const row = makeElement("button", "track-row shunel-recent-track");
    row.type = "button";
    const image = makeElement("img", "track-art");
    image.src = getTrackArtwork(track);
    image.alt = "";
    image.width = 48;
    image.height = 48;
    image.loading = "lazy";
    image.decoding = "async";
    image.onerror = () => {
      image.onerror = null;
      image.src = "/assets/placeholder.svg";
    };
    const text = makeElement("span", "track-row-text track-main");
    const cleanT = toReadableTitleCase(cleanTitle(track.title || "") || track.title || "Sin título");
    const cleanA = cleanArtist(getArtist(track)) || getArtist(track);
    text.append(makeElement("strong", "track-name", cleanT));
    text.append(makeElement("small", "track-channel", cleanA));
    row.append(image, text);
    row.addEventListener("click", () => play(track));
    recent.append(row);
  });
}

/* =========================================================================
   8. COLA
   ========================================================================= */

function isAutoplayItem(track) {
  return track?.source === "autoplay" || autoplayIds.has(track?.videoId);
}

function updateQueueUIExtras(items) {
  const title = document.getElementById("queueTitle");
  if (title) {
    title.textContent = items.length ? `Tu cola (${items.length})` : "Tu cola";
  }
  const fullQueueBtn = document.querySelector("#fullQueueToggle span");
  if (fullQueueBtn) {
    fullQueueBtn.textContent = items.length ? `Cola · ${items.length}` : "Cola";
  }
  const upNextChip = document.getElementById("fullUpNextChip");
  const upNextTitle = document.getElementById("fullUpNextTitle");
  const upNextArt = document.getElementById("fullUpNextArt");
  if (upNextChip && upNextTitle) {
    const nextItem = items[0];
    if (nextItem) {
      upNextTitle.textContent = toReadableTitleCase(cleanTitle(nextItem.title || "") || nextItem.title || "Siguiente");
      if (upNextArt) upNextArt.src = getTrackArtwork(nextItem);
      upNextChip.hidden = false;
    } else {
      upNextChip.hidden = true;
    }
  }

  const panel = document.getElementById("queuePanel");
  const clearBtn = document.getElementById("clearQueue");
  if (!panel || !clearBtn) return;

  let tools = document.getElementById("shunelQueueTools");
  if (!tools) {
    tools = makeElement("div", "shunel-feature-actions");
    tools.id = "shunelQueueTools";

    const clearAutoBtn = makeElement("button", "text-button", "Limpiar Autoplay");
    clearAutoBtn.type = "button";
    clearAutoBtn.id = "shunelClearAutoplayBtn";
    clearAutoBtn.addEventListener("click", () => {
      clearAutoplayItems();
      ui.toastMessage("Sugerencias de Autoplay eliminadas de la cola.");
    });

    const undoBtn = makeElement("button", "text-button", "Deshacer vaciado");
    undoBtn.type = "button";
    undoBtn.id = "shunelUndoQueueBtn";
    undoBtn.hidden = true;
    undoBtn.addEventListener("click", () => {
      if (!Array.isArray(lastQueueSnapshot) || !lastQueueSnapshot.length) return;
      queue.replaceQueue(lastQueueSnapshot);
      lastQueueSnapshot.forEach(item => {
        if (item?.source === "autoplay") autoplayIds.add(item.videoId);
      });
      lastQueueSnapshot = null;
      undoBtn.hidden = true;
      ui.toastMessage("Cola restaurada.");
    });

    tools.append(clearAutoBtn, undoBtn);
    clearBtn.insertAdjacentElement("beforebegin", tools);
  }

  const hasAuto = items.some(isAutoplayItem);
  const clearAutoBtn = document.getElementById("shunelClearAutoplayBtn");
  const undoBtn = document.getElementById("shunelUndoQueueBtn");
  if (clearAutoBtn) clearAutoBtn.hidden = !hasAuto;
  if (undoBtn) undoBtn.hidden = !(Array.isArray(lastQueueSnapshot) && lastQueueSnapshot.length && !items.length);
  clearBtn.hidden = !items.length;
}

function renderQueueNow() {
  const items = queue.getItems();
  ui.renderQueue(
    items,
    currentTrack?.videoId,
    (track, index) => {
      const currentItems = queue.getItems();
      const at = currentItems[index]?.videoId === track?.videoId
        ? index
        : currentItems.findIndex(item => item.videoId === track?.videoId);
      if (at > 0) queue.moveToTop(at);
      if (at < 0) {
        selectAndPlayTrack(track, { context: "queue" });
        return;
      }
      playNext({ reason: "switch" });
    },
    index => {
      const item = queue.getItems()[index];
      queue.remove(index);
      if (item) autoplayIds.delete(item.videoId);
    }
  );
  updateQueueUIExtras(items);
  void prefetchNextQueueItem();
}

async function prefetchNextQueueItem() {
  const next = queue.getItems()[0];
  if (!next || next.videoId || !next.needsResolve || !next.title) return;
  const key = `${next.title}::${getArtist(next)}`;
  if (playback.resolvePrefetchId === key) return;
  playback.resolvePrefetchId = key;
  try {
    const resolved = await resolveRecommendation(next);
    if (!resolved?.videoId) return;
    const items = queue.getItems();
    const idx = items.findIndex(item => !item.videoId && item.title === next.title && getArtist(item) === getArtist(next));
    if (idx >= 0) {
      items[idx] = { ...items[idx], ...resolved, needsResolve: false };
      queue.replaceQueue(items);
    }
  } catch {}
}

function toggleQueuePanel(open) {
  const nextState = Boolean(open);
  if (nextState && !queuePanelOpen && document.activeElement instanceof HTMLElement) {
    lastQueueTrigger = document.activeElement;
  }
  queuePanelOpen = nextState;
  ui.toggleQueue(queuePanelOpen);
  document.querySelectorAll("#queueToggle, #fullPlayerQueue, #fullQueueToggle").forEach(button => {
    button.setAttribute("aria-expanded", String(queuePanelOpen));
  });
  syncVideoOverlayPosition();
  if (!queuePanelOpen && lastQueueTrigger?.isConnected) {
    requestAnimationFrame(() => lastQueueTrigger?.focus?.({ preventScroll: true }));
  }
}

function bindQueueEvents() {
  document.getElementById("queueToggle")?.addEventListener("click", () => toggleQueuePanel(!queuePanelOpen));
  document.getElementById("closeQueue")?.addEventListener("click", () => toggleQueuePanel(false));
  document.getElementById("clearQueue")?.addEventListener("click", () => {
    const current = queue.getItems();
    if (!current.length) return;
    lastQueueSnapshot = current.map(item => ({ ...item }));
    queue.clear();
    autoplayIds.clear();
    ui.toastMessage("Cola vaciada. Puedes deshacerlo desde el panel.");
  });
  document.getElementById("fullPlayerQueue")?.addEventListener("click", () => toggleQueuePanel(!queuePanelOpen));
  document.getElementById("fullQueueToggle")?.addEventListener("click", () => toggleQueuePanel(!queuePanelOpen));
}

function clearAutoplayItems() {
  const indices = queue.getItems()
    .map((item, index) => (isAutoplayItem(item) ? index : -1))
    .filter(index => index >= 0);
  indices.sort((a, b) => b - a);
  if (indices.length) queue.removeMany(indices);
  autoplayIds.clear();
}

/* =========================================================================
   9. ACCIONES DE BIBLIOTECA
   ========================================================================= */

function saveTrack(track) {
  if (!track?.videoId) return;
  const saved = library.save(track);
  haptic(8);
  ui.toastMessage(saved ? "Agregada a tu biblioteca." : "Ya está en tu biblioteca.");
  refreshCollections();
}

function toggleFavorite(track) {
  if (!track?.videoId) return;
  const added = library.toggleFavorite(track);
  brain.recordLike(track, added);
  haptic(10);
  ui.toastMessage(added ? "Agregada a favoritos." : "Eliminada de favoritos.");
  refreshCollections();
  if (currentTrack?.videoId === track.videoId) {
    ui.setCurrentTrack(currentTrack, library.isFavorite(track.videoId));
    void loadArtwork(currentTrack).catch(() => {});
  }
}

function addToQueue(track) {
  if (!track?.videoId) return;
  const clean = { ...normalizeTrack(track), source: "user" };
  const items = queue.getItems();
  const userItems = items.filter(item => !isAutoplayItem(item));
  if (userItems.length && userItems[userItems.length - 1]?.videoId === clean.videoId) {
    ui.toastMessage("Ya está al final de tu cola.");
    return;
  }
  autoplayIds.delete(clean.videoId);
  lastQueueSnapshot = null;
  const added = queue.add(clean);
  if (added === false) {
    ui.toastMessage("La cola está llena.");
    return;
  }
  const updated = queue.getItems();
  const autoIndex = updated.findIndex(isAutoplayItem);
  const lastIndex = updated.length - 1;
  if (autoIndex >= 0 && autoIndex < lastIndex) queue.move(lastIndex, autoIndex);
  haptic(8);
  ui.toastMessage("Agregada a la cola.");
}

/* =========================================================================
   10. REPRODUCCIÓN
   ========================================================================= */

function finishCurrent(reason) {
  if (!currentTrack || playback.pendingResume || playback.finished) return;
  playback.finished = true;
  tickListened();
  brain.recordListen(currentTrack, {
    listened: playback.listened,
    duration: playback.lastDuration || getDuration(),
    reason
  });
  playback.listened = 0;
}

const isMobileDevice = isIOSDevice || /Android/i.test(navigator.userAgent || "");

function fadeInVolume() {
  if (sleep.fading) return;
  if (isMobileDevice || playback.muted || !player?.setVolume) return;
  clearInterval(playback.fadeTimer);
  const target = getBarVolume(75);
  if (target <= 5) return;
  let step = 0;
  const totalSteps = 6;
  try { player.setVolume(Math.round(target * 0.25)); } catch {}
  playback.fadeTimer = setInterval(() => {
    step += 1;
    const ratio = 0.25 + 0.75 * (step / totalSteps);
    try { player.setVolume(Math.round(target * Math.min(1, ratio))); } catch {}
    if (step >= totalSteps) {
      clearInterval(playback.fadeTimer);
      playback.fadeTimer = null;
    }
  }, 30);
}

async function playUnresolved(track, options) {
  const token = ++unresolvedToken;
  playback.phase = "loading";
  ui.setPlaybackLoading(true);
  ui.toastMessage(`Buscando "${track.title}"...`);
  try {
    const resolved = await resolveRecommendation(track);
    if (token !== unresolvedToken) return;
    if (!resolved?.videoId) {
      ui.setPlaybackLoading(false);
      if (playback.phase === "loading") playback.phase = isPlaying ? "playing" : "paused";
      ui.toastMessage("No encontramos esta canción en YouTube ahora mismo.");
      return;
    }
    selectAndPlayTrack({ ...track, ...resolved, needsResolve: false }, options);
  } catch (error) {
    if (token === unresolvedToken) {
      ui.setPlaybackLoading(false);
      if (playback.phase === "loading") playback.phase = "error";
      ui.toastMessage(error?.message || "No se pudo buscar la canción.");
    }
  }
}

function selectAndPlayTrack(inputTrack, options = {}) {
  if (!inputTrack?.videoId && !inputTrack?.id) {
    if (inputTrack?.needsResolve && inputTrack.title) void playUnresolved(inputTrack, options);
    return;
  }
  unresolvedToken += 1;
  const { context = "user", reason = "switch", resumeAt = 0 } = options || {};
  const original = normalizeTrack(inputTrack);
  const track = normalizeTrack(applyModToTrack(original));
  if (!track?.videoId) return;

  const sameTrack = currentTrack?.videoId === track.videoId;
  if (currentTrack && !sameTrack) finishCurrent(reason);
  if (context === "user") clearAutoplayItems();

  playback.token += 1;
  playback.finished = false;
  playback.phase = "loading";
  playback.listened = 0;
  playback.lastTick = 0;
  playback.lastPosition = 0;
  playback.lastDuration = 0;
  playback.retryCount = 0;
  playback.watchdogRetried = false;
  playback.resumeAt = resumeAt > 5 ? resumeAt : 0;
  playback.pendingResume = playback.resumeAt > 5;
  autoplayIds.delete(track.videoId);

  currentTrack = track;
  queue.setCurrent(track);
  library.addHistory(track);
  ui.setCurrentTrack(track, library.isFavorite(track.videoId));
  polishFullPlayerMetadata(track);
  setFullPlayerBackground(track);

  if (lastLoadedArtworkId !== track.videoId) {
    lastLoadedArtworkId = track.videoId;
    void loadArtwork(track).catch(error => console.warn("[Shunel] Artwork:", error));
  }

  document.dispatchEvent(new CustomEvent("shunel:track-change", { detail: { track, originalTrack: original } }));

  triggerIOSAudioContext();
  if (lastLoadedLyricsId !== track.videoId) {
    lastLoadedLyricsId = track.videoId;
    loadLyricsForTrack(track);
  }

  isPlaying = false;
  ui.setPlaying(false);
  ui.setProgress(playback.resumeAt, 0);
  updateMediaMetadata(track);
  updateMediaPlaybackState(true);
  refreshCollections();
  refreshQueue();
  if (!playback.pendingResume) {
    saveResumeState(true);
  }

  if (!player) {
    ui.toastMessage("El reproductor todavía se está cargando.");
    return;
  }
  try {
    ui.setPlaybackLoading(true);
    player.play(track.videoId);
    armWatchdog(playback.token);
  } catch (error) {
    console.error("[Shunel] Error al reproducir:", error);
    ui.setPlaybackError("No se pudo iniciar la canción.");
  }
}

function armWatchdog(token) {
  clearTimeout(playback.watchdog);
  playback.watchdog = setTimeout(() => {
    if (token !== playback.token || playback.phase !== "loading") return;
    if (safeNumber(() => player?.getPlayerState?.(), -1) === YT_STATE.BUFFERING && !playback.watchdogRetried) {
      playback.watchdogRetried = true;
      armWatchdog(token);
      return;
    }
    playback.watchdogRetried = false;
    playback.phase = "paused";
    ui.setPlaybackLoading(false);
    ui.toastMessage(
      navigator.onLine === false
        ? "Sin conexión. Revisa tu internet para reproducir."
        : "La canción tardó demasiado en responder. Toca reproducir para reintentar."
    );
  }, 8000);
}

/* =========================================================================
   11. PUENTE DE EVENTOS
   ========================================================================= */

document.addEventListener("shunel:play-request", event => {
  const requested = event.detail?.track || event.detail;
  if (requested?.videoId || requested?.id || (requested?.needsResolve && requested?.title)) {
    event.preventDefault();
    selectAndPlayTrack(requested, { context: event.detail?.context || "user" });
  } else if (requested?.title && requested?.artist) {
    event.preventDefault();
    void playChartTrack(requested);
  }
});

/* =========================================================================
   12. AUTOPLAY INFINITO
   ========================================================================= */

function localCandidates() {
  const make = (tracks, source) => tracks.map((track, rank, list) => ({
    track: normalizeTrack(track),
    source,
    rank,
    total: list.length
  }));
  return [
    ...make(library.getFavorites(), "favorites"),
    ...make(library.getLibrary(), "library"),
    ...make(library.getHistory().slice(10), "history")
  ];
}

function diversifyArtistOrder(tracks, seed) {
  if (!Array.isArray(tracks) || tracks.length <= 1) return tracks || [];
  const recentArtists = new Set(
    [seed, ...library.getHistory().slice(0, 2)]
      .filter(Boolean)
      .map(item => artistKey(getArtist(item)))
  );
  const primary = [];
  const secondary = [];
  for (const track of tracks) {
    const key = artistKey(getArtist(track));
    if (recentArtists.has(key)) secondary.push(track);
    else {
      primary.push(track);
      recentArtists.add(key);
    }
  }
  return [...primary, ...secondary];
}

async function fetchAutoplayTracks(seed, limit = 5) {
  if (navigator.onLine === false) {
    return diversifyArtistOrder(
      brain.rankCandidates(localCandidates(), seed, {
        limit,
        exclude: [currentTrack, ...queue.getItems()].filter(Boolean),
        explore: 0.25
      }),
      seed
    );
  }

  autoplayController?.abort();
  const controller = new AbortController();
  autoplayController = controller;
  let candidates = [];
  const exclude = [...queue.getItems(), ...queue.getHistory().slice(-25)];
  try {
    const recommended = await getRecommendations(normalizeTrack(seed), {
      signal: controller.signal,
      limit: 20,
      exclude: exclude.map(item => item?.videoId).filter(Boolean)
    });
    if (controller.signal.aborted) return [];
    candidates = (Array.isArray(recommended) ? recommended : [])
      .map((track, rank, list) => ({ track: normalizeTrack(track), source: "recs", rank, total: list.length }));
  } catch (error) {
    if (error?.name === "AbortError") return [];
    console.info("[Shunel] Recomendaciones no disponibles; usando biblioteca.", error?.message || error);
  }
  let ranked = brain.rankCandidates([...candidates, ...localCandidates()], seed, { limit: limit * 2, exclude });
  if (!ranked.length) {
    ranked = brain.rankCandidates(localCandidates(), seed, {
      limit: limit * 2,
      exclude: [currentTrack].filter(Boolean),
      explore: 0.3
    });
  }
  return diversifyArtistOrder(ranked, seed).slice(0, limit);
}

async function ensureAutoplayBuffer(token = playback.token) {
  if (!brain.settings.autoplay || !currentTrack || sleep.mode === "track") return;
  if (getRepeatMode() !== "off") return;
  if (playback.prefetchToken === token) return;
  if (queue.getItems().length >= 2) return;
  playback.prefetchToken = token;
  const seed = currentTrack;
  const tracks = await fetchAutoplayTracks(seed, 5);
  if (token !== playback.token || !tracks.length) return;
  tracks.forEach(track => {
    if (queue.contains?.(track.videoId)) return;
    if (queue.add({ ...track, source: "autoplay" }) !== false) autoplayIds.add(track.videoId);
  });
}

async function triggerSmartAutoplay(reason = "ended") {
  if (brain.settings.autoplay && currentTrack) {
    const token = playback.token;
    const tracks = await fetchAutoplayTracks(currentTrack, 5);
    if (token !== playback.token) return;
    if (tracks.length) {
      const [first, ...rest] = tracks;
      rest.forEach(track => {
        if (queue.add({ ...track, source: "autoplay" }) !== false) autoplayIds.add(track.videoId);
      });
      ui.toastMessage("Autoplay: música parecida a lo que escuchas.");
      finishCurrent(reason);
      selectAndPlayTrack(first, { context: "autoplay", reason: "ended" });
      return;
    }
  }
  if (reason === "skip" || reason === "switch") return;
  finishCurrent(reason);
  stopAtQueueEnd();
}

function stopAtQueueEnd() {
  isPlaying = false;
  playback.phase = "ended";
  pauseIOSAudioContext();
  player?.pause?.();
  ui.setPlaying(false);
  ui.setPlaybackLoading(false);
  updateMediaPlaybackState(false);
  ui.toastMessage(
    brain.settings.autoplay
      ? "La cola terminó."
      : "La cola terminó. Activa Autoplay para seguir escuchando."
  );
}

/* =========================================================================
   13. SIGUIENTE / ANTERIOR / PLAY-PAUSA
   ========================================================================= */

function playNext(options = {}) {
  const reason = options?.reason || "skip";
  if (reason !== "error") playback.errorStreak = 0;
  playback.resolvePrefetchId = "";
  const repeatOne = getRepeatMode() === "one";

  if (repeatOne && reason === "ended" && currentTrack) {
    if (sleep.mode === "track") {
      finishCurrent("ended");
      sleep.mode = "off";
      syncControlChips();
      pauseIOSAudioContext(true);
      updateMediaPlaybackState(false);
      ui.toastMessage("Temporizador: fin de la canción.");
      return;
    }
    finishCurrent("ended");
    playback.finished = false;
    playback.listened = 0;
    seekTo(0);
    playback.lastTick = performance.now();
    player?.resume?.();
    return;
  }

  let next;
  if (repeatOne) {
    queue.repeat = "off";
    next = queue.takeNext();
    queue.repeat = "one";
  } else {
    next = queue.takeNext();
  }

  if (next) {
    finishCurrent(reason);
    haptic(8);
    selectAndPlayTrack(next, { context: isAutoplayItem(next) ? "autoplay" : "queue", reason });
    return;
  }

  if (brain.settings.autoplay && currentTrack) {
    void triggerSmartAutoplay(reason);
    return;
  }

  if (reason === "ended" || reason === "error") {
    finishCurrent(reason);
    stopAtQueueEnd();
  }
}

function playPrevious() {
  if (!player || !currentTrack) return;
  if (getPosition() > 3) {
    seekTo(0);
    return;
  }
  const previous = queue.playPrevious();
  if (previous?.videoId && previous.videoId !== currentTrack.videoId) {
    finishCurrent("switch");
    haptic(8);
    selectAndPlayTrack(previous, { context: "previous", reason: "switch" });
    return;
  }
  const history = library.getHistory();
  const fallback = history.find(track => track.videoId !== currentTrack.videoId);
  if (fallback) {
    finishCurrent("switch");
    haptic(8);
    selectAndPlayTrack(fallback, { context: "previous", reason: "switch" });
  } else {
    seekTo(0);
  }
}

function resumeOrStart() {
  if (playback.pendingResume && currentTrack) {
    selectAndPlayTrack(currentTrack, { context: "restore", resumeAt: playback.resumeAt });
    return;
  }
  player?.resume?.();
}

function togglePlayback() {
  if (!currentTrack) {
    ui.toastMessage("Primero elige una canción.");
    return;
  }
  if (playback.pendingResume) {
    triggerIOSAudioContext();
    resumeOrStart();
    return;
  }
  if (isPlaying) pauseIOSAudioContext();
  else triggerIOSAudioContext();
  player?.toggle();
}

/* =========================================================================
   14. SHUFFLE INTELIGENTE + REPETIR
   ========================================================================= */

function isShuffleOn() { return Boolean(brain.settings.shuffle); }

function toggleShuffle() {
  const items = queue.getItems();
  const userItems = items.filter(item => !isAutoplayItem(item));
  const autoItems = items.filter(isAutoplayItem);
  if (!isShuffleOn()) {
    Storage.saveShuffleState(true, userItems);
    safeStorageSet(localStorage, SHUFFLE_KEY, JSON.stringify(userItems.map(item => item.videoId)));
    if (userItems.length > 1) queue.replaceQueue([...brain.smartShuffle(userItems), ...autoItems]);
    brain.setSetting("shuffle", true);
    haptic(8);
    ui.toastMessage(
      userItems.length > 1
        ? `Aleatorio activado (${userItems.length} canciones en cola).`
        : "Aleatorio activado."
    );
  } else {
    const savedIds = readOriginalOrder();
    const byId = new Map(userItems.map(item => [item.videoId, item]));
    const restored = savedIds.map(id => byId.get(id)).filter(Boolean);
    const restoredIds = new Set(restored.map(item => item.videoId));
    const extra = userItems.filter(item => !restoredIds.has(item.videoId));
    if (restored.length) queue.replaceQueue([...restored, ...extra, ...autoItems]);
    Storage.saveShuffleState(false, null);
    try { localStorage.removeItem(SHUFFLE_KEY); } catch {}
    brain.setSetting("shuffle", false);
    haptic(8);
    ui.toastMessage("Aleatorio desactivado.");
  }
  autoItems.forEach(item => autoplayIds.add(item.videoId));
  syncControlChips();
}

function readOriginalOrder() {
  try {
    const ids = JSON.parse(localStorage.getItem(SHUFFLE_KEY) || "[]");
    return Array.isArray(ids) ? ids : [];
  } catch {
    try { localStorage.removeItem(SHUFFLE_KEY); } catch {}
    return [];
  }
}

const REPEAT_LABEL = { off: "Repetir: no", all: "Repetir: todo", one: "Repetir: una" };

function cycleRepeat() {
  const order = ["off", "all", "one"];
  const next = order[(order.indexOf(getRepeatMode()) + 1) % order.length];
  setRepeatMode(next);
  Storage.saveRepeatMode(next);
  ui.toastMessage(REPEAT_LABEL[next]);
  syncControlChips();
}

function toggleAutoplay() {
  brain.setSetting("autoplay", !brain.settings.autoplay);
  if (!brain.settings.autoplay) clearAutoplayItems();
  ui.toastMessage(brain.settings.autoplay ? "Autoplay activado." : "Autoplay desactivado.");
  syncControlChips();
}

/* =========================================================================
   15. TEMPORIZADOR DE APAGADO
   ========================================================================= */

function sleepLabel() {
  if (sleep.mode === "off") return "Temporizador: no";
  if (sleep.mode === "track") return "Temporizador: fin de canción";
  const minutes = Math.max(1, Math.ceil((sleep.endsAt - Date.now()) / 60000));
  return `Temporizador: ${minutes} min`;
}

function setSleepTimer(mode) {
  clearTimeout(sleep.timer);
  sleep.mode = mode;
  sleep.endsAt = 0;
  if (typeof mode === "number") {
    sleep.endsAt = Date.now() + mode * 60000;
    const check = () => {
      if (sleep.mode !== mode) return;
      if (Date.now() >= sleep.endsAt) {
        void fadeOutAndPause();
        return;
      }
      syncControlChips();
      sleep.timer = setTimeout(check, Math.min(30000, sleep.endsAt - Date.now()));
    };
    sleep.timer = setTimeout(check, Math.min(30000, mode * 60000));
  }
  ui.toastMessage(sleepLabel());
  syncControlChips();
}

function cycleSleepTimer() {
  const index = SLEEP_STEPS.indexOf(sleep.mode);
  setSleepTimer(SLEEP_STEPS[(index + 1) % SLEEP_STEPS.length]);
}

async function fadeOutAndPause() {
  if (sleep.fading) return;
  sleep.fading = true;
  const original = getBarVolume(75);
  const steps = 30;
  for (let i = 1; i <= steps && isPlaying; i++) {
    player?.setVolume?.(original * (1 - i / steps));
    await new Promise(resolve => setTimeout(resolve, 200));
  }
  pauseIOSAudioContext(true);
  player?.pause?.();
  player?.setVolume?.(original);
  sleep.fading = false;
  sleep.mode = "off";
  clearTimeout(sleep.timer);
  syncControlChips();
  ui.toastMessage("Temporizador: música pausada. Buenas noches.");
}

/* =========================================================================
   16. REANUDAR SESIÓN
   ========================================================================= */

let lastResumeSave = 0;

function saveResumeState(force = false) {
  if (!currentTrack?.videoId) return;
  const t = Date.now();
  if (!force && t - lastResumeSave < 5000) return;
  lastResumeSave = t;
  const position = playback.pendingResume ? playback.resumeAt : getPosition();
  safeStorageSet(
    localStorage,
    RESUME_KEY,
    JSON.stringify({
      track: {
        videoId: currentTrack.videoId,
        title: currentTrack.title,
        artist: getArtist(currentTrack),
        channel: currentTrack.channel,
        album: currentTrack.album || "",
        duration: playback.lastDuration || getDuration() || 0,
        thumbnail: getTrackArtwork(currentTrack)
      },
      position: Math.max(0, Math.floor(position)),
      at: t
    })
  );
  try { Storage.saveCurrentTrack(currentTrack); } catch {}
}

function restoreSession() {
  try {
    const data = JSON.parse(localStorage.getItem(RESUME_KEY) || "null");
    if (!data?.track?.videoId || !YT_ID_RE.test(data.track.videoId)) return;
    if (Date.now() - (data.at || 0) > 7 * 24 * 60 * 60 * 1000) return;
    const track = normalizeTrack(data.track);
    currentTrack = track;
    queue.setCurrent(track, { saveHistory: false });
    playback.pendingResume = true;
    playback.resumeAt = Math.max(0, Number(data.position) || 0);
    ui.setCurrentTrack(track, library.isFavorite(track.videoId));
    polishFullPlayerMetadata(track);
    ui.setProgress(playback.resumeAt, 0);
    setFullPlayerBackground(track);
    updateMediaMetadata(track);
    lastLoadedLyricsId = track.videoId;
    lastLoadedArtworkId = track.videoId;
    void loadArtwork(track).catch(error => console.warn("[Shunel] Artwork:", error));
    loadLyricsForTrack(track);
    if (playback.resumeAt > 10) {
      ui.toastMessage(`Listo para continuar "${cleanTitle(track.title)}" desde ${formatTime(playback.resumeAt)}.`);
    }
  } catch {
    try { localStorage.removeItem(RESUME_KEY); } catch {}
  }
  const repeat = Storage.getRepeatMode?.();
  if (repeat) setRepeatMode(repeat);
}

/* =========================================================================
   17. BÚSQUEDA (historial reciente, limpiar, acciones en lote)
   ========================================================================= */

function getSearchHistory() {
  try {
    const list = JSON.parse(localStorage.getItem(SEARCH_HISTORY_KEY) || "[]");
    return Array.isArray(list) ? list.filter(item => typeof item === "string") : [];
  } catch {
    return [];
  }
}

function saveSearchHistory(query) {
  const clean = String(query || "").trim();
  if (clean.length < 2) return;
  const next = [clean, ...getSearchHistory().filter(q => q.toLowerCase() !== clean.toLowerCase())].slice(0, 6);
  safeStorageSet(localStorage, SEARCH_HISTORY_KEY, JSON.stringify(next));
  renderSearchHistoryChips();
}

function renderSearchHistoryChips() {
  const form = ui.elements.form;
  if (!form) return;
  let bar = document.getElementById("shunelSearchHistory");
  const history = getSearchHistory();
  if (!history.length) {
    bar?.remove();
    return;
  }
  if (!bar) {
    bar = makeElement("div", "shunel-feature-actions");
    bar.id = "shunelSearchHistory";
    bar.style.marginTop = "10px";
    form.insertAdjacentElement("afterend", bar);
  }
  bar.replaceChildren();
  history.forEach(item => {
    const chip = makeElement("button", "filter-chip", item);
    chip.type = "button";
    chip.addEventListener("click", () => {
      if (ui.elements.input) ui.elements.input.value = item;
      void executeSearch(item, searchTracks);
    });
    bar.append(chip);
  });
  const clearHist = makeElement("button", "text-button", "Borrar historial");
  clearHist.type = "button";
  clearHist.addEventListener("click", () => {
    try { localStorage.removeItem(SEARCH_HISTORY_KEY); } catch {}
    bar.remove();
  });
  bar.append(clearHist);
}

function ensureSearchEnhancements() {
  const form = ui.elements.form;
  const input = ui.elements.input;
  if (!form || !input) return;

  if (!document.getElementById("searchClear") && !document.getElementById("shunelSearchClear")) {
    const clearBtn = makeElement("button", "text-button", "Limpiar");
    clearBtn.type = "button";
    clearBtn.id = "shunelSearchClear";
    clearBtn.hidden = !input.value;
    clearBtn.setAttribute("aria-label", "Limpiar búsqueda");
    clearBtn.addEventListener("click", () => {
      input.value = "";
      clearBtn.hidden = true;
      input.focus();
    });
    input.addEventListener("input", () => {
      clearBtn.hidden = !input.value;
    });
    const submitBtn = document.getElementById("searchButton");
    if (submitBtn) form.insertBefore(clearBtn, submitBtn);
    else form.append(clearBtn);
  }

  renderSearchHistoryChips();
}

function renderBatchSearchActions(tracks) {
  const results = document.getElementById("results");
  if (!results) return;
  let bar = document.getElementById("shunelSearchBatch");
  if (!tracks || tracks.length < 2) {
    bar?.remove();
    return;
  }
  if (!bar) {
    bar = makeElement("div", "shunel-feature-actions");
    bar.id = "shunelSearchBatch";
    bar.style.marginBottom = "12px";
    results.insertAdjacentElement("beforebegin", bar);
  }
  bar.replaceChildren();
  const playAll = makeElement("button", "text-button", "Reproducir todo");
  playAll.type = "button";
  playAll.addEventListener("click", () => playTrackList(tracks));
  const queueAll = makeElement("button", "text-button", "Agregar todo a la cola");
  queueAll.type = "button";
  queueAll.addEventListener("click", () => {
    let addedCount = 0;
    tracks.forEach(t => {
      if (t?.videoId && queue.add({ ...normalizeTrack(t), source: "user" }) !== false) addedCount++;
    });
    ui.toastMessage(addedCount ? `Se agregaron ${addedCount} canciones a la cola.` : "La cola está llena.");
  });
  bar.append(playAll, queueAll);
}

function trackActions(track) {
  return {
    play: item => selectAndPlayTrack(item, { context: "user" }),
    favorite: toggleFavorite,
    isFavorite: library.isFavorite(track.videoId),
    save: saveTrack,
    add: addToQueue
  };
}

async function executeSearch(query, searchFunction = searchTracks) {
  const cleanQuery = String(query || "").trim();
  if (!cleanQuery) {
    ui.setStatus("Escribe el nombre de una canción.");
    return [];
  }
  lastSearchQuery = cleanQuery;
  const clearBtn = document.getElementById("shunelSearchClear");
  if (clearBtn) clearBtn.hidden = false;

  searchController?.abort();
  const controller = new AbortController();
  searchController = controller;
  ui.setSearching(true);
  ui.setStatus("Buscando música en YouTube...");
  renderBatchSearchActions([]);
  ui.renderSearchResults([], () => ({}));

  try {
    const response = await searchFunction(cleanQuery, controller.signal, { maxResults: 20 });
    if (controller.signal.aborted) return [];
    const tracks = Array.isArray(response)
      ? response.map(normalizeTrack).filter(track => track?.videoId)
      : [];
    tracks.sort((a, b) => Number(brain.isBlocked(a.videoId)) - Number(brain.isBlocked(b.videoId)));
    if (tracks.length > 0) saveSearchHistory(cleanQuery);
    ui.renderSearchResults(tracks, trackActions);
    renderBatchSearchActions(tracks);
    ui.setStatus(
      tracks.length
        ? `Encontramos ${tracks.length} resultados para "${cleanQuery}".`
        : "No encontramos resultados. Prueba con otra búsqueda."
    );
    const count = document.getElementById("resultCount");
    if (count) count.textContent = tracks.length ? `${tracks.length} resultados` : "";
    return tracks;
  } catch (error) {
    if (error?.name === "AbortError" || controller.signal.aborted) return [];
    console.error("[Shunel] Search error:", error);
    ui.setStatus(
      navigator.onLine === false
        ? "Sin conexión. Revisa tu internet."
        : error?.message || "No se pudo completar la búsqueda."
    );
    return [];
  } finally {
    if (searchController === controller) {
      ui.setSearching(false);
      searchController = null;
    }
  }
}

async function handleSearch(event) {
  event.preventDefault();
  ui.elements.input?.blur();
  await executeSearch(ui.elements.input?.value.trim(), searchTracks);
}

function normalizeDiscoverQuery(value) {
  return String(value || "")
    .trim()
    .toLocaleLowerCase("es")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "");
}

function bindDiscoverSearches() {
  document.addEventListener("click", event => {
    const target = event.target;
    if (!(target instanceof Element)) return;
    const button = target.closest("[data-search]");
    if (!button) return;
    event.preventDefault();
    const query = button.dataset.search?.trim();
    if (!query) return;
    const normalized = normalizeDiscoverQuery(query);

    if (normalized.includes("popular") || normalized.includes("mas escuchado") || normalized.includes("mas escuchados")) {
      navigateToView("home");
      setActiveHomeTab("top50", { scrollIntoView: true });
      return;
    }
    navigateToView("search");
    if (normalized.includes("nueva") || normalized.includes("nuevo") || normalized.includes("reciente")) {
      ui.toastMessage("Buscando los lanzamientos más recientes...");
      void executeSearch(query, searchNewTracks);
    } else if (normalized.includes("tendencia") || normalized.includes("top")) {
      void executeSearch(query, searchPopularTracks);
    } else {
      void executeSearch(query, searchTracks);
    }
  });
}

/* =========================================================================
   18. DESCUBRIMIENTO
   ========================================================================= */

function renderDiscoveryTracks(tracks, label = "Descubrimiento") {
  const list = document.getElementById("results");
  if (!list) return;
  const normalized = (Array.isArray(tracks) ? tracks : [])
    .map(normalizeTrack)
    .filter(track => track?.videoId && !brain.isBlocked(track.videoId));
  ui.renderSearchResults(normalized, trackActions);
  renderBatchSearchActions(normalized);
  ui.setStatus(
    normalized.length
      ? `${label}: ${normalized.length} canciones.`
      : "No encontramos canciones para esta selección."
  );
  const count = document.getElementById("resultCount");
  if (count) count.textContent = normalized.length ? `${normalized.length} resultados` : "";
}

async function runDiscovery(query, mood = null) {
  discoveryController?.abort();
  const controller = new AbortController();
  discoveryController = controller;
  document.querySelectorAll("[data-mood]").forEach(btn => {
    const active = mood && btn.dataset.mood === mood;
    btn.classList.toggle("active", Boolean(active));
    btn.setAttribute("aria-pressed", String(Boolean(active)));
  });
  navigateToView("search");
  ui.setSearching(true);
  ui.setStatus("Preparando una selección de música...");
  try {
    const tracks = mood
      ? await discoverByMood(mood, { signal: controller.signal })
      : await discoverTracks(query, { signal: controller.signal });
    if (controller.signal.aborted) return;
    renderDiscoveryTracks(tracks, mood ? `Ánimo: ${mood}` : "Selección para descubrir");
  } catch (error) {
    if (error?.name !== "AbortError") {
      console.error("[Shunel] Discovery:", error);
      ui.setStatus(error.message || "No se pudo cargar el descubrimiento.");
    }
  } finally {
    if (discoveryController === controller) ui.setSearching(false);
  }
}

/* =========================================================================
   19. TOP 50 COSTA RICA (con caché de sesión)
   ========================================================================= */

function getChartCache() {
  try {
    return JSON.parse(sessionStorage.getItem(CHART_CACHE_KEY) || "{}") || {};
  } catch {
    return {};
  }
}

function setChartCache(key, track) {
  if (!track?.videoId) return;
  const cache = getChartCache();
  cache[key] = {
    videoId: track.videoId,
    title: track.title,
    artist: getArtist(track),
    thumbnail: getTrackArtwork(track)
  };
  safeStorageSet(sessionStorage, CHART_CACHE_KEY, JSON.stringify(cache));
}

function ensureTop50Container() {
  let container = document.getElementById("spotifyCostaRicaTop50");
  if (container) return container;
  const home = document.getElementById("view-home");
  if (!home) return null;
  container = document.createElement("section");
  container.id = "spotifyCostaRicaTop50";
  container.className = "spotify-costa-rica-top50";
  const discover = home.querySelector(".home-discover");
  if (discover?.parentNode) discover.insertAdjacentElement("afterend", container);
  else home.append(container);
  return container;
}

function getChartTrackMatch(results, chartTrack) {
  if (!Array.isArray(results) || !results.length) return null;
  let best = null, bestScore = -Infinity;
  for (const result of results) {
    if (!result?.videoId || brain.isBlocked(result.videoId)) continue;
    const score = scoreSearchMatch(result, chartTrack);
    if (score > bestScore) {
      bestScore = score;
      best = result;
    }
  }
  return bestScore > 0 ? best : null;
}

async function playChartTrack(chartTrack) {
  if (!chartTrack?.artist || !chartTrack?.title) {
    ui.toastMessage("No se pudo identificar esta canción del ranking.");
    return;
  }
  const cacheKey = `${chartTrack.artist.toLowerCase()}::${chartTrack.title.toLowerCase()}`;
  const rankPrefix = chartTrack.rank ? `#${chartTrack.rank} en Costa Rica · ` : "";
  const cached = getChartCache()[cacheKey];
  if (cached?.videoId && !brain.isBlocked(cached.videoId)) {
    ui.toastMessage(`${rankPrefix}${chartTrack.title}`);
    selectAndPlayTrack(cached, { context: "user" });
    return;
  }

  chartSearchController?.abort();
  const controller = new AbortController();
  chartSearchController = controller;
  const token = ++unresolvedToken;
  const query = `${chartTrack.artist} ${chartTrack.title}`.trim();
  ui.toastMessage(`${rankPrefix}Buscando "${chartTrack.title}"...`);
  try {
    let results = await searchTracks(query, controller.signal, { maxResults: 10 });
    if (token !== unresolvedToken || controller.signal.aborted) return;
    if (!results?.length) {
      results = await searchPopularTracks(query, controller.signal, { maxResults: 10 });
      if (token !== unresolvedToken || controller.signal.aborted) return;
    }
    const normalized = Array.isArray(results) ? results.map(normalizeTrack).filter(t => t?.videoId) : [];
    const selected = getChartTrackMatch(normalized, chartTrack);
    if (!selected?.videoId) {
      ui.toastMessage("No encontramos una versión reproducible en YouTube.");
      return;
    }
    setChartCache(cacheKey, selected);
    selectAndPlayTrack(selected, { context: "user" });
  } catch (error) {
    if (error?.name === "AbortError" || controller.signal.aborted) return;
    if (token === unresolvedToken) {
      ui.toastMessage(error?.message || "No se pudo reproducir esta canción del ranking.");
    }
  } finally {
    if (chartSearchController === controller) chartSearchController = null;
  }
}

function initializeCostaRicaTop50() {
  if (top50Initialized) return costaRicaTop50;
  const container = ensureTop50Container();
  if (!container) return null;
  if (container.querySelector(".shunel-chart__heading")) {
    top50Initialized = true;
    return window.shunelTop50 || null;
  }
  top50Initialized = true;
  try {
    const result = initCostaRicaTop50({
      searchTracks,
      onPlay: playChartTrack,
      container: "#spotifyCostaRicaTop50"
    });
    costaRicaTop50 = result || null;
    if (result?.then) {
      result.then(instance => {
        costaRicaTop50 = instance || null;
        window.shunelTop50 = costaRicaTop50;
      }).catch(error => {
        top50Initialized = false;
        console.error("[Shunel] Error al inicializar Top 50:", error);
      });
    }
    window.shunelTop50 = costaRicaTop50;
    return costaRicaTop50;
  } catch (error) {
    top50Initialized = false;
    console.error("[Shunel] No se pudo inicializar Top 50:", error);
    ui.toastMessage("No se pudo iniciar el Top 50 de Costa Rica.");
    return null;
  }
}

/* =========================================================================
   20. PANEL DE FUNCIONES
   ========================================================================= */

function makeChip(id, label) {
  const button = makeElement("button", "filter-chip", label);
  button.type = "button";
  button.id = id;
  return button;
}

function ensureFeaturePanel() {
  const home = document.getElementById("view-home");
  if (!home) return null;
  let panel = document.getElementById("shunelFeatures");
  if (panel) return panel;
  panel = makeElement("section", "shunel-features");
  panel.id = "shunelFeatures";
  panel.setAttribute("aria-label", "Funciones musicales de Shunel");

  const heading = makeElement("div", "section-heading");
  const headingText = makeElement("div");
  headingText.append(
    makeElement("p", "eyebrow", "TU EXPERIENCIA"),
    makeElement("h2", "", "Más música para ti")
  );
  heading.append(headingText);
  panel.append(heading);

  const controls = makeElement("div", "shunel-feature-block");
  controls.append(makeElement("h3", "", "Reproducción inteligente"));
  const controlActions = makeElement("div", "shunel-feature-actions");
  const sleepExtendBtn = makeElement("button", "text-button", "+10 min");
  sleepExtendBtn.type = "button";
  sleepExtendBtn.id = "shunelSleepExtend";
  sleepExtendBtn.hidden = true;
  sleepExtendBtn.addEventListener("click", () => {
    if (typeof sleep.mode !== "number") return;
    const remainingMin = Math.max(1, Math.ceil((sleep.endsAt - Date.now()) / 60000));
    setSleepTimer(remainingMin + 10);
  });
  const appearanceChip = makeElement("button", "text-button", "Apariencia");
  appearanceChip.type = "button";
  appearanceChip.addEventListener("click", () => document.getElementById("appearanceButton")?.click());

  controlActions.append(
    makeChip("shunelAutoplayToggle", "Autoplay"),
    makeChip("shunelShuffleToggle", "Aleatorio"),
    makeChip("shunelRepeatToggle", REPEAT_LABEL.off),
    makeChip("shunelSleepToggle", "Temporizador: no"),
    sleepExtendBtn,
    appearanceChip
  );
  controls.append(controlActions);

  const discovery = makeElement("div", "shunel-feature-block");
  discovery.append(makeElement("h3", "", "Descubre por estado de ánimo"));
  const moods = makeElement("div", "shunel-feature-actions");
  [
    ["energia", "Energía"],
    ["tranquilo", "Tranquilo"],
    ["fiesta", "Fiesta"],
    ["romantico", "Romántico"],
    ["enfoque", "Concentración"]
  ].forEach(([mood, label]) => {
    const button = makeElement("button", "filter-chip", label);
    button.type = "button";
    button.dataset.mood = mood;
    moods.append(button);
  });
  discovery.append(moods);

  const radio = makeElement("div", "shunel-feature-block");
  radio.append(makeElement("h3", "", "Radio y recomendaciones"));
  const radioActions = makeElement("div", "shunel-feature-actions");
  const radioButton = makeElement("button", "text-button", "Iniciar radio del artista actual");
  radioButton.type = "button";
  radioButton.id = "shunelStartRadio";
  const recommendationsButton = makeElement("button", "text-button", "Recomendar canciones similares");
  recommendationsButton.type = "button";
  recommendationsButton.id = "shunelGetRecommendations";
  const stopRadioButton = makeElement("button", "text-button", "Detener radio");
  stopRadioButton.type = "button";
  stopRadioButton.id = "shunelStopRadio";
  stopRadioButton.disabled = true;
  radioActions.append(radioButton, recommendationsButton, stopRadioButton);
  radio.append(radioActions);
  const radioResults = makeElement("div", "shunel-radio-section");
  radioResults.id = "shunelRadioResults";
  radio.append(radioResults);

  panel.append(controls, discovery, radio);
  const chart = document.getElementById("spotifyCostaRicaTop50");
  if (chart?.parentNode) chart.insertAdjacentElement("beforebegin", panel);
  else home.append(panel);
  return panel;
}

function syncControlChips() {
  const set = (id, active, label) => {
    const button = document.getElementById(id);
    if (!button) return;
    button.classList.toggle("active", Boolean(active));
    button.setAttribute("aria-pressed", String(Boolean(active)));
    if (label) button.textContent = label;
  };
  set("shunelAutoplayToggle", brain.settings.autoplay, brain.settings.autoplay ? "Autoplay: sí" : "Autoplay: no");
  set("shunelShuffleToggle", isShuffleOn(), isShuffleOn() ? "Aleatorio: sí" : "Aleatorio: no");
  set("shunelRepeatToggle", getRepeatMode() !== "off", REPEAT_LABEL[getRepeatMode()] || REPEAT_LABEL.off);
  set("shunelSleepToggle", sleep.mode !== "off", sleepLabel());

  const extendBtn = document.getElementById("shunelSleepExtend");
  if (extendBtn) extendBtn.hidden = typeof sleep.mode !== "number";

  const fullShuffle = document.getElementById("fullShuffleButton");
  if (fullShuffle) {
    const on = isShuffleOn();
    fullShuffle.classList.toggle("active", on);
    fullShuffle.setAttribute("aria-pressed", String(on));
  }
  const fullRepeat = document.getElementById("fullRepeatButton");
  if (fullRepeat) {
    const mode = getRepeatMode();
    const active = mode !== "off";
    fullRepeat.classList.toggle("active", active);
    fullRepeat.dataset.repeatMode = mode;
    fullRepeat.setAttribute("aria-pressed", String(active));
    fullRepeat.setAttribute("aria-label", REPEAT_LABEL[mode] || "Repetir");
  }
}

function renderRadioTracks(tracks, artist = "Radio Shunel") {
  const root = document.getElementById("shunelRadioResults");
  if (!root) return;
  root.replaceChildren();
  radioTracks = Array.isArray(tracks)
    ? tracks
      .map(normalizeTrack)
      .filter(track => (track?.videoId && !brain.isBlocked(track.videoId)) || (!track?.videoId && track?.needsResolve))
    : [];
  const header = makeElement("div", "shunel-feature-actions");
  header.append(
    makeElement(
      "p",
      "muted",
      radioTracks.length ? `${artist} · ${radioTracks.length} canciones` : "No hay canciones para mostrar."
    )
  );
  if (radioTracks.length > 1) {
    const playAll = makeElement("button", "text-button", "Reproducir todo");
    playAll.type = "button";
    playAll.addEventListener("click", () => playTrackList(radioTracks));
    header.append(playAll);
  }
  root.append(header);
  radioTracks.forEach((track, index) => {
    const row = makeElement("div", "shunel-radio-track");
    const image = makeElement("img");
    image.src = getTrackArtwork(track);
    image.alt = "";
    image.loading = "lazy";
    image.decoding = "async";
    image.onerror = () => {
      image.onerror = null;
      image.src = "/assets/placeholder.svg";
    };
    const details = makeElement("div");
    details.append(makeElement("div", "shunel-radio-track-title", track.title || "Sin título"));
    details.append(makeElement("div", "shunel-radio-track-artist", getArtist(track)));
    const play = makeElement("button", "text-button", "Reproducir");
    play.type = "button";
    play.addEventListener("click", () => {
      const state = getRadioState();
      if (state?.tracks?.[index]) playRadioTrack(index);
      else selectAndPlayTrack(track, { context: "user" });
    });
    row.append(image, details, play);
    root.append(row);
  });
}

function playTrackList(tracks) {
  const list = (tracks || []).filter(track => track?.videoId);
  if (!list.length) return;
  const ordered = isShuffleOn() ? brain.smartShuffle(list) : list;
  const [first, ...rest] = ordered;
  selectAndPlayTrack(first, { context: "user" });
  queue.addMany?.(rest.map(track => ({ ...track, source: "user" })));
  ui.toastMessage(`Reproduciendo ${ordered.length} canciones.`);
}

async function startCurrentArtistRadio() {
  if (!currentTrack) {
    ui.toastMessage("Primero reproduce una canción para iniciar su radio.");
    return;
  }
  const artist = cleanArtist(getArtist(currentTrack)) || getArtist(currentTrack);
  const root = document.getElementById("shunelRadioResults");
  if (root) root.textContent = `Cargando radio de ${artist}...`;
  try {
    const tracks = await startRadio(artist, { limit: 15 });
    renderRadioTracks(tracks, `Radio de ${artist}`);
    const stopBtn = document.getElementById("shunelStopRadio");
    if (stopBtn) stopBtn.disabled = !tracks.length;
    if (!tracks.length) ui.toastMessage("No encontramos canciones para esta radio.");
  } catch (error) {
    console.error("[Shunel] Artist radio:", error);
    if (root) root.textContent = error.message || "No se pudo cargar la radio.";
    ui.toastMessage(error.message || "No se pudo cargar la radio.");
  }
}

async function loadCurrentRecommendations() {
  if (!currentTrack) {
    ui.toastMessage("Primero reproduce una canción.");
    return;
  }
  recommendationController?.abort();
  const controller = new AbortController();
  recommendationController = controller;
  const root = document.getElementById("shunelRadioResults");
  if (root) root.textContent = "Buscando canciones similares...";
  try {
    const tracks = await getRecommendations(currentTrack, {
      signal: controller.signal,
      limit: 20,
      lazy: true,
      exclude: queue.getHistory().slice(-25).map(item => item?.videoId).filter(Boolean)
    });
    if (controller.signal.aborted) return;
    const playable = tracks.filter(track => track.videoId);
    const pending = tracks.filter(track => !track.videoId).map(normalizeTrack);
    const candidates = playable.map((track, rank, list) => ({
      track: normalizeTrack(track),
      source: "recs",
      rank,
      total: list.length
    }));
    const ranked = brain.rankCandidates(candidates, currentTrack, { limit: 15, explore: 0 });
    renderRadioTracks([...(ranked.length ? ranked : playable), ...pending].slice(0, 20), "Recomendaciones");
    if (!tracks.length) {
      if (root) {
        root.textContent = tracks.degraded
          ? "Las recomendaciones están limitadas por ahora. Inténtalo más tarde."
          : "No encontramos recomendaciones.";
      }
      ui.toastMessage(tracks.degraded ? "Recomendaciones limitadas por ahora." : "No encontramos recomendaciones.");
    }
  } catch (error) {
    if (error.name !== "AbortError") {
      console.error("[Shunel] Recommendations:", error);
      if (root) root.textContent = error.message || "No se pudieron cargar recomendaciones.";
      ui.toastMessage(error.message || "No se pudieron cargar recomendaciones.");
    }
  }
}

/* =========================================================================
   21. SHUNEL AI (historial de sesión, prompts iniciales, limpiar)
   ========================================================================= */

function saveAIHistory() {
  safeStorageSet(sessionStorage, AI_HISTORY_KEY, JSON.stringify(aiMessages.slice(-20)));
}

function loadAIHistory() {
  try {
    const parsed = JSON.parse(sessionStorage.getItem(AI_HISTORY_KEY) || "[]");
    if (!Array.isArray(parsed)) return;
    aiMessages = parsed.filter(m => m && (m.role === "user" || m.role === "assistant") && typeof m.content === "string");
    aiMessages.forEach(m => renderAIMessage(m.role, m.content));
  } catch {}
}

function renderAIStarterPrompts() {
  const root = document.getElementById("shunelAIMessages");
  if (!root || aiMessages.length) return;
  const starters = [
    "Recomiéndame música parecida a la que suena",
    "Algo tranquilo para estudiar",
    "Top para animar la tarde"
  ];
  renderAISuggestions(starters);
}

function ensureAISection() {
  const home = document.getElementById("view-home");
  if (!home || document.getElementById("shunelAI")) return;
  const section = makeElement("section", "shunel-feature-block shunel-ai");
  section.id = "shunelAI";

  const head = makeElement("div", "section-heading");
  const headText = makeElement("div");
  headText.append(makeElement("p", "eyebrow", "ASISTENTE MUSICAL"), makeElement("h2", "", "Habla con Shunel AI"));
  const clearChatBtn = makeElement("button", "text-button", "Limpiar chat");
  clearChatBtn.type = "button";
  clearChatBtn.addEventListener("click", () => {
    aiController?.abort();
    aiMessages = [];
    try { sessionStorage.removeItem(AI_HISTORY_KEY); } catch {}
    const root = document.getElementById("shunelAIMessages");
    if (root) {
      root.replaceChildren(makeElement("p", "muted", "Pregúntame por música, artistas o qué escuchar."));
      renderAIStarterPrompts();
    }
  });
  head.append(headText, clearChatBtn);

  const messages = makeElement("div", "shunel-ai-messages");
  messages.id = "shunelAIMessages";
  messages.setAttribute("role", "log");
  messages.setAttribute("aria-live", "polite");
  messages.append(makeElement("p", "muted", "Pregúntame por música, artistas o qué escuchar."));
  const form = makeElement("form", "shunel-ai-form");
  form.id = "shunelAIForm";
  const input = makeElement("input");
  input.id = "shunelAIInput";
  input.name = "message";
  input.type = "text";
  input.maxLength = 3000;
  input.placeholder = "Escribe tu pregunta...";
  input.autocomplete = "off";
  input.required = true;
  input.setAttribute("aria-label", "Mensaje para Shunel AI");
  const send = makeElement("button", "primary-button", "Enviar");
  send.type = "submit";
  form.append(input, send);
  section.append(head, messages, form);
  const features = document.getElementById("shunelFeatures");
  if (features) features.append(section);
  else home.append(section);

  loadAIHistory();
  renderAIStarterPrompts();
}

function renderAIMessage(role, content) {
  const root = document.getElementById("shunelAIMessages");
  if (!root) return;
  if (root.querySelector(".muted")) root.replaceChildren();
  const message = makeElement("p", `shunel-ai-message shunel-ai-${role}`);
  message.textContent = content;
  root.append(message);
  root.scrollTop = root.scrollHeight;
  return message;
}

function readAIMemory() {
  try {
    const saved = JSON.parse(localStorage.getItem(AI_MEMORY_KEY) || "[]");
    return Array.isArray(saved) ? saved.filter(item => typeof item === "string") : [];
  } catch { return []; }
}

function updateAIMemory(add = [], forget = []) {
  if (!add.length && !forget.length) return;
  const clip = value => String(value).slice(0, 120);
  const trimmedAdd = add.map(clip);
  const kept = readAIMemory().filter(item => !forget.includes(item) && !trimmedAdd.includes(clip(item)));
  try { localStorage.setItem(AI_MEMORY_KEY, JSON.stringify([...kept.map(clip), ...trimmedAdd].slice(-30))); } catch {}
}

function buildAIContext() {
  const hour = new Date().getHours();
  return {
    currentTrack: currentTrack
      ? { title: cleanTitle(currentTrack.title), artist: cleanArtist(getArtist(currentTrack)) }
      : null,
    queueLength: queue.getItems().length,
    upNext: queue.getNextItems?.(3)?.map(track => `${cleanTitle(track.title)} — ${cleanArtist(getArtist(track))}`) || [],
    recentlyPlayed: queue.getHistory().slice(-5).map(track => `${cleanTitle(track.title)} — ${cleanArtist(getArtist(track))}`),
    topArtists: brain.topArtists(5),
    favorites: library.getFavorites().slice(0, 12).map(track => `${cleanTitle(track.title)} — ${cleanArtist(getArtist(track))}`),
    disliked: Object.values(brain.artists).filter(a => a.score < 0 && a.name).map(a => a.name).slice(0, 8),
    memory: readAIMemory(),
    timeOfDay: hour < 12 ? "mañana" : hour < 19 ? "tarde" : "noche"
  };
}

function renderAISuggestions(suggestions) {
  const root = document.getElementById("shunelAIMessages");
  if (!root || !Array.isArray(suggestions) || !suggestions.length) return;
  const box = makeElement("div", "shunel-feature-actions shunel-ai-suggestions");
  suggestions.slice(0, 3).forEach(text => {
    const chip = makeElement("button", "filter-chip", String(text).slice(0, 80));
    chip.type = "button";
    chip.addEventListener("click", () => {
      const input = document.getElementById("shunelAIInput");
      if (!input || aiBusy) return;
      input.value = String(text);
      document.getElementById("shunelAIForm")?.requestSubmit();
    });
    box.append(chip);
  });
  root.append(box);
  root.scrollTop = root.scrollHeight;
}

async function runAIActions(actions) {
  let resolved = 0;
  let firstPlay = true;
  for (const action of (Array.isArray(actions) ? actions : []).slice(0, 5)) {
    try {
      if (action.type === "play" || action.type === "queue") {
        const base = { title: action.title, artist: action.artist, source: "ai" };
        if (action.type === "play" && firstPlay) {
          firstPlay = false;
          resolved += 1;
          selectAndPlayTrack({ ...base, needsResolve: true }, { context: "user" });
          continue;
        }
        if (resolved >= 3) continue;
        resolved += 1;
        const found = await resolveRecommendation(base);
        if (found?.videoId) addToQueue({ ...base, ...found });
      } else if (action.type === "radio" && action.artist) {
        const tracks = await startRadio(action.artist, { limit: 15 });
        renderRadioTracks(tracks, `Radio de ${action.artist}`);
      } else if (action.type === "search" && action.query) {
        navigateToView("search");
        if (ui.elements.input) ui.elements.input.value = action.query;
        void executeSearch(action.query, searchTracks);
      } else if (action.type === "mood" && action.query) {
        void runDiscovery("", action.query);
      }
    } catch (error) {
      if (error?.name !== "AbortError") {
        ui.toastMessage(error?.message || "No se pudo completar una acción de Shunel AI.");
      }
    }
  }
}

async function handleAIMessage(event) {
  event.preventDefault();
  if (aiBusy) return;
  const input = document.getElementById("shunelAIInput");
  const text = input?.value.trim();
  if (!text) return;
  document.querySelector("#shunelAIMessages .shunel-ai-suggestions")?.remove();
  aiMessages.push({ role: "user", content: text });
  if (aiMessages.length > 20) aiMessages = aiMessages.slice(-20);
  saveAIHistory();
  renderAIMessage("user", text);
  input.value = "";
  aiBusy = true;
  aiController?.abort();
  aiController = new AbortController();

  const submit = document.querySelector("#shunelAIForm button[type='submit']");
  if (submit) {
    submit.disabled = true;
    submit.textContent = "Pensando...";
  }
  const thinkingBubble = renderAIMessage("assistant", "Pensando...");
  try {
    const { reply, actions, suggestions, memory, forget } = await askShunelAIFull(aiMessages, {
      context: buildAIContext(),
      signal: aiController.signal
    });
    thinkingBubble?.remove();
    updateAIMemory(memory, forget);
    aiMessages.push({ role: "assistant", content: reply });
    saveAIHistory();
    renderAIMessage("assistant", reply);
    renderAISuggestions(suggestions);
    if (actions.length) void runAIActions(actions);
  } catch (error) {
    thinkingBubble?.remove();
    if (error?.name !== "AbortError") {
      const message = error.message || "Shunel AI no está disponible.";
      renderAIMessage("assistant", message);
      ui.toastMessage(message);
    }
  } finally {
    aiBusy = false;
    if (submit) {
      submit.disabled = false;
      submit.textContent = "Enviar";
    }
    input?.focus();
  }
}

/* =========================================================================
   22. MOD PACKS (importación .json + validación en vivo + aplicación inmediata)
   ========================================================================= */

function ensureModsSection() {
  const features = document.getElementById("shunelFeatures");
  if (!features || document.getElementById("shunelMods")) return;
  const section = makeElement("section", "shunel-feature-block shunel-mods");
  section.id = "shunelMods";
  section.append(makeElement("p", "eyebrow", "PERSONALIZACIÓN"), makeElement("h2", "", "Mods de Shunel"));
  section.append(
    makeElement("p", "muted", "Importa un pack JSON para personalizar el nombre, la portada o los colores de una canción.")
  );
  const importForm = makeElement("form", "shunel-mod-form");
  importForm.id = "shunelModForm";
  const textarea = makeElement("textarea");
  textarea.id = "shunelModJSON";
  textarea.rows = 4;
  textarea.placeholder = '{"id":"mi-pack","name":"Mi pack","match":{"artist":"Artista"},"override":{"title":"Nuevo título"}}';
  textarea.setAttribute("aria-label", "Contenido JSON del pack");

  const fileInput = makeElement("input");
  fileInput.type = "file";
  fileInput.id = "shunelModFile";
  fileInput.accept = "application/json,.json";
  fileInput.hidden = true;

  const formActions = makeElement("div", "shunel-feature-actions");
  const importButton = makeElement("button", "text-button", "Importar pack");
  importButton.type = "submit";
  const fileButton = makeElement("button", "text-button", "Cargar archivo .json");
  fileButton.type = "button";
  fileButton.addEventListener("click", () => fileInput.click());
  fileInput.addEventListener("change", async () => {
    const file = fileInput.files?.[0];
    fileInput.value = "";
    if (!file) return;
    try {
      textarea.value = await file.text();
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
    } catch {
      ui.toastMessage("No se pudo leer el archivo JSON.");
    }
  });
  formActions.append(importButton, fileButton);
  importForm.append(textarea, fileInput, formActions);

  const controls = makeElement("div", "shunel-feature-actions");
  const select = makeElement("select");
  select.id = "shunelModSelect";
  select.setAttribute("aria-label", "Pack de personalización");
  const apply = makeElement("button", "text-button", "Activar pack");
  apply.type = "button";
  apply.id = "shunelModEnable";
  const disable = makeElement("button", "text-button", "Desactivar");
  disable.type = "button";
  disable.id = "shunelModDisable";
  controls.append(select, apply, disable);
  const status = makeElement("p", "muted");
  status.id = "shunelModStatus";
  section.append(importForm, controls, status);
  features.append(section);
  refreshModSelect();
}

function refreshModSelect() {
  const select = document.getElementById("shunelModSelect");
  if (!select) return;
  const packs = listModPacks();
  select.replaceChildren();
  if (!packs.length) {
    const option = makeElement("option", "", "No hay packs importados");
    option.value = "";
    select.append(option);
  } else {
    packs.forEach(pack => {
      const option = makeElement("option", "", pack.name);
      option.value = pack.id;
      option.selected = pack.enabled;
      select.append(option);
    });
  }
}

function bindModEvents() {
  const textarea = document.getElementById("shunelModJSON");
  const status = document.getElementById("shunelModStatus");

  textarea?.addEventListener("input", () => {
    const val = textarea.value.trim();
    if (!status) return;
    if (!val) {
      status.textContent = "";
      return;
    }
    try {
      const parsed = JSON.parse(val);
      status.textContent = parsed?.name ? `JSON válido: "${parsed.name}".` : "JSON válido.";
    } catch {
      status.textContent = "JSON incompleto o con error de sintaxis.";
    }
  });

  document.getElementById("shunelModForm")?.addEventListener("submit", event => {
    event.preventDefault();
    try {
      const pack = importModPack(textarea.value);
      refreshModSelect();
      if (status) status.textContent = `Pack "${pack.name}" importado. Ahora puedes activarlo.`;
      ui.toastMessage("Pack importado correctamente.");
    } catch (error) {
      if (status) status.textContent = error.message || "El JSON no es válido.";
      ui.toastMessage(error.message || "No se pudo importar el pack.");
    }
  });
  document.getElementById("shunelModEnable")?.addEventListener("click", () => {
    const id = document.getElementById("shunelModSelect")?.value;
    if (!id) {
      ui.toastMessage("Primero importa un pack.");
      return;
    }
    try {
      enableModPack(id);
      applyActiveMod();
      refreshModSelect();
      if (currentTrack) {
        const modded = normalizeTrack(applyModToTrack(currentTrack));
        ui.setCurrentTrack(modded, library.isFavorite(modded.videoId));
        applyArtwork(modded, getTrackArtwork(modded));
      }
      const pack = listModPacks().find(item => item.id === id);
      if (status) {
        status.textContent = `Pack activo: ${pack?.name || id}.`;
      }
      ui.toastMessage("Pack activado.");
    } catch (error) {
      ui.toastMessage(error.message);
    }
  });
  document.getElementById("shunelModDisable")?.addEventListener("click", () => {
    disableModPack();
    applyActiveMod();
    refreshModSelect();
    if (currentTrack) {
      ui.setCurrentTrack(currentTrack, library.isFavorite(currentTrack.videoId));
      applyArtwork(currentTrack, getTrackArtwork(currentTrack));
    }
    if (status) status.textContent = "Personalización desactivada.";
    ui.toastMessage("Pack desactivado.");
  });
}

/* =========================================================================
   23. REPRODUCTOR, GESTOS TÁCTILES, COMPARTIR Y CONTROLES
   ========================================================================= */

function ensureFullPlayerRoot() {
  const fullPlayer = document.getElementById("fullPlayer");
  if (fullPlayer && fullPlayer.parentElement !== document.body) {
    document.body.appendChild(fullPlayer);
  }
  return fullPlayer;
}

let fullVideoMode = false;
let fullVideoSyncTimer = null;
let fullVideoSyncFrame = 0;

function ensureYouTubeStageRoot() {
  const ytStage = document.getElementById("youtubeStage");
  if (ytStage && ytStage.parentElement !== document.body) {
    document.body.appendChild(ytStage);
  }
  return ytStage;
}

function hideYouTubeStageFromFlow() {
  const ytStage = ensureYouTubeStageRoot();
  if (!ytStage) return;
  syncVideoOverlayPosition();
}

function syncVideoOverlayPosition() {
  const ytStage = document.getElementById("youtubeStage");
  const fullPlayer = document.getElementById("fullPlayer");
  const artFrame = document.querySelector(".full-player-art-frame");
  const toggleBtn = document.getElementById("fullVideoToggle");
  if (!ytStage) return;

  const active = Boolean(fullVideoMode && ui.state?.fullPlayerOpen && artFrame);
  fullPlayer?.classList.toggle("is-video-mode", active);
  ytStage.classList.toggle("is-video-overlay", active);
  if (toggleBtn) {
    toggleBtn.classList.toggle("active", fullVideoMode);
    toggleBtn.setAttribute("aria-pressed", String(fullVideoMode));
    toggleBtn.setAttribute("aria-label", fullVideoMode ? "Volver a portada" : "Cambiar a video");
  }

  if (active) {
    const rect = artFrame.getBoundingClientRect();
    if (rect.width > 40 && rect.height > 40) {
      ytStage.inert = false;
      ytStage.removeAttribute("aria-hidden");
      ytStage.style.setProperty("position", "fixed", "important");
      ytStage.style.setProperty("top", `${Math.round(rect.top)}px`, "important");
      ytStage.style.setProperty("left", `${Math.round(rect.left)}px`, "important");
      ytStage.style.setProperty("bottom", "auto", "important");
      ytStage.style.setProperty("width", `${Math.round(rect.width)}px`, "important");
      ytStage.style.setProperty("height", `${Math.round(rect.height)}px`, "important");
      ytStage.style.setProperty("margin", "0", "important");
      ytStage.style.setProperty("z-index", "10002", "important");
      ytStage.style.setProperty("opacity", "1", "important");
      ytStage.style.setProperty("visibility", "visible", "important");
      ytStage.style.setProperty("pointer-events", "auto", "important");
      ytStage.style.setProperty("border-radius", getComputedStyle(artFrame).borderRadius || "22px", "important");
      ytStage.style.setProperty("overflow", "hidden", "important");
      if (queuePanelOpen) {
        ytStage.style.setProperty("pointer-events", "none", "important");
        ytStage.style.setProperty("z-index", "1", "important");
      }
      return;
    }
  }

  ytStage.style.setProperty("position", "fixed", "important");
  ytStage.style.setProperty("top", "auto", "important");
  ytStage.style.setProperty("left", "0", "important");
  ytStage.style.setProperty("bottom", "0", "important");
  ytStage.style.setProperty("width", "320px", "important");
  ytStage.style.setProperty("height", "180px", "important");
  ytStage.style.setProperty("margin", "0", "important");
  ytStage.style.setProperty("z-index", "-1", "important");
  ytStage.style.setProperty("opacity", "0.02", "important");
  ytStage.style.setProperty("pointer-events", "none", "important");
  ytStage.style.setProperty("border-radius", "0", "important");
  ytStage.style.setProperty("overflow", "hidden", "important");

  if (queuePanelOpen) {
    ytStage.style.setProperty("pointer-events", "none", "important");
    ytStage.style.setProperty("z-index", "1", "important");
  }
}

function toggleFullVideoMode(force) {
  fullVideoMode = typeof force === "boolean" ? force : !fullVideoMode;
  clearTimeout(fullVideoSyncTimer);
  fullVideoSyncTimer = null;
  if (fullVideoSyncFrame) {
    cancelAnimationFrame(fullVideoSyncFrame);
    fullVideoSyncFrame = 0;
  }
  syncVideoOverlayPosition();
  if (fullVideoMode) {
    fullVideoSyncFrame = requestAnimationFrame(() => {
      fullVideoSyncFrame = 0;
      syncVideoOverlayPosition();
    });
    fullVideoSyncTimer = setTimeout(() => {
      fullVideoSyncTimer = null;
      syncVideoOverlayPosition();
    }, 320);
  }
}

function syncFullPlayerDOM(open) {
  const fullPlayer = ensureFullPlayerRoot();
  if (!fullPlayer) return;
  fullPlayer.classList.toggle("active", open);
  fullPlayer.setAttribute("aria-hidden", String(!open));
  if ("inert" in fullPlayer) fullPlayer.inert = !open;
  document.body.classList.toggle("full-player-open", open);
  if (ui.state) ui.state.fullPlayerOpen = open;

  const mainContent = document.getElementById("main-content");
  if (mainContent) {
    mainContent.inert = Boolean(open);
    mainContent.setAttribute("aria-hidden", String(Boolean(open)));
  }

  if (open) {
    fullPlayer.style.setProperty("position", "fixed", "important");
    fullPlayer.style.setProperty("inset", "0", "important");
    fullPlayer.style.setProperty("opacity", "1", "important");
    fullPlayer.style.setProperty("visibility", "visible", "important");
    fullPlayer.style.setProperty("pointer-events", "auto", "important");
    fullPlayer.style.setProperty("transform", "none", "important");
    fullPlayer.style.setProperty("z-index", "9999", "important");
  } else {
    fullPlayer.style.removeProperty("position");
    fullPlayer.style.removeProperty("inset");
    fullPlayer.style.removeProperty("opacity");
    fullPlayer.style.removeProperty("visibility");
    fullPlayer.style.removeProperty("transform");
    fullPlayer.style.removeProperty("z-index");
    fullPlayer.style.setProperty("pointer-events", "none", "important");
  }
}

function openFullPlayer() {
  if (!currentTrack) {
    ui.toastMessage("Primero elige una canción.");
    return;
  }
  const now = Date.now();
  if (now - lastDockTapAt < 250) return;
  lastDockTapAt = now;

  if (document.activeElement instanceof HTMLElement) {
    lastFullPlayerTrigger = document.activeElement;
  }
  polishFullPlayerMetadata(currentTrack);
  syncThumbnailCropFlag(getTrackArtwork(currentTrack));
  ui.toggleFullPlayer(true);
  syncFullPlayerDOM(true);
  if (fullVideoMode) {
    requestAnimationFrame(syncVideoOverlayPosition);
    setTimeout(syncVideoOverlayPosition, 350);
  }
}

function closeFullPlayer() {
  fullVideoMode = false;
  clearTimeout(fullVideoSyncTimer);
  fullVideoSyncTimer = null;
  if (fullVideoSyncFrame) {
    cancelAnimationFrame(fullVideoSyncFrame);
    fullVideoSyncFrame = 0;
  }
  if (queuePanelOpen) toggleQueuePanel(false);
  ui.toggleFullPlayer(false);
  syncFullPlayerDOM(false);
  syncVideoOverlayPosition();
  if (lastFullPlayerTrigger?.isConnected) {
    requestAnimationFrame(() => lastFullPlayerTrigger?.focus?.({ preventScroll: true }));
  }
}

function handleSeekInput(event) {
  if (!player) return;
  const rawValue = Number(event?.target?.value);
  if (!Number.isFinite(rawValue)) return;
  const duration = getDuration();
  if (playback.pendingResume) {
    playback.resumeAt = Math.max(0, rawValue);
    ui.setProgress(playback.resumeAt, duration);
    saveResumeState(true);
    return;
  }
  seekTo(Math.max(0, Math.min(rawValue, duration || Infinity)));
}

async function shareCurrentTrack() {
  if (!currentTrack?.videoId) {
    ui.toastMessage("Primero reproduce una canción.");
    return;
  }
  const title = cleanTitle(currentTrack.title) || currentTrack.title;
  const artist = cleanArtist(getArtist(currentTrack)) || getArtist(currentTrack);
  const url = `https://www.youtube.com/watch?v=${encodeURIComponent(currentTrack.videoId)}`;
  const text = `${title} — ${artist} en Shunel`;
  try {
    if (navigator.share) {
      await navigator.share({ title, text, url });
      return;
    }
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(`${text}\n${url}`);
      ui.toastMessage("Enlace copiado al portapapeles.");
      return;
    }
  } catch (error) {
    if (error?.name === "AbortError") return;
  }
  ui.toastMessage("No se pudo compartir desde este navegador.");
}

function bindFullPlayerGestures() {
  const fullPlayer = document.getElementById("fullPlayer");
  const art = document.getElementById("fullPlayerThumbnail");
  if (!fullPlayer) return;

  let startX = 0, startY = 0, tracking = false, allowSwipeClose = false;
  fullPlayer.addEventListener("touchstart", event => {
    if (event.touches.length !== 1) return;
    const t = event.target;
    if (t instanceof Element && t.closest("input[type='range'], button")) return;
    startX = event.touches[0].clientX;
    startY = event.touches[0].clientY;
    tracking = true;
    allowSwipeClose = fullPlayer.scrollTop <= 0;
  }, { passive: true });

  fullPlayer.addEventListener("touchend", event => {
    if (!tracking || event.changedTouches.length !== 1) return;
    tracking = false;
    const dx = event.changedTouches[0].clientX - startX;
    const dy = event.changedTouches[0].clientY - startY;
    if (dy > 90 && Math.abs(dy) > Math.abs(dx) * 1.4) {
      if (!allowSwipeClose || fullPlayer.scrollTop > 0) return;
      closeFullPlayer();
      return;
    }
    if (art && event.target instanceof Element && art.contains(event.target)) {
      if (dx < -65 && Math.abs(dx) > Math.abs(dy) * 1.3) playNext();
      else if (dx > 65 && Math.abs(dx) > Math.abs(dy) * 1.3) playPrevious();
    }
  }, { passive: true });
}

function bindFullPlayerEvents() {
  document.getElementById("closeFullPlayer")?.addEventListener("click", closeFullPlayer);
  document.getElementById("fullVideoToggle")?.addEventListener("click", () => toggleFullVideoMode());
  window.addEventListener("resize", () => {
    if (fullVideoMode && ui.state?.fullPlayerOpen) syncVideoOverlayPosition();
  });

  document.getElementById("openNativePlayer")?.addEventListener("click", () => {
    if (!currentTrack?.videoId) {
      ui.toastMessage("Primero reproduce una canción.");
      return;
    }
    const currentSec = Math.floor(getPosition());
    try { player?.pause?.(); } catch {}
    pauseIOSAudioContext(true);
    const timeParam = currentSec > 2 ? `&t=${currentSec}s` : "";
    const url = `https://www.youtube.com/watch?v=${encodeURIComponent(currentTrack.videoId)}${timeParam}`;
    window.open(url, "_blank", "noopener,noreferrer");
    ui.toastMessage("Abriendo en YouTube para usar imagen en imagen.");
  });

  document.getElementById("fullShuffleButton")?.addEventListener("click", toggleShuffle);
  document.getElementById("fullRepeatButton")?.addEventListener("click", cycleRepeat);
  document.getElementById("fullPlayButton")?.addEventListener("click", togglePlayback);
  document.getElementById("fullPreviousButton")?.addEventListener("click", playPrevious);
  document.getElementById("fullNextButton")?.addEventListener("click", () => playNext());
  document.getElementById("fullUpNextChip")?.addEventListener("click", () => playNext({ reason: "switch" }));
  document.getElementById("fullDuration")?.addEventListener("click", () => {
    showRemainingTime = !showRemainingTime;
    const pos = playback.pendingResume ? playback.resumeAt : getPosition();
    const dur = playback.lastDuration || getDuration();
    const el = document.getElementById("fullDuration");
    if (el && dur > 0) {
      el.textContent = showRemainingTime ? `-${formatTime(Math.max(0, dur - pos))}` : formatTime(dur);
    }
  });
  document.getElementById("fullPlayerFavorite")?.addEventListener("click", () => {
    if (currentTrack) toggleFavorite(currentTrack);
  });
  document.getElementById("fullProgressBar")?.addEventListener("change", handleSeekInput);

  const options = document.querySelector(".full-player-options");
  if (options && !document.getElementById("shunelShareTrack")) {
    const shareBtn = makeElement("button", "text-button", "Compartir");
    shareBtn.type = "button";
    shareBtn.id = "shunelShareTrack";
    shareBtn.addEventListener("click", () => void shareCurrentTrack());
    options.append(shareBtn);
  }

  bindFullPlayerGestures();
}

function bindControlChips() {
  document.getElementById("shunelAutoplayToggle")?.addEventListener("click", toggleAutoplay);
  document.getElementById("shunelShuffleToggle")?.addEventListener("click", toggleShuffle);
  document.getElementById("shunelRepeatToggle")?.addEventListener("click", cycleRepeat);
  document.getElementById("shunelSleepToggle")?.addEventListener("click", cycleSleepTimer);
  syncControlChips();
}

function bindPlayerEvents() {
  ensureFullPlayerRoot();

  ui.elements.playButton?.addEventListener("click", togglePlayback);
  ui.elements.nextButton?.addEventListener("click", () => playNext());
  ui.elements.previousButton?.addEventListener("click", playPrevious);
  ui.elements.favoriteCurrent?.addEventListener("click", () => {
    if (currentTrack) toggleFavorite(currentTrack);
  });
  ui.elements.volumeBar?.addEventListener("input", event => {
    const val = Number(event.target.value);
    if (!Number.isFinite(val)) return;
    safeStorageSet(localStorage, VOLUME_KEY, String(val));
    if (val > 0 && playback.muted) {
      playback.muted = false;
      player?.unmute?.();
    }
    player?.setVolume(val);
  });
  ui.elements.progressBar?.addEventListener("change", handleSeekInput);

  const dock = ui.elements.playerDock || document.getElementById("playerDock");
  const nowPlaying = dock?.querySelector(".now-playing");

  const isDockControl = target =>
    target instanceof Element &&
    Boolean(target.closest("button, input, a, select, textarea, [role='button']"));

  const handleDockActivate = event => {
    if (isDockControl(event.target)) return;
    openFullPlayer();
  };

  dock?.addEventListener("click", handleDockActivate, { capture: true });
  nowPlaying?.addEventListener("click", handleDockActivate);

  if (nowPlaying) {
    let tapStartX = 0;
    let tapStartY = 0;
    nowPlaying.addEventListener("touchstart", event => {
      if (event.touches.length !== 1) return;
      tapStartX = event.touches[0].clientX;
      tapStartY = event.touches[0].clientY;
    }, { passive: true });

    nowPlaying.addEventListener("touchend", event => {
      if (event.changedTouches.length !== 1) return;
      const dx = Math.abs(event.changedTouches[0].clientX - tapStartX);
      const dy = Math.abs(event.changedTouches[0].clientY - tapStartY);
      if (dx < 12 && dy < 12 && !isDockControl(event.target)) {
        openFullPlayer();
      }
    }, { passive: true });
  }

  bindFullPlayerEvents();
  bindControlChips();
}

/* =========================================================================
   24. ATAJOS DE TECLADO
   ========================================================================= */

function bindKeyboard() {
  document.addEventListener("keydown", event => {
    if (event.defaultPrevented || event.isComposing || event.ctrlKey || event.metaKey || event.altKey) return;
    if (isModalDialogOpen()) return;
    const key = event.key;
    if (key === "Escape") {
      if (queuePanelOpen) {
        toggleQueuePanel(false);
        event.preventDefault();
      } else if (ui.state?.fullPlayerOpen) {
        closeFullPlayer();
        event.preventDefault();
      }
      return;
    }
    if (isTypingTarget(event.target)) return;
    const lower = key.length === 1 ? key.toLowerCase() : key;
    const onButton = event.target instanceof Element && event.target.closest("button, a");

    if (key === "/") {
      event.preventDefault();
      if (ui.state?.fullPlayerOpen) closeFullPlayer();
      navigateToView("search");
      requestAnimationFrame(() => ui.elements.input?.focus());
      return;
    }
    if (key === "?") {
      event.preventDefault();
      ui.toastMessage("Atajos: Espacio/K play · ←/→ ±5s · Shift+←/→ pista · M silencio · L fav · S aleatorio · R repetir · Q cola · F expandir · / buscar");
      return;
    }
    if (key === " " || lower === "k") {
      if (key === " " && onButton) return;
      event.preventDefault();
      togglePlayback();
      return;
    }
    if (key === "ArrowRight" && event.shiftKey) {
      event.preventDefault();
      playNext();
      return;
    }
    if (key === "ArrowLeft" && event.shiftKey) {
      event.preventDefault();
      playPrevious();
      return;
    }
    if (key === "ArrowRight") {
      event.preventDefault();
      seekBy(5);
      return;
    }
    if (key === "ArrowLeft") {
      event.preventDefault();
      seekBy(-5);
      return;
    }
    if (lower === "m") {
      playback.muted = !playback.muted;
      if (playback.muted) player?.mute?.();
      else player?.unmute?.();
      ui.toastMessage(playback.muted ? "Silenciado." : "Sonido activado.");
      return;
    }
    if (lower === "l" && currentTrack) {
      toggleFavorite(currentTrack);
      return;
    }
    if (lower === "s") {
      toggleShuffle();
      return;
    }
    if (lower === "r") {
      cycleRepeat();
      return;
    }
    if (lower === "q") {
      toggleQueuePanel(!queuePanelOpen);
      return;
    }
    if (lower === "f" && currentTrack) {
      if (ui.state?.fullPlayerOpen) closeFullPlayer();
      else openFullPlayer();
    }
  });
}

/* =========================================================================
   25. PROGRESO + LETRAS INTERACTIVAS
   ========================================================================= */

function bindLyricsInteraction() {
  const container = document.getElementById("lyricsContainer");
  if (!container) return;
  container.addEventListener("click", event => {
    const target = event.target;
    if (!(target instanceof Element)) return;
    const line = target.closest(".lyric-line");
    if (!line) return;
    const rawTime = line.dataset.time ?? line.dataset.start ?? line.dataset.seconds;
    const seconds = Number(rawTime);
    if (Number.isFinite(seconds) && seconds >= 0) {
      seekTo(seconds);
      if (!isPlaying && currentTrack) resumeOrStart();
    }
  });
}

function tickListened() {
  const t = performance.now();
  if (isPlaying && playback.lastTick) playback.listened += Math.min(2, (t - playback.lastTick) / 1000);
  playback.lastTick = isPlaying ? t : 0;
}

let lastMediaPositionAt = 0;

function progressTick() {
  if (!player || !isPlaying) return;
  tickListened();
  const current = getPosition();
  const duration = getDuration();
  playback.lastPosition = current;
  if (duration > 0) playback.lastDuration = duration;
  if (!document.hidden) {
    ui.setProgress(current, duration);
    const fullBar = document.getElementById("fullProgressBar");
    if (fullBar && duration > 0) {
      fullBar.style.setProperty("--progress-pct", `${Math.min(100, Math.max(0, (current / duration) * 100)).toFixed(2)}%`);
    }
    if (showRemainingTime && duration > 0) {
      const durEl = document.getElementById("fullDuration");
      if (durEl) durEl.textContent = `-${formatTime(Math.max(0, duration - current))}`;
    }
    if (document.getElementById("view-lyrics")?.classList.contains("active")) {
      syncLyricsProgress(current);
    }
  }
  const t = performance.now();
  if (t - lastMediaPositionAt > 5000) {
    lastMediaPositionAt = t;
    updateMediaPosition();
  }
  saveResumeState();
  if (duration > 0 && (current / duration >= 0.5 || duration - current <= 25)) {
    void ensureAutoplayBuffer(playback.token);
  }
}

function startProgressUpdates() {
  const lyricsActive = document.getElementById("view-lyrics")?.classList.contains("active");
  const desiredMs = document.hidden ? 1000 : lyricsActive ? 125 : 250;
  if (progressTimer && progressIntervalMs === desiredMs) return;
  clearInterval(progressTimer);
  progressIntervalMs = desiredMs;
  playback.lastTick = performance.now();
  progressTimer = setInterval(progressTick, desiredMs);
}

function stopProgressUpdates() {
  tickListened();
  clearInterval(progressTimer);
  progressTimer = null;
}

/* =========================================================================
   26. YOUTUBE PLAYER: estados y errores (backoff progresivo)
   ========================================================================= */

const UNPLAYABLE = new Set([100, 101, 150, 153]);

const YT_ERROR_LABELS = {
  2: "ID de video inválido",
  5: "Error del reproductor HTML5",
  100: "Video eliminado o privado",
  101: "Reproducción embebida bloqueada por el dueño",
  150: "Reproducción embebida bloqueada por el dueño",
  153: "Error de origen o configuración del reproductor"
};

function notifyRuntimeError(message) {
  const now = Date.now();
  if (now - (notifyRuntimeError.lastAt || 0) < 4000) return;
  notifyRuntimeError.lastAt = now;
  try { ui.toastMessage(message); } catch {}
}

function handlePlayerError(payload) {
  clearTimeout(playback.watchdog);
  playback.watchdog = null;
  const token = playback.token;
  const code = typeof payload === "object" && payload !== null ? payload.code : payload;
  const numeric = code !== null && code !== undefined && code !== "" ? Number(code) : NaN;
  const detail =
    (typeof payload === "object" && payload?.message) ||
    (Number.isFinite(numeric) && YT_ERROR_LABELS[numeric]) ||
    (Number.isFinite(numeric) ? `Código ${numeric}` : "Error desconocido");

  isPlaying = false;
  playback.phase = "error";
  stopProgressUpdates();
  ui.setPlaying(false);
  ui.setPlaybackLoading(false);
  updateMediaPlaybackState(false);
  console.warn("[Shunel] YouTube player error:", code, detail);

  if ((numeric === 2 || numeric === 5) && playback.retryCount < 2 && currentTrack) {
    playback.retryCount += 1;
    const delay = playback.retryCount === 1 ? 600 : 1500;
    ui.toastMessage(`Error ${numeric} (${detail}). Reintentando (${playback.retryCount}/2)...`);
    setTimeout(() => {
      if (token !== playback.token || !currentTrack) return;
      try {
        playback.phase = "loading";
        ui.setPlaybackLoading(true);
        player.play(currentTrack.videoId);
        armWatchdog(token);
      } catch (err) {
        ui.setPlaybackError(`Error al reintentar: ${err?.message || detail}`);
      }
    }, delay);
    return;
  }

  if (Number.isFinite(numeric) && UNPLAYABLE.has(numeric) && currentTrack) {
    brain.block(currentTrack.videoId, numeric === 100 ? 30 * 24 * 3600 * 1000 : 7 * 24 * 3600 * 1000);
  }

  playback.errorStreak += 1;
  if (playback.errorStreak > 3) {
    playback.errorStreak = 0;
    ui.setPlaybackError(`Error ${Number.isFinite(numeric) ? numeric : ""}: ${detail}. Varias canciones fallaron seguidas.`);
    return;
  }
  ui.toastMessage(
    navigator.onLine === false
      ? "Sin conexión a internet. Saltando..."
      : `Error ${Number.isFinite(numeric) ? numeric : ""} (${detail}). Saltando...`.trim()
  );
  setTimeout(() => {
    if (token === playback.token) playNext({ reason: "error" });
  }, 1200);
}

function handleStateChange(state) {
  const PS = window.YT?.PlayerState || YT_STATE;
  const playing = state === PS.PLAYING;

  if (state === PS.BUFFERING) {
    ui.setPlaybackLoading(true);
    if (isPlaying) tickListened();
    playback.lastTick = 0;
    clearInterval(progressTimer);
    progressTimer = null;
    return;
  }

  isPlaying = playing;
  ui.setPlaying(playing);
  updateMediaPlaybackState(playing);

  if (playing) {
    clearTimeout(playback.watchdog);
    ui.setPlaybackLoading(false);
    playback.phase = "playing";
    playback.errorStreak = 0;
    triggerIOSAudioContext();
    fadeInVolume();
    startProgressUpdates();
    updateMediaPosition();
    channel?.postMessage({ type: "playing", tabId: TAB_ID });
    if (playback.resumeAt > 5) {
      const target = playback.resumeAt;
      const duration = getDuration();
      if (!duration || target < duration - 10) {
        seekTo(target);
        setTimeout(() => {
          if (isPlaying && playback.resumeAt === target) {
            if (getPosition() < target - 3) {
              seekTo(target);
            }
            playback.resumeAt = 0;
            playback.pendingResume = false;
          }
        }, 400);
      } else {
        playback.resumeAt = 0;
        playback.pendingResume = false;
      }
    } else {
      playback.pendingResume = false;
    }
  } else {
    clearInterval(playback.fadeTimer);
    playback.fadeTimer = null;
    if (state === PS.PAUSED) {
      clearTimeout(playback.watchdog);
      playback.watchdog = null;
      playback.phase = "paused";
      ui.setPlaybackLoading(false);
      pauseIOSAudioContext();
    }
    if (state === PS.ENDED) playback.phase = "ended";
    stopProgressUpdates();
    const pos = getPosition();
    if (pos > 5 || state === PS.ENDED) {
      saveResumeState(true);
    }
  }
}

function handleEnded() {
  playback.phase = "ended";
  if (sleep.mode === "track") {
    finishCurrent("ended");
    sleep.mode = "off";
    syncControlChips();
    pauseIOSAudioContext(true);
    updateMediaPlaybackState(false);
    ui.toastMessage("Temporizador: fin de la canción.");
    return;
  }
  playNext({ reason: "ended" });
}

function initializePlayer() {
  hideYouTubeStageFromFlow();
  if (player) return;
  let savedVolume = getBarVolume(75);
  try {
    const rawStored = localStorage.getItem(VOLUME_KEY);
    if (rawStored !== null && rawStored !== "") {
      const storedVol = Number(rawStored);
      if (Number.isFinite(storedVol) && storedVol >= 0 && storedVol <= 100) {
        savedVolume = storedVol;
        if (ui.elements.volumeBar) ui.elements.volumeBar.value = String(storedVol);
      }
    }
  } catch {}

  player = new YouTubePlayer("youtubePlayerHost", {
    onReady: () => {
      player.setVolume(savedVolume);
      console.info("[Shunel] YouTube Player listo.");
    },
    onStateChange: handleStateChange,
    onEnded: handleEnded,
    onError: handlePlayerError,
    onAutoplayBlocked: () => {
      ui.toastMessage("El navegador bloqueó el audio automático. Toca la pantalla para activar el sonido.");
    },
    onAutoplayMutedFallback: () => {
      ui.toastMessage("Reproduciendo en silencio por bloqueo del navegador. Toca la pantalla para activar el sonido.");
    }
  });
  player.init().catch(error => {
    console.error("[Shunel] Player initialization:", error);
    ui.setPlaybackError(`No se pudo cargar el reproductor de YouTube: ${error?.message || "revisa tu conexión o bloqueadores"}.`);
  });
}

/* =========================================================================
   27. CICLO DE VIDA
   ========================================================================= */

function bindLifecycle() {
  if ("BroadcastChannel" in window) {
    try {
      channel = new BroadcastChannel("shunel-playback");
      channel.addEventListener("message", event => {
        if (event.data?.type === "playing" && event.data.tabId !== TAB_ID && isPlaying) {
          player?.pause?.();
          pauseIOSAudioContext(true);
          ui.toastMessage("Pausado porque estás escuchando en otra pestaña.");
        }
      });
    } catch {}
  }

  document.addEventListener("visibilitychange", () => {
    if (document.hidden) {
      stopProgressUpdates();
      saveResumeState(true);
      return;
    }
    if (isPlaying) {
      startProgressUpdates();
      progressTick();
      updateMediaPosition();
    }
  });
  window.addEventListener("pagehide", event => {
    finishCurrentForUnload();
    saveResumeState(true);
    brain.save(true);
    if (!event.persisted) {
      stopProgressUpdates();
      clearTimeout(playback.watchdog);
      clearTimeout(playback.silentPauseTimer);
      clearTimeout(sleep.timer);
      clearInterval(playback.fadeTimer);
      try { channel?.close?.(); } catch {}
      try { silentAudio.pause(); } catch {}
    }
  });

  window.addEventListener("offline", () => ui.toastMessage("Sin conexión. La música puede detenerse."));
  window.addEventListener("online", () => {
    ui.toastMessage("Conexión recuperada.");
    if (playback.phase === "loading" && currentTrack) {
      try {
        playback.phase = "loading";
        player?.play?.(currentTrack.videoId);
        armWatchdog(playback.token);
      } catch {}
    }
  });

  window.addEventListener("error", event => {
    const msg = event?.error?.message || event?.message;
    if (!msg) return;
    console.error("[Shunel] Error global:", event.error || msg);
    notifyRuntimeError(`Error en la app: ${msg}`);
  });

  window.addEventListener("unhandledrejection", event => {
    if (event.reason?.name === "AbortError") {
      event.preventDefault();
      return;
    }
    console.warn("[Shunel] Promesa rechazada:", event.reason);
    const msg = event.reason?.message || (typeof event.reason === "string" ? event.reason : "");
    if (msg) notifyRuntimeError(`Error inesperado: ${msg}`);
  });
}

function finishCurrentForUnload() {
  if (!currentTrack || playback.pendingResume) return;
  tickListened();
  if (playback.listened >= 30) brain.applySignal(currentTrack, 0, { plays: 1 });
}

/* =========================================================================
   28. EVENTOS
   ========================================================================= */

function bindFeatureEvents() {
  document.getElementById("shunelStartRadio")?.addEventListener("click", startCurrentArtistRadio);
  document.getElementById("shunelGetRecommendations")?.addEventListener("click", loadCurrentRecommendations);
  document.getElementById("shunelStopRadio")?.addEventListener("click", () => {
    stopRadio();
    radioTracks = [];
    const stopBtn = document.getElementById("shunelStopRadio");
    if (stopBtn) stopBtn.disabled = true;
    const root = document.getElementById("shunelRadioResults");
    if (root) root.textContent = "Radio detenida.";
  });
  document.addEventListener("shunel:radio-started", () => {
    const stopBtn = document.getElementById("shunelStopRadio");
    if (stopBtn) stopBtn.disabled = false;
  });
  document.addEventListener("shunel:radio-stopped", () => {
    const stopBtn = document.getElementById("shunelStopRadio");
    if (stopBtn) stopBtn.disabled = true;
  });
  document.querySelectorAll("[data-mood]").forEach(button => {
    button.addEventListener("click", () => void runDiscovery("", button.dataset.mood));
  });
  document.getElementById("shunelAIForm")?.addEventListener("submit", handleAIMessage);
  bindModEvents();
}

function bindEvents() {
  ui.elements.form?.addEventListener("submit", handleSearch);
  bindNavigation();
  bindLibraryFilters();
  bindDiscoverSearches();
  bindPlayerEvents();
  bindQueueEvents();
  bindLyricsInteraction();
  queue.setOnChange(refreshQueue);
  bindFeatureEvents();
  bindKeyboard();
  bindLifecycle();
}

/* =========================================================================
   29. API DE DEPURACIÓN
   ========================================================================= */

function exposeDebugAPI() {
  window.shunel = Object.freeze({
    getState: () => ({
      track: currentTrack
        ? { title: currentTrack.title, artist: getArtist(currentTrack), videoId: currentTrack.videoId }
        : null,
      phase: playback.phase,
      isPlaying,
      listened: Math.round(playback.listened),
      volume: getBarVolume(75),
      muted: playback.muted,
      radioActive: Boolean(getRadioState()?.tracks?.length),
      queue: queue.getItems().map(item => `${isAutoplayItem(item) ? "[auto] " : ""}${item.title}`),
      repeat: getRepeatMode(),
      shuffle: isShuffleOn(),
      autoplay: brain.settings.autoplay,
      sleep: sleepLabel(),
      sleepRemainingMs: typeof sleep.mode === "number" ? Math.max(0, sleep.endsAt - Date.now()) : 0,
      lastSearchQuery
    }),
    brain: () => brain.stats(),
    resetBrain: () => brain.reset(),
    exportBrain: () => brain.exportData(),
    importBrain: data => brain.importData(data),
    play: track => selectAndPlayTrack(track, { context: "user" }),
    addToQueue,
    next: () => playNext(),
    previous: playPrevious,
    shuffle: toggleShuffle,
    repeat: cycleRepeat,
    sleep: setSleepTimer,
    artistKey,
    formatTime
  });
}

/* =========================================================================
   29.5 PESTAÑAS ORGANIZADORAS (TOP 50 / RADIO / SHUNEL AI / MODS)
   ========================================================================= */

const HOME_TABS = [
  { id: "top50", label: "Top 50 CR" },
  { id: "radio", label: "Radio y ánimo" },
  { id: "ai", label: "Shunel AI" },
  { id: "mods", label: "Mods" }
];

function getSavedHomeTab() {
  try {
    const saved = localStorage.getItem(HOME_TABS_KEY);
    if (saved === "none" || HOME_TABS.some(t => t.id === saved)) return saved;
  } catch {}
  return "top50";
}

function setActiveHomeTab(tabId, { scrollIntoView = false } = {}) {
  const bar = document.getElementById("shunelHomeTabs");
  if (!bar) return;

  const panels = {
    top50: document.getElementById("spotifyCostaRicaTop50"),
    radio: document.getElementById("shunelFeatures"),
    ai: document.getElementById("shunelAI"),
    mods: document.getElementById("shunelMods")
  };

  bar.querySelectorAll("[data-home-tab]").forEach(btn => {
    const isActive = btn.dataset.homeTab === tabId;
    btn.classList.toggle("active", isActive);
    btn.setAttribute("aria-selected", String(isActive));
  });

  Object.entries(panels).forEach(([key, el]) => {
    if (!el) return;
    const show = key === tabId;
    el.hidden = !show;
    if (show && key === "top50" && !top50Initialized) {
      initializeCostaRicaTop50();
    }
  });

  safeStorageSet(localStorage, HOME_TABS_KEY, tabId);

  if (scrollIntoView && tabId !== "none" && panels[tabId]) {
    panels[tabId].scrollIntoView({ behavior: "smooth", block: "nearest" });
  }
}

function setupHomeSectionTabs() {
  const home = document.getElementById("view-home");
  if (!home) return;

  const top50El = document.getElementById("spotifyCostaRicaTop50");
  const featuresEl = document.getElementById("shunelFeatures");
  const aiEl = document.getElementById("shunelAI");
  const modsEl = document.getElementById("shunelMods");

  if (featuresEl && aiEl && aiEl.parentElement === featuresEl) {
    featuresEl.insertAdjacentElement("afterend", aiEl);
  }
  if (featuresEl && modsEl && modsEl.parentElement === featuresEl) {
    const anchor = document.getElementById("shunelAI") || featuresEl;
    anchor.insertAdjacentElement("afterend", modsEl);
  }

  let bar = document.getElementById("shunelHomeTabs");
  if (!bar) {
    bar = makeElement("div", "shunel-tabs-bar");
    bar.id = "shunelHomeTabs";
    bar.setAttribute("role", "tablist");
    bar.setAttribute("aria-label", "Secciones de inicio");

    HOME_TABS.forEach(tab => {
      const btn = makeElement("button", "shunel-tab-btn", tab.label);
      btn.type = "button";
      btn.setAttribute("role", "tab");
      btn.dataset.homeTab = tab.id;
      btn.setAttribute("aria-selected", "false");

      btn.addEventListener("click", () => {
        const currentSaved = getSavedHomeTab();
        const nextTab = currentSaved === tab.id ? "none" : tab.id;
        setActiveHomeTab(nextTab);
      });

      bar.append(btn);
    });

    bar.addEventListener("keydown", event => {
      if (event.key !== "ArrowRight" && event.key !== "ArrowLeft") return;
      const tabs = [...bar.querySelectorAll('[role="tab"]')];
      const idx = tabs.indexOf(document.activeElement);
      if (idx < 0) return;
      event.preventDefault();
      const nextIdx = event.key === "ArrowRight" ? (idx + 1) % tabs.length : (idx - 1 + tabs.length) % tabs.length;
      tabs[nextIdx].focus();
      tabs[nextIdx].click();
    });

    const firstPanel = top50El || featuresEl || aiEl || modsEl;
    if (firstPanel?.parentNode) {
      firstPanel.parentNode.insertBefore(bar, firstPanel);
    } else {
      home.append(bar);
    }
  }

  [top50El, featuresEl, aiEl, modsEl].forEach(el => {
    if (el) el.classList.add("shunel-tab-panel");
  });

  setActiveHomeTab(getSavedHomeTab());
}

/* =========================================================================
   30. INICIO
   ========================================================================= */

let initialized = false;
function initialize() {
  if (initialized) return;
  initialized = true;
  ensureStylesheet("/css/artwork.css");
  ensureStylesheet("/css/radio.css");
  ensureFeaturePanel();
  ensureAISection();
  ensureModsSection();
  ensureSearchEnhancements();
  initArtwork();
  applyActiveMod();

  bindEvents();
  setupMediaSession();
  const mainContentEl = document.getElementById("main-content");
  if (mainContentEl) {
    mainContentEl.inert = false;
    mainContentEl.setAttribute("aria-hidden", "false");
  }
  ui.setCurrentTrack(null, false);
  ui.setPlaying(false);
  updateMediaPlaybackState(false);
  restoreSession();
  syncControlChips();
  refreshCollections();
  refreshQueue();
  navigateToView("home");
  setupHomeSectionTabs();
  if (getSavedHomeTab() !== "none") initializeCostaRicaTop50();
  initializePlayer();
  exposeDebugAPI();

  console.info("[Shunel] Aplicación v2 lista (cerebro activo).", brain.stats());
}

if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", initialize, { once: true });
} else {
  initialize();
}