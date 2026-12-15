/* ============================================================================
   SHUNEL — YOUTUBE PLAYER 6.0 MAXIMUM
   YouTube IFrame Player API · ES Module · iOS/Safari aware

   Compatibilidad pública:
   - export class YouTubePlayer
   - new YouTubePlayer(hostId, callbacks, options)
   - init(), reinit(), loadAPI(), play(), cue(), toggle(), pause(), resume(), stop(), restart()
   - setVolume(), getVolume(), fadeTo(), mute(), unmute(), isMuted(), toggleMute()
   - seekTo(), seekRelative(), seekToPercent(), setLoop(), setPlaybackRate(), getPlaybackRate()
   - getPlaybackRates(), getCurrentTime(), getDuration(), getBufferedPercent(), getBufferedSeconds()
   - getVideoData(), getVideoUrl(), getPlayerState(), isReady(), isPlaying(), isPaused(), isBuffering(), isLive()
   - getCaptionTracks(), setCaptionTrack(), disableCaptions(), getSphericalProperties(), setSphericalProperties()
   - setSize(), getLastError(), getDiagnostics(), syncMediaSession(), on(), off(), once(), destroy()
   - Callbacks existentes: onReady, onStateChange, onBuffering, onPlay,
     onPause, onEnded, onProgress, onError, onTrackError, onAutoplayBlocked,
     onAutoplayMutedFallback, onPlaybackRateChange, onPlaybackQualityChange,
     onApiChange, onVolumeChange, onStall, onNetworkChange.

   No controla la interfaz ni el almacenamiento de Shunel.
============================================================================ */

const DEFAULT_YT_HOST = "https://www.youtube.com";
const NOCOOKIE_YT_HOST = "https://www.youtube-nocookie.com";
const IFRAME_API_PATH = "/iframe_api";
const IFRAME_API_URL = `${DEFAULT_YT_HOST}${IFRAME_API_PATH}`;
const ALT_API_URL = `${DEFAULT_YT_HOST}/player_api`;

const DEFAULT_API_LOAD_TIMEOUT_MS = 15000;
const DEFAULT_PLAYER_READY_TIMEOUT_MS = 15000;
const DEFAULT_PROGRESS_INTERVAL_MS = 1000;
const MIN_PROGRESS_INTERVAL_MS = 200;
const DEFAULT_STALL_TIMEOUT_MS = 12000;
const DEFAULT_API_RETRIES = 2;
const DEFAULT_RETRY_BASE_MS = 800;
const DEFAULT_VOLUME = 70;
const DEFAULT_SEEK_OFFSET = 10;
const MIN_EMBED_DIMENSION_PX = 200;

export const YT_PLAYER_STATES = Object.freeze({
  UNSTARTED: -1,
  ENDED: 0,
  PLAYING: 1,
  PAUSED: 2,
  BUFFERING: 3,
  CUED: 5
});

export const YT_ERROR_CODES = Object.freeze({
  INVALID_PARAM: 2,
  HTML5_ERROR: 5,
  NOT_FOUND: 100,
  EMBED_NOT_ALLOWED: 101,
  EMBED_NOT_ALLOWED_ALT: 150,
  MISSING_REFERER: 153
});

const UNPLAYABLE_ERROR_CODES = new Set([2, 5, 100, 101, 150, 153]);
const RECOVERABLE_ERROR_CODES = new Set([5]);

const ERROR_MESSAGES = Object.freeze({
  2: "El ID o parámetro del video no es válido.",
  5: "El reproductor HTML5 encontró un error con este contenido.",
  100: "El video fue eliminado o es privado.",
  101: "El propietario no permite reproducir este video en apps externas.",
  150: "El propietario no permite reproducir este video en apps externas.",
  153: "YouTube rechazó la reproducción por falta de información de origen o referencia (Referrer-Policy)."
});

let apiPromise = null;
let apiLoadGeneration = 0;
let preconnectInjected = false;

/**
 * Comprueba si una cadena es un ID válido de YouTube de 11 caracteres.
 * @param {unknown} value
 * @returns {boolean}
 */
export function isValidVideoId(value) {
  return typeof value === "string" && /^[a-zA-Z0-9_-]{11}$/.test(value);
}

/**
 * Extrae el ID de video (11 caracteres) desde un ID directo o una URL de YouTube.
 * Soporta watch?v=, youtu.be/, embed/, shorts/ y live/.
 * @param {unknown} input
 * @returns {string|null}
 */
export function extractYouTubeVideoId(input) {
  if (typeof input !== "string") return null;

  const trimmed = input.trim();
  if (isValidVideoId(trimmed)) return trimmed;

  try {
    const url = new URL(trimmed);
    const host = url.hostname.replace(/^www\./, "").toLowerCase();

    if (host === "youtu.be") {
      const id = url.pathname.split("/").filter(Boolean)[0];
      return isValidVideoId(id) ? id : null;
    }

    if (
      host === "youtube.com" ||
      host === "m.youtube.com" ||
      host === "music.youtube.com" ||
      host === "youtube-nocookie.com"
    ) {
      const v = url.searchParams.get("v");
      if (isValidVideoId(v)) return v;

      const parts = url.pathname.split("/").filter(Boolean);
      const markerIndex = parts.findIndex(p =>
        p === "embed" || p === "shorts" || p === "live" || p === "v"
      );

      if (markerIndex !== -1 && isValidVideoId(parts[markerIndex + 1])) {
        return parts[markerIndex + 1];
      }
    }
  } catch {
    // No es URL válida.
  }

  return null;
}

function callSafely(callback, ...args) {
  if (typeof callback !== "function") return;

  try {
    callback(...args);
  } catch (error) {
    console.warn("[Shunel] Error en callback del reproductor:", error);
  }
}

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

function isBrowser() {
  return typeof window !== "undefined" && typeof document !== "undefined";
}

function getYT() {
  return typeof window !== "undefined" ? window.YT : undefined;
}

function detectEnvironment() {
  if (typeof navigator === "undefined") {
    return { isIOS: false, isSafari: false };
  }

  const ua = navigator.userAgent || "";
  const platform = navigator.platform || "";
  const maxTouchPoints = Number(navigator.maxTouchPoints) || 0;

  const isIOS =
    /iPad|iPhone|iPod/.test(ua) ||
    (platform === "MacIntel" && maxTouchPoints > 1);

  const isSafari =
    /^((?!chrome|android|crios|fxios|edgios).)*safari/i.test(ua);

  return { isIOS, isSafari };
}

function makeError(message, code = null) {
  const error = new Error(message);
  if (code !== null) {
    error.code = code;
  }
  return error;
}

function injectPreconnectHints(host = DEFAULT_YT_HOST) {
  if (!isBrowser() || preconnectInjected) return;
  preconnectInjected = true;

  const head = document.head || document.documentElement;
  if (!head) return;

  const origins = [host, "https://i.ytimg.com"];
  for (const origin of origins) {
    try {
      if (head.querySelector(`link[rel="preconnect"][href="${origin}"]`)) {
        continue;
      }
      const link = document.createElement("link");
      link.rel = "preconnect";
      link.href = origin;
      link.crossOrigin = "anonymous";
      head.appendChild(link);
    } catch {
      // Ignorar en entornos restringidos.
    }
  }
}

