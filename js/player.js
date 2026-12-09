/* =========================================
   SHUNEL — YOUTUBE PLAYER
   YouTube IFrame Player API · iOS compatible
========================================= */

const IFRAME_API = "https://www.youtube.com/iframe_api";

const API_LOAD_TIMEOUT_MS = 15000;
const PLAYER_READY_TIMEOUT_MS = 15000;

const UNPLAYABLE_ERROR_CODES = new Set([2, 5, 100, 101, 150]);

const ERROR_MESSAGES = {
  2: "El ID o parámetro del video no es válido.",
  5: "El reproductor HTML5 encontró un error con este contenido.",
  100: "El video fue eliminado o es privado.",
  101: "El propietario no permite reproducir este video en apps externas.",
  150: "El propietario no permite reproducir este video en apps externas."
};

let apiPromise = null;

function isValidVideoId(value) {
  return (
    typeof value === "string" &&
    /^[a-zA-Z0-9_-]{11}$/.test(value)
  );
}

function callSafely(callback, ...args) {
  if (typeof callback !== "function") return;

  try {
    callback(...args);
  } catch (error) {
    console.warn(
      "[Shunel] Error en callback del reproductor:",
      error
    );
  }
}

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

function loadYouTubeAPI() {
  if (window.YT?.Player) {
    return Promise.resolve();
  }

  if (apiPromise) return apiPromise;

  apiPromise = new Promise((resolve, reject) => {
    let settled = false;
    let pollTimer = null;
    let timeoutTimer = null;

    const previousCallback = window.onYouTubeIframeAPIReady;

    let script = document.querySelector(`script[src^="${IFRAME_API}"]`);
    const createdByUs = !script;

    if (!script) {
      script = document.createElement("script");
      script.src = IFRAME_API;
      script.async = true;
      script.dataset.shunelManaged = "true";
    }

    const cleanup = () => {
      if (pollTimer) clearInterval(pollTimer);
      if (timeoutTimer) clearTimeout(timeoutTimer);

      script?.removeEventListener("load", checkReady);
      script?.removeEventListener("error", onScriptError);

      if (window.onYouTubeIframeAPIReady === onReady) {
        window.onYouTubeIframeAPIReady = previousCallback || null;
      }
    };

    const finish = error => {
      if (settled) return;

      settled = true;
      cleanup();

      if (error) {
        if (
          !window.YT?.Player &&
          (createdByUs || script?.dataset.shunelManaged === "true") &&
          script?.parentNode
        ) {
          script.remove();
        }

        apiPromise = null;
        reject(error);
        return;
      }

      resolve();
    };

    const checkReady = () => {
      if (window.YT?.Player) {
        finish();
      }
    };

    const onReady = () => {
      try {
        previousCallback?.();
      } catch (error) {
        console.warn("[Shunel] Callback previo de YouTube:", error);
      }

      checkReady();
    };

    const onScriptError = () => {
      finish(new Error("No se pudo cargar el reproductor de YouTube."));
    };

    window.onYouTubeIframeAPIReady = onReady;

    script.addEventListener("load", checkReady);
    script.addEventListener("error", onScriptError, { once: true });

    if (!script.isConnected) {
      document.head.appendChild(script);
    }

    // Detecta si el script ya había cargado antes de registrar el callback.
    pollTimer = setInterval(checkReady, 100);

    timeoutTimer = setTimeout(() => {
      finish(new Error("La API de YouTube tardó demasiado en inicializarse."));
    }, API_LOAD_TIMEOUT_MS);

    checkReady();
  });

  return apiPromise;
}

export class YouTubePlayer {
  constructor(hostId, callbacks = {}) {
    this.hostId = hostId;
    this.callbacks = callbacks;

    this.player = null;

    this.ready = false;
    this.initializing = false;
    this.destroyed = false;

    this.pendingVideoId = null;
    this.pendingMode = "play"; // "play" | "cue"
    this.currentVideoId = null;

    this.lastState = -1;
    this.volume = 70;
    this.loop = false;

    this.progressInterval = null;
    this.fadeFrameId = null;
    this.initPromise = null;

    this.mediaSessionEnabled = false;
  }

