/**
 * SHUNEL — Motor de Audio en Segundo Plano (PWA)
 * Archivo para el frontend de la PWA (iOS Safari / Android Chrome / Desktop).
 *
 * Requisitos clave cubiertos:
 *  - Un único <audio> persistente (iOS revoca el permiso si creas new Audio() por pista).
 *  - Cambio síncrono de `src` en `ended` + precarga 20s antes para que no se suspenda el hilo JS.
 *  - MediaSession API completa (metadatos, playbackState, setPositionState, controles en pantalla bloqueada).
 *  - Recuperación automática ante cortes de red (`stalled` / `error`) conservando el segundo exacto.
 *  - Limpieza de <iframe> de YouTube para evitar conflictos de foco de audio.
 */

const DEFAULT_STREAM_BASE = 'https://shunel-stream-api.onrender.com';

export class ShunelBackgroundPlayer {
  /**
   * @param {Object} options
   * @param {string} [options.streamBase] URL base del API de streaming (sin slash final)
   * @param {() => Object|null} [options.getQueueNext] Devuelve el siguiente track { id, title, artist, album, artwork }
   * @param {() => Object|null} [options.getQueuePrev] Devuelve el track anterior
   * @param {(state: { playing: boolean, buffering: boolean, currentTime: number, duration: number }) => void} [options.onStateChange]
   * @param {(track: Object) => void} [options.onTrackChange]
   * @param {(error: Error) => void} [options.onError]
   */
  constructor(options = {}) {
    this.streamBase = (options.streamBase || DEFAULT_STREAM_BASE).replace(/\/+$/, '');
    this.getQueueNext = options.getQueueNext || (() => null);
    this.getQueuePrev = options.getQueuePrev || (() => null);
    this.onStateChange = options.onStateChange || (() => {});
    this.onTrackChange = options.onTrackChange || (() => {});
    this.onError = options.onError || (() => {});

    this.audio = this._ensureAudioElement();
    this.currentTrack = null;
    this.preloadedId = null;
    this.lastTime = 0;
    this.retryCount = 0;
    this.maxRetries = 3;
    this.retryTimer = null;
    this.isSwitching = false;

    this._bindAudioEvents();
    this._bindMediaSession();
  }

  _ensureAudioElement() {
    let el = document.getElementById('shunel-audio');
    if (!el) {
      el = document.createElement('audio');
      el.id = 'shunel-audio';
      el.hidden = true;
      document.body.appendChild(el);
    }
    el.setAttribute('playsinline', '');
    el.setAttribute('webkit-playsinline', '');
    el.preload = 'auto';
    return el;
  }

  /**
   * Inicia la reproducción de una pista.
   * En la primera reproducción debe llamarse dentro de un gesto directo del usuario (click/tap).
   */
  async play(track) {
    if (!track?.id) return;

    clearTimeout(this.retryTimer);
    this.currentTrack = track;
    this.preloadedId = null;
    this.retryCount = 0;
    this.lastTime = 0;

    this._killYouTubeIframes();

    // Asignación síncrona antes de await play() para preservar la sesión de audio en iOS
    this.audio.src = this._buildStreamUrl(track.id);
    this._updateMediaMetadata(track);
    this.onTrackChange(track);

    try {
      await this.audio.play();
    } catch (err) {
      this.onError(err);
    }
  }

  togglePlay() {
    if (!this.audio.src) return;
    if (this.audio.paused) {
      this.audio.play().catch((err) => this.onError(err));
    } else {
      this.audio.pause();
    }
  }

  pause() {
    this.audio.pause();
  }

  seekTo(seconds) {
    if (!Number.isFinite(this.audio.duration)) return;
    const target = Math.max(0, Math.min(Number(seconds) || 0, this.audio.duration));
    this.audio.currentTime = target;
    this.lastTime = target;
    this._syncPositionState();
    this._emitState(false);
  }

  next() {
    const nextTrack = this.getQueueNext();
    if (!nextTrack) return;
    this.isSwitching = true;
    this.play(nextTrack).finally(() => {
      this.isSwitching = false;
    });
  }

  prev() {
    if (this.audio.currentTime > 3) {
      this.seekTo(0);
      return;
    }
    const prevTrack = this.getQueuePrev();
    if (prevTrack) {
      this.isSwitching = true;
      this.play(prevTrack).finally(() => {
        this.isSwitching = false;
      });
    }
  }

  setStreamBase(url) {
    if (url) this.streamBase = url.replace(/\/+$/, '');
  }

  _buildStreamUrl(videoId, extra = '') {
    const base = `${this.streamBase}/api/stream?id=${encodeURIComponent(videoId)}`;
    return extra ? `${base}&${extra}` : base;
  }

