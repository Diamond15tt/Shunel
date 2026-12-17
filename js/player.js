// Reproductor de música de YouTube para Shunel — versión corregida y probada.

export const DEFAULT_API_LOAD_TIMEOUT_MS = 10000;
export const DEFAULT_PLAYER_READY_TIMEOUT_MS = 12000;
export const DEFAULT_PROGRESS_INTERVAL_MS = 250;
export const DEFAULT_STALL_TIMEOUT_MS = 10000;
export const DEFAULT_API_RETRIES = 2;
export const DEFAULT_VOLUME = 70;
export const DEFAULT_SEEK_OFFSET = 10;

export const MIN_EMBED_DIMENSION_PX = 200;
export const MIN_PROGRESS_INTERVAL_MS = 100;

export const DEFAULT_YT_HOST = "https://www.youtube.com";
export const NOCOOKIE_YT_HOST = "https://www.youtube-nocookie.com";
const YT_IFRAME_API_SRC = "https://www.youtube.com/iframe_api";

export const YT_PLAYER_STATES = Object.freeze({
  UNSTARTED: -1,
  ENDED: 0,
  PLAYING: 1,
  PAUSED: 2,
  BUFFERING: 3,
  CUED: 5
});

export const ERROR_MESSAGES = Object.freeze({
  2: "El parámetro o ID del video de YouTube no es válido.",
  5: "Error de reproducción HTML5 en el reproductor de YouTube.",
  100: "El video no existe, fue eliminado o es privado.",
  101: "El propietario no permite reproducir este video incrustado.",
  150: "El propietario no permite reproducir este video incrustado.",
  153: "Error de configuración de origen/referrer del reproductor de YouTube."
});

export const UNPLAYABLE_ERROR_CODES = new Set([100, 101, 150]);
export const RECOVERABLE_ERROR_CODES = new Set([2, 5]);

// ---------------------------------------------------------------------------
// Helpers internos
// ---------------------------------------------------------------------------

export function isBrowser() {
  return typeof window !== "undefined" && typeof document !== "undefined";
}

export function clamp(value, min, max) {
  return Math.min(Math.max(value, min), max);
}

/**
 * Convierte a número finito rechazando null, undefined, "", espacios y booleanos.
 * Evita que Number(null) o Number("") se evalúen como 0.
 * @param {unknown} value
 * @returns {number|null}
 */