function delayWithAbort(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(makeError("Operación cancelada."));
      return;
    }

    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);

    const onAbort = () => {
      clearTimeout(timer);
      reject(makeError("Operación cancelada."));
    };

    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Carga única de la IFrame API con soporte de reintentos y preservación de
 * callbacks globales previos (`onYouTubeIframeAPIReady` y `onYouTubePlayerAPIReady`).
 * @param {{ timeoutMs?: number, retries?: number, retryBaseMs?: number }} [options]
 * @returns {Promise<void>}
 */
function loadYouTubeAPIOnce(options = {}) {
  if (getYT()?.Player) {
    return Promise.resolve();
  }

  if (!isBrowser()) {
    return Promise.reject(
      makeError("El reproductor de YouTube necesita un navegador.")
    );
  }

  if (typeof navigator !== "undefined" && navigator.onLine === false) {
    return Promise.reject(
      makeError("Sin conexión a internet para cargar la API de YouTube.")
    );
  }

  const timeoutMs =
    Number.isFinite(Number(options.timeoutMs)) && Number(options.timeoutMs) > 0
      ? Number(options.timeoutMs)
      : DEFAULT_API_LOAD_TIMEOUT_MS;

  const generation = ++apiLoadGeneration;

  return new Promise((resolve, reject) => {
    let settled = false;
    let pollTimer = null;
    let timeoutTimer = null;
    let script = null;
    let createdByUs = false;
    let previousIframeCallback = null;
    let previousPlayerCallback = null;
    const ac = typeof AbortController !== "undefined" ? new AbortController() : null;

    const cleanup = () => {
      if (pollTimer !== null) {
        clearInterval(pollTimer);
        pollTimer = null;
      }

      if (timeoutTimer !== null) {
        clearTimeout(timeoutTimer);
        timeoutTimer = null;
      }

      ac?.abort();

      if (
        typeof window !== "undefined" &&
        window.onYouTubeIframeAPIReady === onReady
      ) {
        window.onYouTubeIframeAPIReady = previousIframeCallback || null;
      }

      if (
        typeof window !== "undefined" &&
        window.onYouTubePlayerAPIReady === onLegacyReady
      ) {
        window.onYouTubePlayerAPIReady = previousPlayerCallback || null;
      }
    };

    const finish = error => {
      if (settled) return;
      settled = true;
      cleanup();

      if (error) {
        if (!getYT()?.Player && createdByUs && script?.parentNode) {
          script.parentNode.removeChild(script);
        }

        if (generation === apiLoadGeneration) {
          apiPromise = null;
        }

        reject(error);
        return;
      }

      resolve();
    };

    const checkReady = () => {
      if (getYT()?.Player) {
        finish();
      }
    };

    const onReady = (...args) => {
      try {
        if (typeof previousIframeCallback === "function") {
          previousIframeCallback.apply(window, args);
        }
      } catch (error) {
        console.warn("[Shunel] Callback previo de YouTube:", error);
      }
      checkReady();
    };

    const onLegacyReady = (...args) => {
      try {
        if (typeof previousPlayerCallback === "function") {
          previousPlayerCallback.apply(window, args);
        }
      } catch (error) {
        console.warn("[Shunel] Callback legacy previo de YouTube:", error);
      }
      checkReady();
    };

    const onScriptError = () => {
      finish(makeError("No se pudo cargar el script de la API de YouTube."));
    };

    previousIframeCallback = window.onYouTubeIframeAPIReady;
    previousPlayerCallback = window.onYouTubePlayerAPIReady;

    script = document.querySelector(
      `script[src^="${IFRAME_API_URL}"], script[src^="http://www.youtube.com/iframe_api"], script[src^="${ALT_API_URL}"]`
    );

    createdByUs = !script;

    if (!script) {
      script = document.createElement("script");
      script.src = IFRAME_API_URL;
      script.async = true;
      script.referrerPolicy = "strict-origin-when-cross-origin";
      script.dataset.shunelManaged = "true";
    }

    window.onYouTubeIframeAPIReady = onReady;
    window.onYouTubePlayerAPIReady = onLegacyReady;

    const listenerOpts = ac ? { signal: ac.signal } : undefined;
    script.addEventListener("load", checkReady, listenerOpts);
    script.addEventListener(
      "error",
      onScriptError,
      ac ? { once: true, signal: ac.signal } : { once: true }
    );

    if (!script.isConnected) {
      (document.head || document.documentElement).appendChild(script);
    }

    pollTimer = setInterval(checkReady, 100);
    timeoutTimer = setTimeout(() => {
      finish(makeError("La API de YouTube tardó demasiado en inicializarse."));
    }, timeoutMs);

    checkReady();
  });
}

function loadYouTubeAPI(options = {}) {
  if (getYT()?.Player) {
    return Promise.resolve();
  }

  if (apiPromise) {
    return apiPromise;
  }

  const maxRetries = Math.max(
    0,
    Number.isFinite(Number(options.retries))
      ? Number(options.retries)
      : DEFAULT_API_RETRIES
  );

  const retryBaseMs =
    Number.isFinite(Number(options.retryBaseMs)) && Number(options.retryBaseMs) > 0
      ? Number(options.retryBaseMs)
      : DEFAULT_RETRY_BASE_MS;

  apiPromise = (async () => {
    let lastError = null;
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      try {
        await loadYouTubeAPIOnce(options);
        return;
      } catch (error) {
        lastError = error;
        if (
          attempt < maxRetries &&
          (typeof navigator === "undefined" || navigator.onLine !== false)
        ) {
          const jitter = Math.floor(Math.random() * 200);
          const waitMs = retryBaseMs * Math.pow(2, attempt) + jitter;
          await delayWithAbort(waitMs);
        }
      }
    }
    apiPromise = null;
    throw lastError || makeError("No se pudo cargar la API de YouTube.");
  })();

  return apiPromise;
}

export class YouTubePlayer {
  /**
   * @param {string|HTMLElement} hostId ID del contenedor DOM o elemento HTML.
   * @param {Record<string, Function>} [callbacks] Callbacks del reproductor.
   * @param {Record<string, any>} [options] Opciones avanzadas (privacyEnhanced, debug, etc.).
   */
  constructor(hostId, callbacks = {}, options = {}) {
    this.hostId = hostId;

    this.callbacks =
      callbacks && typeof callbacks === "object" ? callbacks : {};

    this.options = {
      privacyEnhanced: false,
      apiLoadTimeoutMs: DEFAULT_API_LOAD_TIMEOUT_MS,
      playerReadyTimeoutMs: DEFAULT_PLAYER_READY_TIMEOUT_MS,
      progressIntervalMs: DEFAULT_PROGRESS_INTERVAL_MS,
      stallTimeoutMs: DEFAULT_STALL_TIMEOUT_MS,
      apiRetries: DEFAULT_API_RETRIES,
      fallbackMuteOnAutoplayBlocked: true,
      pauseOnHidden: false,
      lazyInit: false,
      autoSyncMediaSession: false,
      autoUnmuteOnVolumeChange: false,
      title: "Reproductor de música de Shunel",
      language: null,
      captions: false,
      captionLanguage: null,
      disableKeyboard: false,
      debug: false,
      ...(options && typeof options === "object" ? options : {})
    };

    this.player = null;

    this.ready = false;
    this.initializing = false;
    this.destroyed = false;

    this.pendingVideoId = null;
    this.pendingMode = "play";
    this.pendingOptions = null;
    this.currentVideoId = null;

    this.lastState = YT_PLAYER_STATES.UNSTARTED;
    this.volume = clamp(
      Number.isFinite(Number(this.options.initialVolume))
        ? Number(this.options.initialVolume)
        : DEFAULT_VOLUME,
      0,
      100
    );
    this.loop = Boolean(this.options.loop);

    this.progressInterval = null;
    this.fadeFrameId = null;

    this.initPromise = null;
    this.mediaSessionEnabled = false;

    // Control del ciclo de vida y estado interno.
    this._generation = 0;
    this._readyTimer = null;
    this._stallTimer = null;
    this._initReject = null;
    this._fadeCancel = null;
    this._abortController = null;
    this._intersectionObserver = null;
    this._domObserver = null;

    this._mediaSessionHandlers = new Set();
    this._eventListeners = new Map();
    this._videoDataCache = new Map();
    this._lastError = null;
    this._mutedState = false;
    this._autoplayFallbackUsed = false;
    this._gestureUnlockAttached = false;
    this._env = detectEnvironment();

    const hostUrl = this.options.privacyEnhanced
      ? NOCOOKIE_YT_HOST
      : DEFAULT_YT_HOST;
    injectPreconnectHints(hostUrl);

    if (this.options.lazyInit && isBrowser()) {
      this._setupLazyObserver();
    }
  }