  _bindAudioEvents() {
    this.audio.addEventListener('play', () => {
      this.retryCount = 0;
      if ('mediaSession' in navigator) {
        navigator.mediaSession.playbackState = 'playing';
      }
      this._emitState(false);
      this._syncPositionState();
    });

    this.audio.addEventListener('pause', () => {
      if (this.isSwitching) return;
      if ('mediaSession' in navigator) {
        navigator.mediaSession.playbackState = 'paused';
      }
      this._emitState(false);
      this._syncPositionState();
    });

    this.audio.addEventListener('waiting', () => {
      this._emitState(true);
    });

    this.audio.addEventListener('playing', () => {
      this.retryCount = 0;
      this._emitState(false);
      this._syncPositionState();
    });

    this.audio.addEventListener('loadedmetadata', () => {
      this._syncPositionState();
      this._emitState(false);
    });

    this.audio.addEventListener('timeupdate', () => {
      const { currentTime, duration } = this.audio;
      if (currentTime > 0) this.lastTime = currentTime;
      this._emitState(false);

      // Precarga la URL del siguiente tema 20s antes para que el cambio en segundo plano sea inmediato
      if (Number.isFinite(duration) && duration > 0 && duration - currentTime <= 20) {
        const nextTrack = this.getQueueNext();
        if (nextTrack?.id && this.preloadedId !== nextTrack.id) {
          this.preloadedId = nextTrack.id;
          fetch(`${this.streamBase}/api/resolve?id=${encodeURIComponent(nextTrack.id)}`).catch(() => {});
        }
      }
    });

    this.audio.addEventListener('ended', () => {
      this.next();
    });

    const recoverFromDrop = () => {
      if (!this.currentTrack || this.audio.paused || this.retryCount >= this.maxRetries) {
        return;
      }
      this.retryCount += 1;
      const resumeAt = this.lastTime;
      clearTimeout(this.retryTimer);

      this.retryTimer = setTimeout(() => {
        if (!this.currentTrack || this.audio.paused) return;
        this.audio.src = this._buildStreamUrl(this.currentTrack.id, `r=${this.retryCount}`);
        this.audio.addEventListener(
          'loadedmetadata',
          () => {
            if (resumeAt > 1 && Number.isFinite(this.audio.duration)) {
              this.audio.currentTime = Math.min(resumeAt, Math.max(0, this.audio.duration - 1));
            }
            this.audio.play().catch(() => {});
          },
          { once: true }
        );
      }, 1200 * this.retryCount);
    };

    this.audio.addEventListener('error', recoverFromDrop);
    this.audio.addEventListener('stalled', recoverFromDrop);
  }

  _bindMediaSession() {
    if (!('mediaSession' in navigator)) return;
    const ms = navigator.mediaSession;

    const safeHandler = (action, fn) => {
      try {
        ms.setActionHandler(action, fn);
      } catch {
        // Algunos navegadores no soportan todas las acciones (ej. seekto)
      }
    };

    safeHandler('play', () => this.audio.play().catch(() => {}));
    safeHandler('pause', () => this.audio.pause());
    safeHandler('previoustrack', () => this.prev());
    safeHandler('nexttrack', () => this.next());
    safeHandler('seekbackward', (d) => this.seekTo(this.audio.currentTime - (d?.seekOffset || 10)));
    safeHandler('seekforward', (d) => this.seekTo(this.audio.currentTime + (d?.seekOffset || 10)));
    safeHandler('seekto', (d) => {
      if (d?.seekTime != null) this.seekTo(d.seekTime);
    });
  }

  _updateMediaMetadata(track) {
    if (!('mediaSession' in navigator)) return;
    navigator.mediaSession.metadata = new MediaMetadata({
      title: track.title || 'Sin título',
      artist: track.artist || 'Shunel',
      album: track.album || '',
      artwork: track.artwork
        ? [
            { src: track.artwork, sizes: '512x512', type: 'image/jpeg' },
            { src: track.artwork, sizes: '192x192', type: 'image/jpeg' }
          ]
        : []
    });
  }

  _syncPositionState() {
    if (!('mediaSession' in navigator) || typeof navigator.mediaSession.setPositionState !== 'function') {
      return;
    }
    const { duration, currentTime, playbackRate } = this.audio;
    if (Number.isFinite(duration) && duration > 0 && currentTime >= 0 && currentTime <= duration) {
      try {
        navigator.mediaSession.setPositionState({
          duration,
          playbackRate: playbackRate || 1,
          position: currentTime
        });
      } catch {
        // Ignora errores transitorios durante cambios de pista
      }
    }
  }

  _emitState(buffering) {
    this.onStateChange({
      playing: !this.audio.paused && !this.audio.ended,
      buffering,
      currentTime: this.audio.currentTime || 0,
      duration: Number.isFinite(this.audio.duration) ? this.audio.duration : 0
    });
  }

  _killYouTubeIframes() {
    document
      .querySelectorAll('iframe[src*="youtube.com"], iframe[src*="youtu.be"]')
      .forEach((frame) => {
        frame.src = 'about:blank';
      });
  }
}

export default ShunelBackgroundPlayer;