export function toFiniteNumber(value) {
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : null;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return null;
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

export function callSafely(fn, payload) {
  if (typeof fn !== "function") return;
  try {
    fn(payload);
  } catch (error) {
    console.warn("[Shunel] Error en callback:", error);
  }
}

export function makeError(message, code = null) {
  const err = new Error(message);
  if (code !== null && Number.isFinite(code)) {
    err.code = code;
  }
  return err;
}

export function getYT() {
  return isBrowser() ? window.YT || null : null;
}

export function detectEnvironment() {
  if (typeof navigator === "undefined") {
    return { isIOS: false, isSafari: false };
  }
  const ua = navigator.userAgent || "";
  const isIOS =
    /iPad|iPhone|iPod/i.test(ua) ||
    (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
  const isSafari = /^((?!chrome|android).)*safari/i.test(ua);
  return { isIOS, isSafari };
}

export function injectPreconnectHints(hostUrl) {
  if (!isBrowser() || !document.head || typeof hostUrl !== "string") return;
  const origins = [...new Set([hostUrl, "https://i.ytimg.com"])];

  for (const href of origins) {
    if (document.head.querySelector(`link[rel="preconnect"][href="${href}"]`)) {
      continue;
    }
    try {
      const link = document.createElement("link");
      link.rel = "preconnect";
      link.href = href;
      link.crossOrigin = "anonymous";
      document.head.appendChild(link);
    } catch {}
  }
}

/**
 * Extrae el ID de 11 caracteres de una URL o ID directo de YouTube.
 * @param {unknown} input
 * @returns {string|null}
 */
export function extractYouTubeVideoId(input) {
  if (typeof input !== "string") return null;
  const trimmed = input.trim();
  if (!trimmed) return null;
  if (/^[a-zA-Z0-9_-]{11}$/.test(trimmed)) return trimmed;

  try {
    const url = new URL(trimmed);
    const host = url.hostname.replace(/^www\./, "");

    if (host === "youtu.be") {
      const id = url.pathname.split("/").filter(Boolean)[0];
      return id && /^[a-zA-Z0-9_-]{11}$/.test(id) ? id : null;
    }

    if (host.endsWith("youtube.com") || host.endsWith("youtube-nocookie.com")) {
      const v = url.searchParams.get("v");
      if (v && /^[a-zA-Z0-9_-]{11}$/.test(v)) return v;

      const segments = url.pathname.split("/").filter(Boolean);
      const markerIdx = segments.findIndex(seg =>
        ["embed", "shorts", "live", "v"].includes(seg)
      );
      if (markerIdx !== -1 && segments[markerIdx + 1]) {
        const candidate = segments[markerIdx + 1];
        return /^[a-zA-Z0-9_-]{11}$/.test(candidate) ? candidate : null;
      }
    }
  } catch {
    return null;
  }

  return null;
}

let ytApiPromise = null;

/**
 * Carga la YouTube IFrame API una sola vez con timeout y reintentos.
 * @param {{ timeoutMs?: number, retries?: number }} [options]
 * @returns {Promise<any>}
 */
export function loadYouTubeAPI({
  timeoutMs = DEFAULT_API_LOAD_TIMEOUT_MS,
  retries = DEFAULT_API_RETRIES
} = {}) {
  if (!isBrowser()) {
    return Promise.reject(makeError("YouTube IFrame API requiere un navegador."));
  }

  if (window.YT?.Player) {
    return Promise.resolve(window.YT);
  }

  if (ytApiPromise) {
    return ytApiPromise;
  }

  const safeTimeout = Math.max(1000, toFiniteNumber(timeoutMs) ?? DEFAULT_API_LOAD_TIMEOUT_MS);
  const maxRetries = Math.max(0, Math.floor(toFiniteNumber(retries) ?? DEFAULT_API_RETRIES));

  const attemptLoad = attempt =>
    new Promise((resolve, reject) => {
      if (window.YT?.Player) {
        resolve(window.YT);
        return;
      }

      let settled = false;
      const previousCallback = window.onYouTubeIframeAPIReady;

      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        if (attempt < maxRetries) {
          attemptLoad(attempt + 1).then(resolve, reject);
        } else {
          reject(makeError("Tiempo de espera agotado al cargar la API de YouTube."));
        }
      }, safeTimeout);

      window.onYouTubeIframeAPIReady = () => {
        if (typeof previousCallback === "function") {
          callSafely(previousCallback);
        }
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (window.YT?.Player) {
          resolve(window.YT);
        } else {
          reject(makeError("La API de YouTube se cargó sin YT.Player."));
        }
      };

      const existing = document.querySelector(`script[src="${YT_IFRAME_API_SRC}"]`);
      if (existing && attempt === 0) {
        return;
      }

      const script = document.createElement("script");
      script.src = YT_IFRAME_API_SRC;
      script.async = true;
      script.onerror = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        script.remove?.();
        if (attempt < maxRetries) {
          attemptLoad(attempt + 1).then(resolve, reject);
        } else {
          reject(makeError("No se pudo cargar la API de YouTube."));
        }
      };

      (document.head || document.documentElement).appendChild(script);
    });

  ytApiPromise = attemptLoad(0).catch(error => {
    ytApiPromise = null;
    throw error;
  });

  return ytApiPromise;
}

// ---------------------------------------------------------------------------
// Clase principal
// ---------------------------------------------------------------------------

export class ShunelYouTubePlayer {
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

    this.lastState = this._getStates().UNSTARTED;

    const initialVol = toFiniteNumber(this.options.initialVolume);
    this.volume = clamp(initialVol !== null ? initialVol : DEFAULT_VOLUME, 0, 100);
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
    this._reinitPromise = null;
    this._fadeCancel = null;
    this._runtimeCleanup = [];
    this._gestureCleanup = null;
    this._abortController = null;
    this._intersectionObserver = null;
    this._domObserver = null;