  _log(...args) {
    if (this.options.debug) {
      console.debug("[Shunel]", ...args);
    }
  }

  _resolveHostElement() {
    if (!isBrowser()) return null;
    if (typeof HTMLElement !== "undefined" && this.hostId instanceof HTMLElement) {
      return this.hostId;
    }
    if (typeof this.hostId === "string" && this.hostId.trim()) {
      return document.getElementById(this.hostId);
    }
    return null;
  }

  _setupLazyObserver() {
    if (typeof IntersectionObserver === "undefined") return;
    const host = this._resolveHostElement();
    if (!host) return;

    this._intersectionObserver = new IntersectionObserver(
      entries => {
        if (entries.some(e => e.isIntersecting)) {
          this._intersectionObserver?.disconnect();
          this._intersectionObserver = null;
          if (!this.ready && !this.initializing && !this.destroyed) {
            this.init().catch(() => {});
          }
        }
      },
      { rootMargin: "150px" }
    );

    this._intersectionObserver.observe(host);
  }

  _emit(eventName, payload) {
    callSafely(this.callbacks[eventName], payload);

    const listeners = this._eventListeners.get(eventName);
    if (!listeners || listeners.size === 0) return;

    for (const entry of [...listeners]) {
      if (entry.once) {
        listeners.delete(entry);
      }
      callSafely(entry.fn, payload);
    }
  }

  /**
   * Suscribe un listener adicional a cualquier evento del reproductor.
   * @param {string} eventName
   * @param {Function} listener
   * @returns {() => void} Función para desuscribirse.
   */
  on(eventName, listener) {
    if (typeof eventName !== "string" || typeof listener !== "function") {
      return () => {};
    }
    if (!this._eventListeners.has(eventName)) {
      this._eventListeners.set(eventName, new Set());
    }
    const entry = { fn: listener, once: false };
    this._eventListeners.get(eventName).add(entry);
    return () => this._eventListeners.get(eventName)?.delete(entry);
  }

  once(eventName, listener) {
    if (typeof eventName !== "string" || typeof listener !== "function") {
      return () => {};
    }
    if (!this._eventListeners.has(eventName)) {
      this._eventListeners.set(eventName, new Set());
    }
    const entry = { fn: listener, once: true };
    this._eventListeners.get(eventName).add(entry);
    return () => this._eventListeners.get(eventName)?.delete(entry);
  }

  off(eventName, listener) {
    const listeners = this._eventListeners.get(eventName);
    if (!listeners) return;
    for (const entry of listeners) {
      if (entry.fn === listener) {
        listeners.delete(entry);
      }
    }
  }

  _attachRuntimeListeners(generation) {
    if (!isBrowser()) return;

    this._abortController?.abort();
    const ac = typeof AbortController !== "undefined" ? new AbortController() : null;
    this._abortController = ac;
    const opts = ac ? { signal: ac.signal } : undefined;

    document.addEventListener(
      "visibilitychange",
      () => {
        if (this.destroyed || generation !== this._generation) return;

        if (document.hidden) {
          this.stopProgressTracking();
          if (this.options.pauseOnHidden && this.isPlaying()) {
            this.pause();
          }
        } else if (this.isPlaying()) {
          this.startProgressTracking();
          this._emitProgress();
          this._updateMediaSessionPosition();
        }
      },
      opts
    );

    window.addEventListener(
      "online",
      () => {
        if (this.destroyed || generation !== this._generation) return;
        this._emit("onNetworkChange", { online: true });
      },
      opts
    );

    window.addEventListener(
      "offline",
      () => {
        if (this.destroyed || generation !== this._generation) return;
        this._emit("onNetworkChange", { online: false });
      },
      opts
    );
  }

  _attachGestureUnlock(generation) {
    if (!isBrowser() || this._gestureUnlockAttached) return;
    this._gestureUnlockAttached = true;

    const ac = this._abortController;
    const unlock = () => {
      this._gestureUnlockAttached = false;
      if (this.destroyed || generation !== this._generation) return;

      if (this._autoplayFallbackUsed && this.ready && this.player) {
        this._autoplayFallbackUsed = false;
        this.unmute();
      }
    };

    const opts = ac
      ? { once: true, passive: true, signal: ac.signal }
      : { once: true, passive: true };

    window.addEventListener("pointerdown", unlock, opts);
    window.addEventListener("keydown", unlock, opts);
    window.addEventListener("touchend", unlock, opts);
  }