  async init() {
    if (this.destroyed) {
      throw new Error("El reproductor fue destruido.");
    }

    if (this.ready && this.player) {
      return this.player;
    }

    if (this.initializing && this.initPromise) {
      return this.initPromise;
    }

    this.initializing = true;

    this.initPromise = (async () => {
      await loadYouTubeAPI();

      if (this.destroyed) {
        throw new Error("El reproductor fue destruido.");
      }

      const host = document.getElementById(this.hostId);

      if (!host) {
        throw new Error(`No se encontró el contenedor: ${this.hostId}`);
      }

      return new Promise((resolve, reject) => {
        let settled = false;
        let readyTimer = null;

        const destroyBrokenPlayer = () => {
          try {
            this.player?.destroy?.();
          } catch {}
          this.player = null;
          this.ready = false;
        };

        const finish = (error, player) => {
          if (settled) return;

          settled = true;

          if (readyTimer) {
            clearTimeout(readyTimer);
          }

          if (error) {
            this.initializing = false;
            reject(error);
          } else {
            resolve(player);
          }
        };

        readyTimer = setTimeout(() => {
          destroyBrokenPlayer();
          finish(new Error("El reproductor de YouTube no respondió a tiempo."));
        }, PLAYER_READY_TIMEOUT_MS);

        const playerVars = {
          autoplay: 0,
          controls: 1,
          playsinline: 1,
          fs: 1,
          rel: 0,
          modestbranding: 1,
          enablejsapi: 1
        };

        if (window.location.origin?.startsWith("http")) {
          playerVars.origin = window.location.origin;
        }

        try {
          this.player = new window.YT.Player(this.hostId, {
            width: "100%",
            height: "100%",
            playerVars,
            events: {
              onReady: event => {
                if (this.destroyed) {
                  try {
                    event.target?.destroy?.();
                  } catch {}
                  finish(new Error("El reproductor fue destruido."));
                  return;
                }

                this.player = event.target;
                this.ready = true;
                this.initializing = false;

                const iframe = this.player.getIframe?.();

                if (iframe) {
                  const existingAllow = iframe.getAttribute("allow") || "";
                  const requiredPermissions = [
                    "accelerometer",
                    "autoplay",
                    "clipboard-write",
                    "encrypted-media",
                    "gyroscope",
                    "picture-in-picture"
                  ];
                  const mergedAllow = Array.from(
                    new Set([
                      ...existingAllow
                        .split(";")
                        .map(token => token.trim())
                        .filter(Boolean),
                      ...requiredPermissions
                    ])
                  ).join("; ");

                  iframe.setAttribute("allow", mergedAllow);
                  iframe.setAttribute("allowfullscreen", "true");
                  iframe.setAttribute("title", "Reproductor de música de Shunel");
                }

                this.setVolume(this.volume);

                callSafely(this.callbacks.onReady);

                const pending = this.pendingVideoId;
                const mode = this.pendingMode;

                this.pendingVideoId = null;
                this.pendingMode = "play";

                if (pending) {
                  if (mode === "cue") {
                    this.cue(pending);
                  } else {
                    this.play(pending);
                  }
                }

                finish(null, this.player);
              },

              onStateChange: event => {
                this.handleState(event);
              },

              onError: event => {
                const code = Number(event.data);
                const message =
                  ERROR_MESSAGES[code] ||
                  `Error del reproductor de YouTube (${event.data}).`;

                const payload = {
                  code,
                  message,
                  videoId: this.currentVideoId || this.pendingVideoId || null,
                  isEmbedBlocked: code === 101 || code === 150
                };

                callSafely(this.callbacks.onError, payload);

                if (UNPLAYABLE_ERROR_CODES.has(code)) {
                  callSafely(this.callbacks.onTrackError, payload);
                }

                if (!this.ready) {
                  destroyBrokenPlayer();
                  finish(new Error(message));
                }
              }
            }
          });
        } catch (error) {
          destroyBrokenPlayer();
          finish(error);
        }
      });
    })();

    try {
      return await this.initPromise;
    } catch (error) {
      this.initializing = false;
      this.initPromise = null;
      throw error;
    }
  }