    this._mediaSessionHandlers = new Set();
    this._mediaSessionConfig = { metadata: {}, handlers: {} };
    this._eventListeners = new Map();
    this._videoDataCache = new Map();
    this._lastError = null;
    this._mutedState = false;
    this._autoplayFallbackUsed = false;
    this._gestureUnlockAttached = false;
    this._env = detectEnvironment();

    if (isBrowser()) {
      const hostUrl = this.options.privacyEnhanced
        ? NOCOOKIE_YT_HOST
        : DEFAULT_YT_HOST;
      injectPreconnectHints(hostUrl);

      if (this.options.lazyInit) {
        this._setupLazyObserver();
      }
    }
  }

  _getStates() {
    return getYT()?.PlayerState || YT_PLAYER_STATES;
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
    if (this.destroyed || typeof eventName !== "string" || typeof listener !== "function") {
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
    if (this.destroyed || typeof eventName !== "string" || typeof listener !== "function") {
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

  _cleanupRuntimeListeners() {
    this._abortController?.abort();
    this._abortController = null;
    for (const cleanup of this._runtimeCleanup) {
      try {
        cleanup();
      } catch {}
    }
    this._runtimeCleanup = [];
    this._cleanupGestureUnlock();
  }

  _attachRuntimeListeners(generation) {
    if (!isBrowser()) return;

    this._cleanupRuntimeListeners();

    const ac = typeof AbortController !== "undefined" ? new AbortController() : null;
    this._abortController = ac;
    const opts = ac ? { signal: ac.signal } : undefined;

    const add = (target, type, handler) => {
      target.addEventListener(type, handler, opts);
      if (!ac) {
        this._runtimeCleanup.push(() => target.removeEventListener(type, handler));
      }
    };

    add(document, "visibilitychange", () => {
      if (this.destroyed || generation !== this._generation) return;

      if (document.hidden) {
        this.stopProgressTracking();
        this._clearStallTimer();
        if (this.options.pauseOnHidden && this.isPlaying()) {
          this.pause();
        }
      } else if (this.isPlaying()) {
        this.startProgressTracking();
        this._emitProgress();
        this._updateMediaSessionPosition();
      } else if (this.isBuffering()) {
        this._startStallTimer();
      }
    });

    add(window, "online", () => {
      if (this.destroyed || generation !== this._generation) return;
      this._emit("onNetworkChange", { online: true });
    });

    add(window, "offline", () => {
      if (this.destroyed || generation !== this._generation) return;
      this._emit("onNetworkChange", { online: false });
    });
  }

  _cleanupGestureUnlock() {
    if (typeof this._gestureCleanup === "function") {
      const cleanup = this._gestureCleanup;
      this._gestureCleanup = null;
      cleanup();
    }
    this._gestureUnlockAttached = false;
  }

  _attachGestureUnlock(generation) {
    if (!isBrowser() || this._gestureUnlockAttached) return;
    this._gestureUnlockAttached = true;

    const events = ["pointerdown", "keydown", "touchend"];
    const opts = { passive: true };

    const cleanup = () => {
      for (const evt of events) {
        try {
          window.removeEventListener(evt, unlock, opts);
        } catch {}
      }
      this._gestureUnlockAttached = false;
      if (this._gestureCleanup === cleanup) {
        this._gestureCleanup = null;
      }
    };

    const unlock = () => {
      cleanup();
      if (this.destroyed || generation !== this._generation) return;

      if (this._autoplayFallbackUsed && this.ready && this.player) {
        this._autoplayFallbackUsed = false;
        this.unmute();
      }
    };

    this._gestureCleanup = cleanup;
    for (const evt of events) {
      window.addEventListener(evt, unlock, opts);
    }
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

        const clearReadyTimer = () => {
          if (this._readyTimer !== null) {
            clearTimeout(this._readyTimer);
            this._readyTimer = null;
          }
        };

        const finish = (error, player = null) => {
          if (settled) return;
          settled = true;
          clearReadyTimer();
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

              clearReadyTimer();
              this.player = event.target;
              this.ready = true;
              this.initializing = false;

              this._configureIframe();
              this._watchIframeDetachment(generation);

              try {
                this.player.setVolume?.(this.volume);
              } catch {}

              const pendingId = this.pendingVideoId;
              const pendingMode = this.pendingMode;
              const pendingOpts = this.pendingOptions;

              this.pendingVideoId = null;
              this.pendingMode = "play";
              this.pendingOptions = null;

              finish(null, this.player);

              this._emit("onReady", { player: this.player });

              if (!this.destroyed && generation === this._generation && pendingId) {
                if (pendingMode === "cue") {
                  this.cue(pendingId, pendingOpts);
                } else {
                  this.play(pendingId, pendingOpts);
                }
              }
            },

            onStateChange: event => {
              if (this.destroyed || generation !== this._generation) return;
              this.handleState(event);
            },

            onPlaybackRateChange: event => {
              if (this.destroyed || generation !== this._generation) return;
              const parsed = toFiniteNumber(event?.data);
              const rate = parsed !== null && parsed > 0 ? parsed : 1;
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

              const code = toFiniteNumber(event?.data);
              const message =
                (code !== null && ERROR_MESSAGES[code]) ||
                `Error del reproductor de YouTube (${event?.data}).`;

              const payload = this._buildErrorPayload(code, message);
              this._lastError = payload;

              this._emit("onError", payload);

              if (code !== null && UNPLAYABLE_ERROR_CODES.has(code)) {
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
   * Protege contra llamadas concurrentes a reinit().
   * @returns {Promise<any>}
   */
  reinit() {
    if (this._reinitPromise) {
      return this._reinitPromise;
    }

    const savedVideoId = this.currentVideoId || this.pendingVideoId;
    const savedMode = this.currentVideoId ? "cue" : this.pendingMode;
    const savedOpts = this.currentVideoId ? null : this.pendingOptions;
    const savedVolume = this.volume;
    const savedLoop = this.loop;

    const promise = (async () => {
      try {
        this._teardownPlayerOnly();
        this.destroyed = false;
        this.volume = savedVolume;
        this.loop = savedLoop;
        this._lastError = null;

        const player = await this.init();
        if (savedVideoId) {
          if (savedMode === "play") {
            this.play(savedVideoId, savedOpts);
          } else {
            this.cue(savedVideoId, savedOpts);
          }
        }
        return player;
      } finally {
        if (this._reinitPromise === promise) {
          this._reinitPromise = null;
        }
      }
    })();

    this._reinitPromise = promise;
    return promise;
  }

  _teardownPlayerOnly() {
    this.ready = false;
    this.initializing = false;
    this._generation += 1;
    this.initPromise = null;
    this.pendingVideoId = null;
    this.pendingMode = "play";
    this.pendingOptions = null;
    this._autoplayFallbackUsed = false;

    this._cancelFade();
    this.stopProgressTracking();
    this._clearStallTimer();
    this._cleanupRuntimeListeners();

    this._domObserver?.disconnect();
    this._domObserver = null;

    if (this._readyTimer !== null) {
      clearTimeout(this._readyTimer);
      this._readyTimer = null;
    }

    if (typeof this._initReject === "function") {
      const rejectInit = this._initReject;
      this._initReject = null;
      rejectInit(makeError("La inicialización fue cancelada por reinit."));
    }

    if (this.player) {
      try {
        this.player.destroy?.();
      } catch {}
      this.player = null;
    }
    this.lastState = this._getStates().UNSTARTED;
  }

  _watchIframeDetachment(generation) {
    if (typeof MutationObserver === "undefined" || !isBrowser()) return;

    let iframe;
    try {
      iframe = this.player?.getIframe?.();
    } catch {
      return;
    }
    if (!iframe) return;

    if (!iframe.isConnected) {
      this.destroy();
      return;
    }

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
    const numericCode = toFiniteNumber(code);
    return {
      code: numericCode,
      message,
      videoId: this.currentVideoId || this.pendingVideoId || null,
      isEmbedBlocked: numericCode === 101 || numericCode === 150,
      isOriginError: numericCode === 153,
      isRecoverable: numericCode !== null && RECOVERABLE_ERROR_CODES.has(numericCode),
      isNetworkError: typeof navigator !== "undefined" && navigator.onLine === false,
      timestamp: Date.now()
    };
  }

  _emitError(message, code = null) {
    const numericCode = toFiniteNumber(code);
    const payload = this._buildErrorPayload(numericCode, message);
    this._lastError = payload;

    this._emit("onError", payload);

    if (numericCode !== null && UNPLAYABLE_ERROR_CODES.has(numericCode)) {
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
    const parsedStart = toFiniteNumber(opts.startSeconds);
    const parsedEnd = toFiniteNumber(opts.endSeconds);
    const startSeconds = parsedStart !== null ? Math.max(0, parsedStart) : undefined;
    const endSeconds = parsedEnd !== null ? Math.max(0, parsedEnd) : undefined;

    if (
      autoplay &&
      !opts.forceReload &&
      this.ready &&
      this.player &&
      this.currentVideoId === videoId &&
      startSeconds === undefined &&
      endSeconds === undefined &&
      (this.isPaused() || this.lastState === this._getStates().CUED)
    ) {
      this.resume();
      return true;
    }

    this._lastError = null;
    this._autoplayFallbackUsed = false;
    this._cleanupGestureUnlock();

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
      this.currentVideoId = null;
      this.pendingVideoId = null;
      this.pendingOptions = null;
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
      if (this.pendingMode === "cue") {
        this.pendingMode = "play";
      } else {
        this.pendingVideoId = null;
        this.pendingMode = "play";
        this.pendingOptions = null;
      }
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
    const volume = toFiniteNumber(value);
    if (volume === null) return;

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
    } else {
      this._emit("onVolumeChange", {
        volume: this.volume,
        muted: this._mutedState
      });
    }
  }

  getVolume() {
    if (!this.ready || !this.player) return this.volume;
    try {
      const apiVol = toFiniteNumber(this.player.getVolume?.());
      return apiVol !== null ? clamp(apiVol, 0, 100) : this.volume;
    } catch {
      return this.volume;
    }
  }

  fadeTo(targetVolume, durationMs = 500) {
    const target = toFiniteNumber(targetVolume);
    const duration = toFiniteNumber(durationMs);

    if (this.destroyed || target === null) {
      return Promise.resolve();
    }

    const clampedTarget = clamp(target, 0, 100);

    if (!this.ready || !this.player || duration === null || duration <= 0) {
      this.setVolume(clampedTarget);
      return Promise.resolve();
    }

    this._cancelFade();

    const startVolume = this.getVolume();
    if (Math.round(startVolume) === Math.round(clampedTarget)) {
      this.setVolume(clampedTarget);
      return Promise.resolve();
    }

    if (this.options.autoUnmuteOnVolumeChange && clampedTarget > 0 && this.isMuted()) {
      try {
        this.player.unMute();
        this._mutedState = false;
      } catch {}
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
    if (this.destroyed || !this.ready || !this.player) return false;

    if (this.isMuted()) {
      this.unmute();
      return false;
    }

    this.mute();
    return true;
  }

  seekTo(seconds, allowSeekAhead = true) {
    if (this.destroyed) return;
    const time = toFiniteNumber(seconds);

    if (!this.ready || !this.player || time === null) return;

    const duration = this.getDuration();
    const target = duration > 0 ? clamp(time, 0, duration) : Math.max(0, time);

    try {
      this.player.seekTo(target, Boolean(allowSeekAhead));
      this._emitProgress(target, duration);
      this._updateMediaSessionPosition(target, duration);
    } catch (error) {
      this._emitError(error?.message || "No se pudo cambiar la posición.");
    }
  }

  seekRelative(deltaSeconds) {
    const delta = toFiniteNumber(deltaSeconds);
    if (delta === null) return;
    this.seekTo(this.getCurrentTime() + delta);
  }

  seekToPercent(percent) {
    const p = toFiniteNumber(percent);
    if (p === null) return;
    const duration = this.getDuration();
    if (duration <= 0) return;
    this.seekTo((clamp(p, 0, 100) / 100) * duration);
  }

  setLoop(enabled) {
    this.loop = Boolean(enabled);
  }

  setPlaybackRate(rate) {
    if (this.destroyed) return;
    const speed = toFiniteNumber(rate);

    if (!this.ready || !this.player || speed === null || speed <= 0) return;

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
      const rate = toFiniteNumber(this.player.getPlaybackRate?.());
      return rate !== null && rate > 0 ? rate : 1;
    } catch {
      return 1;
    }
  }

  getPlaybackRates() {
    if (!this.ready || !this.player) return [1];

    try {
      const rates = this.player.getAvailablePlaybackRates?.();
      return Array.isArray(rates) && rates.length ? [...rates] : [1];
    } catch {
      return [1];
    }
  }

  getCurrentTime() {
    if (!this.ready || !this.player) return 0;

    try {
      const current = Math.max(0, toFiniteNumber(this.player.getCurrentTime?.()) ?? 0);
      const duration = this.getDuration();
      return duration > 0 ? Math.min(current, duration) : current;
    } catch {
      return 0;
    }
  }

  getDuration() {
    if (!this.ready || !this.player) return 0;

    try {
      const d = toFiniteNumber(this.player.getDuration?.());
      return d !== null && d > 0 ? d : 0;
    } catch {
      return 0;
    }
  }

  getBufferedPercent() {
    if (!this.ready || !this.player) return 0;

    try {
      const fraction = toFiniteNumber(this.player.getVideoLoadedFraction?.()) ?? 0;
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
      return cached || { videoId: this.currentVideoId, title: "", author: "" };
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
      return { videoId: this.currentVideoId, title: "", author: "" };
    }
  }

  getVideoUrl() {
    if (!this.ready || !this.player) {
      return this.currentVideoId
        ? `https://www.youtube.com/watch?v=${encodeURIComponent(this.currentVideoId)}`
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
    const states = this._getStates();
    if (!this.ready || !this.player) return states.UNSTARTED;

    try {
      const state = this.player.getPlayerState?.();
      return typeof state === "number" ? state : states.UNSTARTED;
    } catch {
      return states.UNSTARTED;
    }
  }

  isReady() {
    return Boolean(this.ready && this.player && !this.destroyed);
  }

  isPlaying() {
    return this.getPlayerState() === this._getStates().PLAYING;
  }

  isPaused() {
    return this.getPlayerState() === this._getStates().PAUSED;
  }

  isBuffering() {
    return this.getPlayerState() === this._getStates().BUFFERING;
  }

  isLive() {
    if (!this.ready || !this.player) return false;
    return this.isPlaying() && this.getDuration() === 0;
  }

  setSize(width, height) {
    if (!this.ready || !this.player) return;
    const w = toFiniteNumber(width);
    const h = toFiniteNumber(height);
    if (w === null || h === null || w <= 0 || h <= 0) return;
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

  syncMediaSession(metadata = null, handlers = null) {
    if (typeof navigator === "undefined" || !("mediaSession" in navigator)) {
      return false;
    }

    if (metadata && typeof metadata === "object") {
      this._mediaSessionConfig.metadata = {
        ...this._mediaSessionConfig.metadata,
        ...metadata
      };
    }
    if (handlers && typeof handlers === "object") {
      this._mediaSessionConfig.handlers = {
        ...this._mediaSessionConfig.handlers,
        ...handlers
      };
    }

    const session = navigator.mediaSession;
    const savedMetadata = this._mediaSessionConfig.metadata;
    const savedHandlers = this._mediaSessionConfig.handlers;

    const data = this.getVideoData();
    const title = savedMetadata.title || data.title || "Shunel";
    const artist = savedMetadata.artist || data.author || "";
    const album = savedMetadata.album || "";

    const artwork = Array.isArray(savedMetadata.artwork)
      ? savedMetadata.artwork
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
        session.metadata = new MediaMetadata({ title, artist, album, artwork });
      }

      const actionHandlers = {
        play: () => this.resume(),
        pause: () => this.pause(),
        stop: () => this.stop(),
        seekbackward: details =>
          this.seekRelative(-(toFiniteNumber(details?.seekOffset) || DEFAULT_SEEK_OFFSET)),
        seekforward: details =>
          this.seekRelative(toFiniteNumber(details?.seekOffset) || DEFAULT_SEEK_OFFSET),
        seekto: details => {
          const time = toFiniteNumber(details?.seekTime);
          if (time !== null) {
            this.seekTo(time, !details?.fastSeek);
          }
        },
        previoustrack:
          typeof savedHandlers.onPrevious === "function"
            ? savedHandlers.onPrevious
            : null,
        nexttrack:
          typeof savedHandlers.onNext === "function"
            ? savedHandlers.onNext
            : null
      };

      for (const [action, handler] of Object.entries(actionHandlers)) {
        try {
          session.setActionHandler(action, handler);
          if (handler) {
            this._mediaSessionHandlers.add(action);
          } else {
            this._mediaSessionHandlers.delete(action);
          }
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

    const states = this._getStates();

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
        navigator.mediaSession.setPositionState();
      } catch {}
      return;
    }

    if (!Number.isFinite(duration) || duration <= 0) return;

    try {
      navigator.mediaSession.setPositionState({
        duration,
        playbackRate: rate,
        position: clamp(toFiniteNumber(currentTime) ?? 0, 0, duration)
      });
    } catch {}
  }

  _clearMediaSession() {
    this._mediaSessionConfig = { metadata: {}, handlers: {} };

    if (typeof navigator === "undefined" || !("mediaSession" in navigator)) {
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
    const safeCurrent = Math.max(0, toFiniteNumber(currentTime) ?? 0);
    const safeDuration = Math.max(0, toFiniteNumber(duration) ?? 0);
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
      isBuffering: this.lastState === this._getStates().BUFFERING
    });
  }

  _startStallTimer() {
    this._clearStallTimer();
    const timeout = toFiniteNumber(this.options.stallTimeoutMs);
    if (timeout === null || timeout <= 0) return;

    this._stallTimer = setTimeout(() => {
      if (this.destroyed || this.lastState !== this._getStates().BUFFERING) return;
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
    const states = this._getStates();
    const parsedState = toFiniteNumber(event?.data);
    this.lastState = parsedState !== null ? parsedState : states.UNSTARTED;

    if (this.lastState === states.PLAYING || this.lastState === states.CUED) {
      const data = this.getVideoData();
      if (data.videoId) {
        this.currentVideoId = data.videoId;
      }
    }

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
    if (this.progressInterval !== null || this.destroyed) return;
    if (typeof document !== "undefined" && document.hidden) return;

    const configured = toFiniteNumber(this.options.progressIntervalMs);
    const intervalMs = Math.max(
      MIN_PROGRESS_INTERVAL_MS,
      configured !== null ? configured : DEFAULT_PROGRESS_INTERVAL_MS
    );

    this.progressInterval = setInterval(() => {
      if (!this.ready || !this.player || this.destroyed) return;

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
    if (this.progressInterval === null) return;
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
    this._autoplayFallbackUsed = false;
    this._lastError = null;
    this._mutedState = false;

    this._cancelFade();
    this.stopProgressTracking();
    this._clearStallTimer();
    this._clearMediaSession();
    this._cleanupRuntimeListeners();

    this._intersectionObserver?.disconnect();
    this._intersectionObserver = null;
    this._domObserver?.disconnect();
    this._domObserver = null;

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
    this.lastState = this._getStates().UNSTARTED;
  }
}

export { ShunelYouTubePlayer as YouTubePlayer };
export default ShunelYouTubePlayer;