  async init() {
    if (this.destroyed) {
      throw makeError("El reproductor fue destruido.");
    }

    if (this.ready && this.player) {
      return this.player;
    }

    if (this.initializing && this.initPromise) {
      return this.initPromise;
    }

    this.initializing = true;
    const generation = ++this._generation;

    this.initPromise = (async () => {
      await loadYouTubeAPI({
        timeoutMs: this.options.apiLoadTimeoutMs,
        retries: this.options.apiRetries
      });

      if (this.destroyed || generation !== this._generation) {
        throw makeError("La inicialización del reproductor fue cancelada.");
      }

      const host = this._resolveHostElement();
      if (!host) {
        throw makeError(`No se encontró el contenedor: ${String(this.hostId)}`);
      }

      try {
        const rect = host.getBoundingClientRect?.();
        if (
          rect &&
          (rect.width > 0 || rect.height > 0) &&
          (rect.width < MIN_EMBED_DIMENSION_PX || rect.height < MIN_EMBED_DIMENSION_PX)
        ) {
          this._log(
            `El contenedor mide ${Math.round(rect.width)}x${Math.round(rect.height)}px; YouTube recomienda al menos ${MIN_EMBED_DIMENSION_PX}x${MIN_EMBED_DIMENSION_PX}px.`
          );
        }
      } catch {}

      this._attachRuntimeListeners(generation);

      return new Promise((resolve, reject) => {
        let settled = false;

        const finish = (error, player = null) => {
          if (settled) return;
          settled = true;

          if (this._readyTimer !== null) {
            clearTimeout(this._readyTimer);
            this._readyTimer = null;
          }

          this._initReject = null;

          if (error) {
            this.ready = false;
            this.initializing = false;
            reject(error);
          } else {
            resolve(player);
          }
        };

        const destroyBrokenPlayer = () => {
          try {
            this.player?.destroy?.();
          } catch {}
          this.player = null;
          this.ready = false;
        };

        this._initReject = error => {
          destroyBrokenPlayer();
          finish(error || makeError("La inicialización fue cancelada."));
        };

        this._readyTimer = setTimeout(() => {
          destroyBrokenPlayer();
          finish(makeError("El reproductor de YouTube no respondió a tiempo."));
        }, this.options.playerReadyTimeoutMs);

        const playerVars = {
          autoplay: 0,
          controls: 0,
          playsinline: 1,
          fs: 0,
          rel: 0,
          enablejsapi: 1,
          iv_load_policy: 3
        };

        if (this.options.disableKeyboard) {
          playerVars.disablekb = 1;
        }
        if (typeof this.options.language === "string" && this.options.language) {
          playerVars.hl = this.options.language;
        }
        if (this.options.captions) {
          playerVars.cc_load_policy = 1;
        }
        if (typeof this.options.captionLanguage === "string" && this.options.captionLanguage) {
          playerVars.cc_lang_pref = this.options.captionLanguage;
        }

        try {
          const origin = window.location?.origin;
          if (typeof origin === "string" && /^https?:\/\//.test(origin)) {
            playerVars.origin = origin;
            playerVars.widget_referrer = window.location.href;
          }
        } catch {}

        const playerConfig = {
          width: "100%",
          height: "100%",
          playerVars,
          events: {
            onReady: event => {
              if (settled || this.destroyed || generation !== this._generation) {
                try {
                  event.target?.destroy?.();
                } catch {}
                finish(makeError("El reproductor fue destruido."));
                return;
              }

              this.player = event.target;
              this.ready = true;
              this.initializing = false;

              this._configureIframe();
              this._watchIframeDetachment(generation);

              try {
                this.player.setVolume?.(this.volume);
              } catch {}

              this._emit("onReady", { player: this.player });

              const pendingId = this.pendingVideoId;
              const pendingMode = this.pendingMode;
              const pendingOpts = this.pendingOptions;

              this.pendingVideoId = null;
              this.pendingMode = "play";
              this.pendingOptions = null;

              if (pendingId) {
                if (pendingMode === "cue") {
                  this.cue(pendingId, pendingOpts);
                } else {
                  this.play(pendingId, pendingOpts);
                }
              }

              finish(null, this.player);
            },

            onStateChange: event => {
              if (this.destroyed || generation !== this._generation) return;
              this.handleState(event);
            },

            onPlaybackRateChange: event => {
              if (this.destroyed || generation !== this._generation) return;
              const rate = Number(event?.data) || 1;
              this._updateMediaSessionPosition();
              this._emit("onPlaybackRateChange", rate);
            },

            onPlaybackQualityChange: event => {
              if (this.destroyed || generation !== this._generation) return;
              this._emit("onPlaybackQualityChange", event?.data || "unknown");
            },

            onApiChange: () => {
              if (this.destroyed || generation !== this._generation) return;
              this._emit("onApiChange", {
                modules: this._getLoadedModules()
              });
            },

            onError: event => {
              if (this.destroyed || generation !== this._generation) return;

              const code = Number(event?.data);
              const message =
                ERROR_MESSAGES[code] ||
                `Error del reproductor de YouTube (${event?.data}).`;

              const payload = this._buildErrorPayload(code, message);
              this._lastError = payload;

              this._emit("onError", payload);

              if (UNPLAYABLE_ERROR_CODES.has(code)) {
                this._emit("onTrackError", payload);
              }

              if (!this.ready && !settled) {
                destroyBrokenPlayer();
                finish(makeError(message, code));
              }
            },

            onAutoplayBlocked: () => {
              if (this.destroyed || generation !== this._generation) return;

              const payload = {
                videoId: this.currentVideoId,
                isIOS: this._env.isIOS,
                isSafari: this._env.isSafari,
                message: "El navegador bloqueó la reproducción automática."
              };

              this._emit("onAutoplayBlocked", payload);

              if (
                this.options.fallbackMuteOnAutoplayBlocked &&
                this.ready &&
                this.player &&
                !this.isMuted()
              ) {
                this._autoplayFallbackUsed = true;
                this.mute();
                this.resume();
                this._attachGestureUnlock(generation);
                this._emit("onAutoplayMutedFallback", {
                  videoId: this.currentVideoId
                });
              }
            }
          }
        };

        if (this.options.privacyEnhanced) {
          playerConfig.host = NOCOOKIE_YT_HOST;
        }

        try {
          this.player = new window.YT.Player(host, playerConfig);
        } catch (error) {
          destroyBrokenPlayer();
          finish(error);
        }
      });
    })();

    try {
      return await this.initPromise;
    } catch (error) {
      if (generation === this._generation) {
        this.initializing = false;
        this.initPromise = null;
      }
      throw error;
    }
  }

  /**
   * Reconstruye el reproductor limpiamente tras un error o desmontaje.
   * @returns {Promise<any>}
   */
  async reinit() {
    const savedVideoId = this.currentVideoId || this.pendingVideoId;
    const savedVolume = this.volume;
    const savedLoop = this.loop;

    this._teardownPlayerOnly();
    this.destroyed = false;
    this.volume = savedVolume;
    this.loop = savedLoop;

    const player = await this.init();
    if (savedVideoId) {
      this.cue(savedVideoId);
    }
    return player;
  }

  _teardownPlayerOnly() {
    this.ready = false;
    this.initializing = false;
    this._generation += 1;
    this.initPromise = null;
    this._cancelFade();
    this.stopProgressTracking();
    this._clearStallTimer();
    this._abortController?.abort();
    this._abortController = null;
    this._domObserver?.disconnect();
    this._domObserver = null;

    if (this._readyTimer !== null) {
      clearTimeout(this._readyTimer);
      this._readyTimer = null;
    }

    if (this.player) {
      try {
        this.player.destroy?.();
      } catch {}
      this.player = null;
    }
    this.lastState = YT_PLAYER_STATES.UNSTARTED;
  }

  _watchIframeDetachment(generation) {
    if (typeof MutationObserver === "undefined" || !isBrowser()) return;

    let iframe;
    try {
      iframe = this.player?.getIframe?.();
    } catch {
      return;
    }
    if (!iframe?.parentNode) return;

    this._domObserver?.disconnect();
    this._domObserver = new MutationObserver(() => {
      if (this.destroyed || generation !== this._generation) return;
      if (!iframe.isConnected) {
        this.destroy();
      }
    });

    this._domObserver.observe(document.body || document.documentElement, {
      childList: true,
      subtree: true
    });
  }