  loadAPI() {
    return loadYouTubeAPI();
  }

  _emitError(message, code = null) {
    callSafely(this.callbacks.onError, {
      code,
      message,
      videoId: this.currentVideoId || this.pendingVideoId || null,
      isEmbedBlocked: false
    });
  }

  _loadVideo(videoId, autoplay = true) {
    if (!isValidVideoId(videoId)) {
      console.warn("[Shunel] ID de video inválido:", videoId);
      return false;
    }

    if (this.destroyed) return false;

    this.currentVideoId = videoId;

    if (!this.ready || !this.player) {
      this.pendingVideoId = videoId;
      this.pendingMode = autoplay ? "play" : "cue";

      this.init().catch(error => {
        console.error("[Shunel] Player error:", error);
        this.pendingVideoId = null;
        this._emitError(error.message);
      });

      return true;
    }

    this.pendingVideoId = null;

    try {
      if (autoplay) {
        this.player.loadVideoById({ videoId });
      } else {
        this.player.cueVideoById({ videoId });
      }

      return true;
    } catch (error) {
      console.error("[Shunel] No se pudo cargar el video:", error);
      this._emitError(error.message);
      return false;
    }
  }

  play(videoId) {
    return this._loadVideo(videoId, true);
  }

  cue(videoId) {
    return this._loadVideo(videoId, false);
  }

  toggle() {
    if (this.pendingVideoId && !this.ready) {
      this.pendingVideoId = null;
      return;
    }

    if (!this.ready || !this.player) return;

    const state = this.getPlayerState();

    if (state === window.YT?.PlayerState?.PLAYING) {
      this.pause();
    } else {
      this.resume();
    }
  }

  pause() {
    this.pendingVideoId = null;

    if (!this.ready || !this.player) return;

    this.player.pauseVideo();
  }

  resume() {
    if (!this.ready || !this.player) return;

    this.player.playVideo();
  }

  stop() {
    this.pendingVideoId = null;

    if (!this.ready || !this.player) return;

    this.stopProgressTracking();
    this.player.stopVideo();
  }

  setVolume(value) {
    const volume = Number(value);

    if (!Number.isFinite(volume)) return;

    this._cancelFade();
    this.volume = clamp(volume, 0, 100);

    if (this.ready && this.player) {
      this.player.setVolume(this.volume);
    }
  }

  fadeTo(targetVolume, durationMs = 500) {
    const target = Number(targetVolume);
    if (!Number.isFinite(target)) return Promise.resolve();

    const clampedTarget = clamp(target, 0, 100);

    if (!this.ready || !this.player || durationMs <= 0) {
      this.setVolume(clampedTarget);
      return Promise.resolve();
    }

    this._cancelFade();

    const startVolume = this.volume;
    const startTime = performance.now();

    return new Promise(resolve => {
      const step = now => {
        if (this.destroyed || !this.ready || !this.player) {
          this.fadeFrameId = null;
          resolve();
          return;
        }

        const elapsed = now - startTime;
        const ratio = Math.min(1, elapsed / durationMs);
        const nextVolume = Math.round(
          startVolume + (clampedTarget - startVolume) * ratio
        );

        this.volume = nextVolume;
        this.player.setVolume(nextVolume);

        if (ratio < 1) {
          this.fadeFrameId = requestAnimationFrame(step);
        } else {
          this.fadeFrameId = null;
          resolve();
        }
      };

      this.fadeFrameId = requestAnimationFrame(step);
    });
  }

