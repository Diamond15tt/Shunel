
/* =========================================
   SHUNEL — YOUTUBE PLAYER
   YouTube IFrame Player API · iOS compatible
========================================= */

const IFRAME_API = "https://www.youtube.com/iframe_api";

const API_LOAD_TIMEOUT_MS = 15000;
const PLAYER_READY_TIMEOUT_MS = 15000;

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

function loadYouTubeAPI() {
  if (window.YT?.Player) {
    return Promise.resolve();
  }

  if (apiPromise) return apiPromise;

  apiPromise = new Promise((resolve, reject) => {
    let settled = false;
    let pollTimer = null;
    let timeoutTimer = null;

    const previousCallback =
      window.onYouTubeIframeAPIReady;

    const cleanup = () => {
      if (pollTimer) clearInterval(pollTimer);
      if (timeoutTimer) clearTimeout(timeoutTimer);

      if (
        window.onYouTubeIframeAPIReady === onReady
      ) {
        window.onYouTubeIframeAPIReady =
          previousCallback || null;
      }
    };

    const finish = error => {
      if (settled) return;

      settled = true;
      cleanup();

      if (error) {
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
        console.warn(
          "[Shunel] Callback previo de YouTube:",
          error
        );
      }

      checkReady();
    };

    window.onYouTubeIframeAPIReady = onReady;

    let script = document.querySelector(
      `script[src^="${IFRAME_API}"]`
    );

    if (!script) {
      script = document.createElement("script");
      script.src = IFRAME_API;
      script.async = true;
    }

    script.addEventListener("load", checkReady);

    script.addEventListener(
      "error",
      () => {
        finish(
          new Error(
            "No se pudo cargar el reproductor de YouTube."
          )
        );
      },
      { once: true }
    );

    if (!script.isConnected) {
      document.head.appendChild(script);
    }

    // Detecta si el script ya había cargado antes
    // de registrar el callback global.
    pollTimer = setInterval(checkReady, 100);

    timeoutTimer = setTimeout(() => {
      finish(
        new Error(
          "La API de YouTube tardó demasiado en inicializarse."
        )
      );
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
    this.lastState = -1;
    this.volume = 70;

    this.progressInterval = null;
    this.initPromise = null;
  }

  async init() {
    if (this.destroyed) {
      throw new Error(
        "El reproductor fue destruido."
      );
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
        throw new Error(
          "El reproductor fue destruido."
        );
      }

      const host = document.getElementById(
        this.hostId
      );

      if (!host) {
        throw new Error(
          `No se encontró el contenedor: ${this.hostId}`
        );
      }

      return new Promise((resolve, reject) => {
        let settled = false;
        let readyTimer = null;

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
          try {
            this.player?.destroy?.();
          } catch {}

          this.player = null;
          this.ready = false;

          finish(
            new Error(
              "El reproductor de YouTube no respondió a tiempo."
            )
          );
        }, PLAYER_READY_TIMEOUT_MS);

        try {
          this.player = new window.YT.Player(
            this.hostId,
            {
              width: "100%",
              height: "100%",

              playerVars: {
                autoplay: 0,
                controls: 1,
                playsinline: 1,
                fs: 1,
                rel: 0,
                modestbranding: 1,
                enablejsapi: 1,
                origin: window.location.origin
              },

              events: {
                onReady: event => {
                  if (this.destroyed) {
                    try {
                      event.target?.destroy?.();
                    } catch {}

                    finish(
                      new Error(
                        "El reproductor fue destruido."
                      )
                    );

                    return;
                  }

                  this.player = event.target;
                  this.ready = true;
                  this.initializing = false;

                  const iframe =
                    this.player.getIframe?.();

                  if (iframe) {
                    iframe.setAttribute(
                      "allow",
                      "accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture"
                    );

                    iframe.setAttribute(
                      "allowfullscreen",
                      "true"
                    );

                    iframe.setAttribute(
                      "title",
                      "Reproductor de música de Shunel"
                    );
                  }

                  this.setVolume(this.volume);

                  callSafely(
                    this.callbacks.onReady
                  );

                  const pending =
                    this.pendingVideoId;

                  this.pendingVideoId = null;

                  if (pending) {
                    this.play(pending);
                  }

                  finish(null, this.player);
                },

                onStateChange: event => {
                  this.handleState(event);
                },

                onError: event => {
                  callSafely(
                    this.callbacks.onError,
                    event.data
                  );

                  if (!this.ready) {
                    finish(
                      new Error(
                        `YouTube no pudo inicializar el video (${event.data}).`
                      )
                    );
                  }
                }
              }
            }
          );
        } catch (error) {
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

  play(videoId) {
    if (!isValidVideoId(videoId)) {
      console.warn(
        "[Shunel] ID de video inválido:",
        videoId
      );

      return false;
    }

    if (this.destroyed) return false;

    if (!this.ready || !this.player) {
      this.pendingVideoId = videoId;

      this.init().catch(error => {
        console.error(
          "[Shunel] Player error:",
          error
        );

        callSafely(
          this.callbacks.onError,
          error.message
        );
      });

      return true;
    }

    this.pendingVideoId = null;

    try {
      this.player.loadVideoById({
        videoId,
        suggestedQuality: "default"
      });

      return true;
    } catch (error) {
      console.error(
        "[Shunel] No se pudo iniciar el video:",
        error
      );

      callSafely(
        this.callbacks.onError,
        error.message
      );

      return false;
    }
  }

  toggle() {
    if (!this.ready || !this.player) return;

    const state = this.player.getPlayerState();

    if (
      state === window.YT.PlayerState.PLAYING
    ) {
      this.pause();
    } else {
      this.resume();
    }
  }

  pause() {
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

    this.player.stopVideo();
  }

  setVolume(value) {
    const volume = Number(value);

    if (!Number.isFinite(volume)) return;

    this.volume = Math.max(
      0,
      Math.min(100, volume)
    );

    if (this.ready && this.player) {
      this.player.setVolume(this.volume);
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

  seekTo(seconds) {
    const time = Number(seconds);

    if (
      !this.ready ||
      !this.player ||
      !Number.isFinite(time)
    ) {
      return;
    }

    this.player.seekTo(
      Math.max(0, time),
      true
    );
  }

  getCurrentTime() {
    if (!this.ready || !this.player) return 0;

    return Number(
      this.player.getCurrentTime()
    ) || 0;
  }

  getDuration() {
    if (!this.ready || !this.player) return 0;

    return Number(
      this.player.getDuration()
    ) || 0;
  }

  getPlayerState() {
    if (!this.ready || !this.player) return -1;

    return this.player.getPlayerState();
  }

  handleState(event) {
    this.lastState = event.data;

    const states = window.YT?.PlayerState;

    if (!states) return;

    callSafely(
      this.callbacks.onStateChange,
      event.data
    );

    if (event.data === states.PLAYING) {
      this.startProgressTracking();

      callSafely(
        this.callbacks.onPlay,
        {
          currentTime: this.getCurrentTime(),
          duration: this.getDuration()
        }
      );

      return;
    }

    this.stopProgressTracking();

    if (event.data === states.PAUSED) {
      callSafely(
        this.callbacks.onPause,
        {
          currentTime: this.getCurrentTime()
        }
      );
    }

    if (event.data === states.ENDED) {
      callSafely(this.callbacks.onEnded);
    }
  }

  startProgressTracking() {
    if (this.progressInterval) return;

    this.progressInterval = setInterval(() => {
      if (!this.ready || !this.player) return;

      const currentTime = this.getCurrentTime();
      const duration = this.getDuration();

      callSafely(
        this.callbacks.onProgress,
        {
          currentTime,
          duration,
          progressPercent:
            duration > 0
              ? (currentTime / duration) * 100
              : 0
        }
      );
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
    this.initPromise = null;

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