  _configureIframe() {
    let iframe;
    try {
      iframe = this.player?.getIframe?.();
    } catch {
      return;
    }

    if (!iframe) return;

    try {
      const existing = (iframe.getAttribute("allow") || "")
        .split(";")
        .map(value => value.trim())
        .filter(Boolean);

      const permissions = [
        "accelerometer",
        "autoplay",
        "clipboard-write",
        "encrypted-media",
        "gyroscope",
        "picture-in-picture",
        "web-share"
      ];

      iframe.setAttribute(
        "allow",
        [...new Set([...existing, ...permissions])].join("; ")
      );

      iframe.setAttribute("allowfullscreen", "true");
      iframe.setAttribute("playsinline", "1");
      iframe.setAttribute("webkit-playsinline", "1");
      iframe.setAttribute("title", this.options.title || "Reproductor de música de Shunel");
      iframe.setAttribute("aria-label", this.options.title || "Reproductor de música de Shunel");
      iframe.setAttribute("referrerpolicy", "strict-origin-when-cross-origin");

      if (typeof this.options.tabIndex === "number") {
        iframe.setAttribute("tabindex", String(this.options.tabIndex));
      }
    } catch (error) {
      console.warn("[Shunel] No se pudo configurar el iframe:", error);
    }
  }

  loadAPI() {
    return loadYouTubeAPI({
      timeoutMs: this.options.apiLoadTimeoutMs,
      retries: this.options.apiRetries
    });
  }

  _buildErrorPayload(code, message) {
    const numericCode = Number.isFinite(code) ? code : null;
    return {
      code: numericCode,
      message,
      videoId: this.currentVideoId || this.pendingVideoId || null,
      isEmbedBlocked: numericCode === 101 || numericCode === 150,
      isOriginError: numericCode === 153,
      isRecoverable: RECOVERABLE_ERROR_CODES.has(numericCode),
      isNetworkError: typeof navigator !== "undefined" && navigator.onLine === false,
      timestamp: Date.now()
    };
  }

  _emitError(message, code = null) {
    const payload = this._buildErrorPayload(code, message);
    this._lastError = payload;

    this._emit("onError", payload);

    if (UNPLAYABLE_ERROR_CODES.has(code)) {
      this._emit("onTrackError", payload);
    }
  }

  getLastError() {
    return this._lastError;
  }

  _loadVideo(videoInput, autoplay = true, options = null) {
    const videoId = extractYouTubeVideoId(videoInput);

    if (!videoId) {
      this._emitError("El ID o URL del video no es válido.", 2);
      return false;
    }

    if (this.destroyed) return false;

    const opts = options && typeof options === "object" ? options : {};
    const startSeconds = Number.isFinite(Number(opts.startSeconds))
      ? Math.max(0, Number(opts.startSeconds))
      : undefined;
    const endSeconds = Number.isFinite(Number(opts.endSeconds))
      ? Math.max(0, Number(opts.endSeconds))
      : undefined;

    if (
      autoplay &&
      !opts.forceReload &&
      this.ready &&
      this.player &&
      this.currentVideoId === videoId &&
      startSeconds === undefined &&
      endSeconds === undefined &&
      (this.isPaused() || this.lastState === YT_PLAYER_STATES.CUED)
    ) {
      this.resume();
      return true;
    }

    this._lastError = null;
    this._autoplayFallbackUsed = false;

    if (!this.ready || !this.player) {
      this.pendingVideoId = videoId;
      this.pendingMode = autoplay ? "play" : "cue";
      this.pendingOptions = opts;

      this.init().catch(error => {
        if (this.destroyed) return;
        if (this.pendingVideoId === videoId) {
          this.pendingVideoId = null;
          this.pendingOptions = null;
        }
        console.error("[Shunel] Player error:", error);
        this._emitError(
          error?.message || "No se pudo iniciar el reproductor.",
          error?.code ?? null
        );
      });

      return true;
    }

    this.currentVideoId = videoId;
    this.pendingVideoId = null;
    this.pendingOptions = null;

    const loadParams = { videoId };
    if (startSeconds !== undefined) loadParams.startSeconds = startSeconds;
    if (endSeconds !== undefined) loadParams.endSeconds = endSeconds;

    try {
      if (autoplay) {
        this.player.loadVideoById(loadParams);
      } else {
        this.player.cueVideoById(loadParams);
      }
      return true;
    } catch (error) {
      console.error("[Shunel] No se pudo cargar el video:", error);
      this._emitError(error?.message || "No se pudo cargar el video.");
      return false;
    }
  }

  play(videoId, options = null) {
    return this._loadVideo(videoId, true, options);
  }

  cue(videoId, options = null) {
    return this._loadVideo(videoId, false, options);
  }

  loadPlaylist(playlist, index = 0, startSeconds = 0) {
    if (this.destroyed || !this.ready || !this.player) return false;
    try {
      this.player.loadPlaylist(playlist, index, startSeconds);
      return true;
    } catch (error) {
      this._emitError(error?.message || "No se pudo cargar la lista.");
      return false;
    }
  }

  nextVideo() {
    if (!this.ready || !this.player) return;
    try {
      this.player.nextVideo?.();
    } catch {}
  }

  previousVideo() {
    if (!this.ready || !this.player) return;
    try {
      this.player.previousVideo?.();
    } catch {}
  }

  playVideoAt(index) {
    if (!this.ready || !this.player || !Number.isInteger(index) || index < 0) return;
    try {
      this.player.playVideoAt?.(index);
    } catch {}
  }

  toggle() {
    if (this.destroyed) return;

    if (this.pendingVideoId && !this.ready) {
      this.pendingVideoId = null;
      this.pendingMode = "play";
      this.pendingOptions = null;
      return;
    }

    if (!this.ready || !this.player) return;

    if (this.isPlaying()) {
      this.pause();
    } else {
      this.resume();
    }
  }

  pause() {
    if (this.destroyed) return;

    if (this.pendingVideoId && !this.ready) {
      this.pendingVideoId = null;
      this.pendingMode = "play";
      this.pendingOptions = null;
    }

    if (!this.ready || !this.player) return;

    try {
      this.player.pauseVideo();
    } catch (error) {
      this._emitError(error?.message || "No se pudo pausar.");
    }
  }

  resume() {
    if (this.destroyed || !this.ready || !this.player) return;

    try {
      this.player.playVideo();
    } catch (error) {
      this._emitError(error?.message || "No se pudo reanudar.");
    }
  }

  restart() {
    if (this.destroyed || !this.ready || !this.player) return;
    this.seekTo(0);
    this.resume();
  }

  stop() {
    this.pendingVideoId = null;
    this.pendingMode = "play";
    this.pendingOptions = null;

    this.stopProgressTracking();
    this._clearStallTimer();

    if (this.destroyed || !this.ready || !this.player) return;

    try {
      this.player.stopVideo();
    } catch (error) {
      this._emitError(error?.message || "No se pudo detener.");
    }
  }

  setVolume(value) {
    if (this.destroyed) return;
    const volume = Number(value);
    if (!Number.isFinite(volume)) return;

    this._cancelFade();
    this.volume = clamp(volume, 0, 100);

    if (this.ready && this.player) {
      try {
        if (this.options.autoUnmuteOnVolumeChange && this.volume > 0 && this.isMuted()) {
          this.player.unMute();
          this._mutedState = false;
        }
        this.player.setVolume(this.volume);
        this._emit("onVolumeChange", {
          volume: this.volume,
          muted: this.isMuted()
        });
      } catch (error) {
        this._emitError(error?.message || "No se pudo cambiar el volumen.");
      }
    }
  }

  getVolume() {
    if (!this.ready || !this.player) return this.volume;
    try {
      const apiVol = Number(this.player.getVolume?.());
      return Number.isFinite(apiVol) ? clamp(apiVol, 0, 100) : this.volume;
    } catch {
      return this.volume;
    }
  }