  _cancelFade() {
    if (this.fadeFrameId !== null) {
      cancelAnimationFrame(this.fadeFrameId);
      this.fadeFrameId = null;
    }
  }

  mute() {
    if (this.ready && this.player) {
      this.player.mute();
    }
  }

  unmute() {
    if (!this.ready || !this.player) return;

    this.player.unMute();
    this.player.setVolume(this.volume);
  }

  isMuted() {
    if (!this.ready || !this.player) return false;

    return Boolean(this.player.isMuted?.());
  }

  toggleMute() {
    if (!this.ready || !this.player) return false;

    if (this.isMuted()) {
      this.unmute();
      return false;
    }

    this.mute();
    return true;
  }

  seekTo(seconds) {
    const time = Number(seconds);

    if (!this.ready || !this.player || !Number.isFinite(time)) {
      return;
    }

    const duration = this.getDuration();
    const targetTime =
      duration > 0 ? clamp(time, 0, duration) : Math.max(0, time);

    this.player.seekTo(targetTime, true);
    this._emitProgress(targetTime, duration);
    this._updateMediaSessionPosition(targetTime, duration);
  }

  seekRelative(deltaSeconds) {
    const delta = Number(deltaSeconds);

    if (!Number.isFinite(delta)) return;

    this.seekTo(this.getCurrentTime() + delta);
  }

  setLoop(enabled) {
    this.loop = Boolean(enabled);
  }

  setPlaybackRate(rate) {
    const speed = Number(rate);

    if (!this.ready || !this.player || !Number.isFinite(speed)) {
      return;
    }

    this.player.setPlaybackRate?.(speed);
  }

  getPlaybackRates() {
    if (!this.ready || !this.player) return [1];

    return this.player.getAvailablePlaybackRates?.() || [1];
  }

  getCurrentTime() {
    if (!this.ready || !this.player) return 0;

    return Number(this.player.getCurrentTime?.()) || 0;
  }

  getDuration() {
    if (!this.ready || !this.player) return 0;

    return Number(this.player.getDuration?.()) || 0;
  }

  getBufferedPercent() {
    if (!this.ready || !this.player) return 0;

    const fraction = Number(this.player.getVideoLoadedFraction?.()) || 0;
    return clamp(fraction * 100, 0, 100);
  }

  getVideoData() {
    if (!this.ready || !this.player) {
      return {
        videoId: this.currentVideoId,
        title: "",
        author: ""
      };
    }

    const data = this.player.getVideoData?.() || {};

    return {
      videoId: data.video_id || this.currentVideoId,
      title: data.title || "",
      author: data.author || ""
    };
  }

  getPlayerState() {
    if (!this.ready || !this.player) return -1;

    try {
      const state = this.player.getPlayerState?.();
      return typeof state === "number" ? state : -1;
    } catch {
      return -1;
    }
  }

  syncMediaSession(metadata = {}, handlers = {}) {
    if (!("mediaSession" in navigator)) return false;

    this.mediaSessionEnabled = true;

    const data = this.getVideoData();
    const title = metadata.title || data.title || "Shunel";
    const artist = metadata.artist || data.author || "";
    const album = metadata.album || "";
    const artwork = Array.isArray(metadata.artwork)
      ? metadata.artwork
      : data.videoId
        ? [
            {
              src: `https://i.ytimg.com/vi/${data.videoId}/hqdefault.jpg`,
              sizes: "480x360",
              type: "image/jpeg"
            }
          ]
        : [];

    try {
      navigator.mediaSession.metadata = new MediaMetadata({
        title,
        artist,
        album,
        artwork
      });

      const actionHandlers = {
        play: () => this.resume(),
        pause: () => this.pause(),
        seekbackward: details =>
          this.seekRelative(-(details?.seekOffset || 10)),
        seekforward: details =>
          this.seekRelative(details?.seekOffset || 10),
        seekto: details => {
          if (typeof details?.seekTime === "number") {
            this.seekTo(details.seekTime);
          }
        },
        previoustrack: handlers.onPrevious || null,
        nexttrack: handlers.onNext || null
      };

      for (const [action, handler] of Object.entries(actionHandlers)) {
        try {
          navigator.mediaSession.setActionHandler(action, handler);
        } catch {}
      }

      this._updateMediaSessionPosition();
      return true;
    } catch (error) {
      console.warn("[Shunel] MediaSession no disponible:", error);
      return false;
    }
  }