  fadeTo(targetVolume, durationMs = 500) {
    const target = Number(targetVolume);
    const duration = Number(durationMs);

    if (this.destroyed || !Number.isFinite(target)) {
      return Promise.resolve();
    }

    const clampedTarget = clamp(target, 0, 100);

    if (
      !this.ready ||
      !this.player ||
      !Number.isFinite(duration) ||
      duration <= 0
    ) {
      this.setVolume(clampedTarget);
      return Promise.resolve();
    }

    this._cancelFade();

    const startVolume = this.volume;
    if (Math.round(startVolume) === Math.round(clampedTarget)) {
      this.setVolume(clampedTarget);
      return Promise.resolve();
    }

    const getNow = () =>
      typeof performance !== "undefined" ? performance.now() : Date.now();
    const startTime = getNow();

    return new Promise(resolve => {
      let completed = false;
      let lastApplied = Math.round(startVolume);
      let timeoutFallback = null;

      const scheduleNext = fn => {
        if (typeof document !== "undefined" && document.hidden) {
          timeoutFallback = setTimeout(() => fn(getNow()), 33);
        } else if (typeof requestAnimationFrame === "function") {
          this.fadeFrameId = requestAnimationFrame(fn);
        } else {
          timeoutFallback = setTimeout(() => fn(getNow()), 16);
        }
      };

      const finish = () => {
        if (completed) return;
        completed = true;
        if (timeoutFallback !== null) {
          clearTimeout(timeoutFallback);
          timeoutFallback = null;
        }
        if (this._fadeCancel === cancel) {
          this._fadeCancel = null;
        }
        this.fadeFrameId = null;
        resolve();
      };

      const cancel = () => {
        if (this.fadeFrameId !== null && typeof cancelAnimationFrame === "function") {
          cancelAnimationFrame(this.fadeFrameId);
          this.fadeFrameId = null;
        }
        if (timeoutFallback !== null) {
          clearTimeout(timeoutFallback);
          timeoutFallback = null;
        }
        finish();
      };

      this._fadeCancel = cancel;

      const step = now => {
        if (this.destroyed || !this.ready || !this.player) {
          finish();
          return;
        }

        const elapsed = Math.max(0, now - startTime);
        const ratio = clamp(elapsed / duration, 0, 1);
        const eased = ratio * ratio * (3 - 2 * ratio);
        const nextVolume = Math.round(
          startVolume + (clampedTarget - startVolume) * eased
        );

        if (nextVolume !== lastApplied) {
          lastApplied = nextVolume;
          this.volume = nextVolume;
          try {
            this.player.setVolume(nextVolume);
          } catch (error) {
            this._emitError(error?.message || "Falló la transición de volumen.");
            finish();
            return;
          }
        }

        if (ratio < 1) {
          scheduleNext(step);
        } else {
          this.volume = clampedTarget;
          try {
            this.player.setVolume(clampedTarget);
          } catch {}
          this._emit("onVolumeChange", {
            volume: this.volume,
            muted: this.isMuted()
          });
          finish();
        }
      };

      scheduleNext(step);
    });
  }

  _cancelFade() {
    if (typeof this._fadeCancel === "function") {
      const cancel = this._fadeCancel;
      this._fadeCancel = null;
      cancel();
      return;
    }

    if (this.fadeFrameId !== null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(this.fadeFrameId);
      this.fadeFrameId = null;
    }
  }

  mute() {
    if (this.destroyed || !this.ready || !this.player) return;

    try {
      this.player.mute();
      this._mutedState = true;
      this._emit("onVolumeChange", { volume: this.volume, muted: true });
    } catch (error) {
      this._emitError(error?.message || "No se pudo silenciar.");
    }
  }

  unmute() {
    if (this.destroyed || !this.ready || !this.player) return;

    try {
      this.player.unMute();
      this.player.setVolume(this.volume);
      this._mutedState = false;
      this._emit("onVolumeChange", { volume: this.volume, muted: false });
    } catch (error) {
      this._emitError(error?.message || "No se pudo activar el sonido.");
    }
  }

  isMuted() {
    if (!this.ready || !this.player) return this._mutedState;

    try {
      const muted = Boolean(this.player.isMuted?.());
      this._mutedState = muted;
      return muted;
    } catch {
      return this._mutedState;
    }
  }

  toggleMute() {
    if (this.destroyed || !this.ready || !this.player) {
      return false;
    }

    if (this.isMuted()) {
      this.unmute();
      return false;
    }

    this.mute();
    return true;
  }

  seekTo(seconds, allowSeekAhead = true) {
    if (this.destroyed) return;
    const time = Number(seconds);

    if (!this.ready || !this.player || !Number.isFinite(time)) {
      return;
    }

    const duration = this.getDuration();
    const target =
      duration > 0 ? clamp(time, 0, duration) : Math.max(0, time);

    try {
      this.player.seekTo(target, Boolean(allowSeekAhead));
      this._emitProgress(target, duration);
      this._updateMediaSessionPosition(target, duration);
    } catch (error) {
      this._emitError(error?.message || "No se pudo cambiar la posición.");
    }
  }

  seekRelative(deltaSeconds) {
    const delta = Number(deltaSeconds);
    if (!Number.isFinite(delta)) return;
    this.seekTo(this.getCurrentTime() + delta);
  }

  seekToPercent(percent) {
    const p = Number(percent);
    if (!Number.isFinite(p)) return;
    const duration = this.getDuration();
    if (duration <= 0) return;
    this.seekTo((clamp(p, 0, 100) / 100) * duration);
  }

  setLoop(enabled) {
    this.loop = Boolean(enabled);
  }

  setPlaybackRate(rate) {
    if (this.destroyed) return;
    const speed = Number(rate);

    if (!this.ready || !this.player || !Number.isFinite(speed) || speed <= 0) {
      return;
    }

    try {
      const available = this.getPlaybackRates();
      if (available.length && !available.some(value => Number(value) === speed)) {
        return;
      }
      this.player.setPlaybackRate?.(speed);
    } catch (error) {
      this._emitError(error?.message || "No se pudo cambiar la velocidad.");
    }
  }

  getPlaybackRate() {
    if (!this.ready || !this.player) return 1;
    try {
      const rate = Number(this.player.getPlaybackRate?.());
      return Number.isFinite(rate) && rate > 0 ? rate : 1;
    } catch {
      return 1;
    }
  }

  getPlaybackRates() {
    if (!this.ready || !this.player) {
      return [1];
    }

    try {
      const rates = this.player.getAvailablePlaybackRates?.();
      return Array.isArray(rates) && rates.length ? [...rates] : [1];
    } catch {
      return [1];
    }
  }

  getCurrentTime() {
    if (!this.ready || !this.player) {
      return 0;
    }

    try {
      const current = Math.max(0, Number(this.player.getCurrentTime?.()) || 0);
      const duration = this.getDuration();
      return duration > 0 ? Math.min(current, duration) : current;
    } catch {
      return 0;
    }
  }

  getDuration() {
    if (!this.ready || !this.player) {
      return 0;
    }

    try {
      const d = Number(this.player.getDuration?.());
      return Number.isFinite(d) && d > 0 ? d : 0;
    } catch {
      return 0;
    }
  }

  getBufferedPercent() {
    if (!this.ready || !this.player) {
      return 0;
    }

    try {
      const fraction = Number(this.player.getVideoLoadedFraction?.()) || 0;
      return clamp(fraction * 100, 0, 100);
    } catch {
      return 0;
    }
  }

  getBufferedSeconds() {
    const duration = this.getDuration();
    if (duration <= 0) return 0;
    return (this.getBufferedPercent() / 100) * duration;
  }

  getVideoData() {
    if (!this.ready || !this.player) {
      const cached = this.currentVideoId
        ? this._videoDataCache.get(this.currentVideoId)
        : null;
      return (
        cached || {
          videoId: this.currentVideoId,
          title: "",
          author: ""
        }
      );
    }

    try {
      const data = this.player.getVideoData?.() || {};
      const result = {
        videoId: data.video_id || this.currentVideoId,
        title: data.title || "",
        author: data.author || ""
      };
      if (result.videoId && result.title) {
        this._videoDataCache.set(result.videoId, result);
      }
      return result;
    } catch {
      return {
        videoId: this.currentVideoId,
        title: "",
        author: ""
      };
    }
  }

  getVideoUrl() {
    if (!this.ready || !this.player) {
      return this.currentVideoId
        ? `https://www.youtube.com/watch?v=${this.currentVideoId}`
        : "";
    }
    try {
      return this.player.getVideoUrl?.() || "";
    } catch {
      return "";
    }
  }

  getThumbnailUrl(videoId = this.currentVideoId, quality = "hqdefault") {
    const id = extractYouTubeVideoId(videoId);
    if (!id) return "";
    const allowed = new Set([
      "default",
      "mqdefault",
      "hqdefault",
      "sddefault",
      "maxresdefault"
    ]);
    const q = allowed.has(quality) ? quality : "hqdefault";
    return `https://i.ytimg.com/vi/${id}/${q}.jpg`;
  }

  getPlayerState() {
    if (!this.ready || !this.player) {
      return YT_PLAYER_STATES.UNSTARTED;
    }

    try {
      const state = this.player.getPlayerState?.();
      return typeof state === "number" ? state : YT_PLAYER_STATES.UNSTARTED;
    } catch {
      return YT_PLAYER_STATES.UNSTARTED;
    }
  }

  isReady() {
    return Boolean(this.ready && this.player && !this.destroyed);
  }

  isPlaying() {
    return this.getPlayerState() === YT_PLAYER_STATES.PLAYING;
  }

  isPaused() {
    return this.getPlayerState() === YT_PLAYER_STATES.PAUSED;
  }

  isBuffering() {
    return this.getPlayerState() === YT_PLAYER_STATES.BUFFERING;
  }

  isLive() {
    if (!this.ready || !this.player) return false;
    return this.isPlaying() && this.getDuration() === 0;
  }