  _updateMediaSessionState(state) {
    if (!this.mediaSessionEnabled || !("mediaSession" in navigator)) return;

    const states = window.YT?.PlayerState;
    if (!states) return;

    if (state === states.PLAYING) {
      navigator.mediaSession.playbackState = "playing";
      this._updateMediaSessionPosition();
    } else if (state === states.PAUSED) {
      navigator.mediaSession.playbackState = "paused";
      this._updateMediaSessionPosition();
    } else if (state === states.ENDED) {
      navigator.mediaSession.playbackState = "none";
    }
  }

  _updateMediaSessionPosition(
    currentTime = this.getCurrentTime(),
    duration = this.getDuration()
  ) {
    if (
      !this.mediaSessionEnabled ||
      !("mediaSession" in navigator) ||
      typeof navigator.mediaSession.setPositionState !== "function"
    ) {
      return;
    }

    if (duration <= 0) return;

    try {
      navigator.mediaSession.setPositionState({
        duration,
        playbackRate: this.player?.getPlaybackRate?.() || 1,
        position: clamp(currentTime, 0, duration)
      });
    } catch {}
  }

  _emitProgress(
    currentTime = this.getCurrentTime(),
    duration = this.getDuration()
  ) {
    callSafely(this.callbacks.onProgress, {
      currentTime,
      duration,
      progressPercent: duration > 0 ? (currentTime / duration) * 100 : 0,
      bufferedPercent: this.getBufferedPercent()
    });
  }

  handleState(event) {
    this.lastState = event.data;

    const states = window.YT?.PlayerState;
    if (!states) return;

    callSafely(this.callbacks.onStateChange, event.data);
    callSafely(this.callbacks.onBuffering, event.data === states.BUFFERING);

    this._updateMediaSessionState(event.data);

    if (event.data === states.PLAYING) {
      this.startProgressTracking();

      callSafely(this.callbacks.onPlay, {
        currentTime: this.getCurrentTime(),
        duration: this.getDuration()
      });

      return;
    }

    this.stopProgressTracking();

    if (event.data === states.PAUSED) {
      callSafely(this.callbacks.onPause, {
        currentTime: this.getCurrentTime()
      });
    }

    if (event.data === states.ENDED) {
      if (this.loop) {
        this.seekTo(0);
        this.resume();
        return;
      }

      const duration = this.getDuration();
      this._emitProgress(duration, duration);
      callSafely(this.callbacks.onEnded);
    }
  }

  startProgressTracking() {
    if (this.progressInterval) return;

    this.progressInterval = setInterval(() => {
      if (!this.ready || !this.player) return;

      const iframe = this.player.getIframe?.();
      if (iframe && !iframe.isConnected) {
        this.destroy();
        return;
      }

      this._emitProgress();
    }, 1000);
  }

  stopProgressTracking() {
    if (!this.progressInterval) return;

    clearInterval(this.progressInterval);
    this.progressInterval = null;
  }

  destroy() {
    this.destroyed = true;
    this.ready = false;
    this.initializing = false;

    this.pendingVideoId = null;
    this.currentVideoId = null;
    this.initPromise = null;

    this._cancelFade();
    this.stopProgressTracking();

    if (this.player) {
      try {
        this.player.destroy();
      } catch {}

      this.player = null;
    }

    this.lastState = -1;
  }
}