  setSize(width, height) {
    if (!this.ready || !this.player) return;
    const w = Number(width);
    const h = Number(height);
    if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) return;
    try {
      this.player.setSize?.(w, h);
    } catch {}
  }

  _getLoadedModules() {
    if (!this.ready || !this.player) return [];
    try {
      const modules = this.player.getOptions?.();
      return Array.isArray(modules) ? modules : [];
    } catch {
      return [];
    }
  }

  getCaptionTracks() {
    if (!this.ready || !this.player) return [];
    try {
      const tracks = this.player.getOption?.("captions", "tracklist");
      return Array.isArray(tracks) ? tracks : [];
    } catch {
      return [];
    }
  }

  setCaptionTrack(languageCode) {
    if (!this.ready || !this.player || typeof languageCode !== "string") return false;
    try {
      this.player.loadModule?.("captions");
      this.player.setOption?.("captions", "track", { languageCode });
      return true;
    } catch {
      return false;
    }
  }

  disableCaptions() {
    if (!this.ready || !this.player) return;
    try {
      this.player.unloadModule?.("captions");
    } catch {}
  }

  getSphericalProperties() {
    if (!this.ready || !this.player) return null;
    try {
      return this.player.getSphericalProperties?.() || null;
    } catch {
      return null;
    }
  }

  setSphericalProperties(properties) {
    if (!this.ready || !this.player || !properties || typeof properties !== "object") {
      return;
    }
    try {
      this.player.setSphericalProperties?.(properties);
    } catch {}
  }

  getDiagnostics() {
    return {
      ready: this.ready,
      initializing: this.initializing,
      destroyed: this.destroyed,
      generation: this._generation,
      currentVideoId: this.currentVideoId,
      pendingVideoId: this.pendingVideoId,
      state: this.lastState,
      volume: this.volume,
      muted: this.isMuted(),
      loop: this.loop,
      playbackRate: this.getPlaybackRate(),
      mediaSessionEnabled: this.mediaSessionEnabled,
      isIOS: this._env.isIOS,
      isSafari: this._env.isSafari,
      online: typeof navigator !== "undefined" ? navigator.onLine !== false : true,
      lastError: this._lastError
    };
  }

  syncMediaSession(metadata = {}, handlers = {}) {
    if (
      typeof navigator === "undefined" ||
      !("mediaSession" in navigator)
    ) {
      return false;
    }

    const session = navigator.mediaSession;
    const safeMetadata =
      metadata && typeof metadata === "object" ? metadata : {};
    const safeHandlers =
      handlers && typeof handlers === "object" ? handlers : {};

    const data = this.getVideoData();
    const title = safeMetadata.title || data.title || "Shunel";
    const artist = safeMetadata.artist || data.author || "";
    const album = safeMetadata.album || "";

    const artwork = Array.isArray(safeMetadata.artwork)
      ? safeMetadata.artwork
      : data.videoId
        ? [
            {
              src: `https://i.ytimg.com/vi/${data.videoId}/mqdefault.jpg`,
              sizes: "320x180",
              type: "image/jpeg"
            },
            {
              src: `https://i.ytimg.com/vi/${data.videoId}/hqdefault.jpg`,
              sizes: "480x360",
              type: "image/jpeg"
            },
            {
              src: `https://i.ytimg.com/vi/${data.videoId}/sddefault.jpg`,
              sizes: "640x480",
              type: "image/jpeg"
            }
          ]
        : [];

    try {
      if (typeof MediaMetadata === "function") {
        session.metadata = new MediaMetadata({
          title,
          artist,
          album,
          artwork
        });
      }

      const actionHandlers = {
        play: () => this.resume(),
        pause: () => this.pause(),
        stop: () => this.stop(),
        seekbackward: details =>
          this.seekRelative(
            -(Number(details?.seekOffset) || DEFAULT_SEEK_OFFSET)
          ),
        seekforward: details =>
          this.seekRelative(
            Number(details?.seekOffset) || DEFAULT_SEEK_OFFSET
          ),
        seekto: details => {
          const time = Number(details?.seekTime);
          if (Number.isFinite(time)) {
            this.seekTo(time, !details?.fastSeek);
          }
        },
        previoustrack:
          typeof safeHandlers.onPrevious === "function"
            ? safeHandlers.onPrevious
            : null,
        nexttrack:
          typeof safeHandlers.onNext === "function"
            ? safeHandlers.onNext
            : null
      };

      for (const [action, handler] of Object.entries(actionHandlers)) {
        try {
          session.setActionHandler(action, handler);
          this._mediaSessionHandlers.add(action);
        } catch {}
      }

      this.mediaSessionEnabled = true;
      this._updateMediaSessionState(this.lastState);
      this._updateMediaSessionPosition();

      return true;
    } catch (error) {
      console.warn("[Shunel] MediaSession no disponible:", error);
      return false;
    }
  }

  _updateMediaSessionState(state) {
    if (
      !this.options.autoSyncMediaSession ||
      !this.mediaSessionEnabled ||
      typeof navigator === "undefined" ||
      !("mediaSession" in navigator)
    ) {
      return;
    }

    const states = getYT()?.PlayerState || YT_PLAYER_STATES;

    try {
      if (state === states.PLAYING) {
        navigator.mediaSession.playbackState = "playing";
      } else if (state === states.PAUSED) {
        navigator.mediaSession.playbackState = "paused";
      } else if (
        state === states.ENDED ||
        state === states.CUED ||
        state === states.UNSTARTED
      ) {
        navigator.mediaSession.playbackState = "none";
      }
    } catch {}
  }

  _updateMediaSessionPosition(
    currentTime = this.getCurrentTime(),
    duration = this.getDuration()
  ) {
    if (
      !this.options.autoSyncMediaSession ||
      !this.mediaSessionEnabled ||
      typeof navigator === "undefined" ||
      !("mediaSession" in navigator) ||
      typeof navigator.mediaSession.setPositionState !== "function"
    ) {
      return;
    }

    const rate = this.getPlaybackRate();
    if (!Number.isFinite(rate) || rate === 0) return;

    if (this.isLive()) {
      try {
        navigator.mediaSession.setPositionState({
          duration: Infinity,
          playbackRate: rate,
          position: 0
        });
      } catch {}
      return;
    }

    if (!Number.isFinite(duration) || duration <= 0) {
      return;
    }

    try {
      navigator.mediaSession.setPositionState({
        duration,
        playbackRate: rate,
        position: clamp(Number(currentTime) || 0, 0, duration)
      });
    } catch {}
  }

  _clearMediaSession() {
    if (
      typeof navigator === "undefined" ||
      !("mediaSession" in navigator)
    ) {
      this.mediaSessionEnabled = false;
      this._mediaSessionHandlers.clear();
      return;
    }

    for (const action of this._mediaSessionHandlers) {
      try {
        navigator.mediaSession.setActionHandler(action, null);
      } catch {}
    }

    this._mediaSessionHandlers.clear();

    try {
      navigator.mediaSession.metadata = null;
    } catch {}

    try {
      navigator.mediaSession.playbackState = "none";
    } catch {}

    this.mediaSessionEnabled = false;
  }

  _emitProgress(
    currentTime = this.getCurrentTime(),
    duration = this.getDuration()
  ) {
    const safeCurrent = Math.max(0, Number(currentTime) || 0);
    const safeDuration = Math.max(0, Number(duration) || 0);
    const progressPercent =
      safeDuration > 0
        ? clamp((safeCurrent / safeDuration) * 100, 0, 100)
        : 0;

    this._emit("onProgress", {
      currentTime: safeCurrent,
      duration: safeDuration,
      remainingTime: safeDuration > 0 ? Math.max(0, safeDuration - safeCurrent) : 0,
      progressPercent,
      bufferedPercent: this.getBufferedPercent(),
      isBuffering: this.lastState === YT_PLAYER_STATES.BUFFERING
    });
  }

  _startStallTimer() {
    this._clearStallTimer();
    const timeout = Number(this.options.stallTimeoutMs);
    if (!Number.isFinite(timeout) || timeout <= 0) return;

    this._stallTimer = setTimeout(() => {
      if (this.destroyed || this.lastState !== YT_PLAYER_STATES.BUFFERING) return;
      this._emit("onStall", {
        videoId: this.currentVideoId,
        currentTime: this.getCurrentTime(),
        bufferedPercent: this.getBufferedPercent()
      });
    }, timeout);
  }

  _clearStallTimer() {
    if (this._stallTimer !== null) {
      clearTimeout(this._stallTimer);
      this._stallTimer = null;
    }
  }

  handleState(event) {
    const state = Number(event?.data);
    this.lastState = Number.isFinite(state) ? state : YT_PLAYER_STATES.UNSTARTED;

    const states = getYT()?.PlayerState || YT_PLAYER_STATES;

    this._emit("onStateChange", this.lastState);
    this._emit("onBuffering", this.lastState === states.BUFFERING);
    this._updateMediaSessionState(this.lastState);

    if (this.lastState === states.BUFFERING) {
      this._startStallTimer();
    } else {
      this._clearStallTimer();
    }

    if (this.lastState === states.PLAYING) {
      this.startProgressTracking();

      if (this.options.autoSyncMediaSession) {
        this.syncMediaSession();
      }

      this._emit("onPlay", {
        currentTime: this.getCurrentTime(),
        duration: this.getDuration(),
        videoId: this.currentVideoId
      });
      return;
    }

    this.stopProgressTracking();

    if (this.lastState === states.PAUSED) {
      this._emit("onPause", {
        currentTime: this.getCurrentTime(),
        duration: this.getDuration()
      });
    }

    if (this.lastState === states.ENDED) {
      if (this.loop) {
        this.seekTo(0);
        this.resume();
        return;
      }

      const duration = this.getDuration();
      this._emitProgress(duration, duration);
      this._emit("onEnded");
    }
  }

  startProgressTracking() {
    if (this.progressInterval !== null || this.destroyed) {
      return;
    }

    if (typeof document !== "undefined" && document.hidden) {
      return;
    }

    const intervalMs = Math.max(
      MIN_PROGRESS_INTERVAL_MS,
      Number(this.options.progressIntervalMs) || DEFAULT_PROGRESS_INTERVAL_MS
    );

    this.progressInterval = setInterval(() => {
      if (!this.ready || !this.player || this.destroyed) {
        return;
      }

      try {
        const iframe = this.player.getIframe?.();
        if (iframe && !iframe.isConnected) {
          this.destroy();
          return;
        }
      } catch {}

      this._emitProgress();
      this._updateMediaSessionPosition();
    }, intervalMs);
  }

  stopProgressTracking() {
    if (this.progressInterval === null) {
      return;
    }

    clearInterval(this.progressInterval);
    this.progressInterval = null;
  }

  destroy() {
    if (this.destroyed) return;

    this.destroyed = true;
    this.ready = false;
    this.initializing = false;
    this._generation += 1;

    this.pendingVideoId = null;
    this.pendingMode = "play";
    this.pendingOptions = null;
    this.currentVideoId = null;
    this.initPromise = null;

    this._cancelFade();
    this.stopProgressTracking();
    this._clearStallTimer();
    this._clearMediaSession();

    this._intersectionObserver?.disconnect();
    this._intersectionObserver = null;
    this._domObserver?.disconnect();
    this._domObserver = null;

    this._abortController?.abort();
    this._abortController = null;

    if (this._readyTimer !== null) {
      clearTimeout(this._readyTimer);
      this._readyTimer = null;
    }

    if (typeof this._initReject === "function") {
      const rejectInit = this._initReject;
      this._initReject = null;
      rejectInit(makeError("El reproductor fue destruido."));
    }

    if (this.player) {
      try {
        this.player.destroy?.();
      } catch (error) {
        console.warn("[Shunel] Error al destruir el reproductor:", error);
      }
      this.player = null;
    }

    this._eventListeners.clear();
    this._videoDataCache.clear();
    this.lastState = YT_PLAYER_STATES.UNSTARTED;
  }
}