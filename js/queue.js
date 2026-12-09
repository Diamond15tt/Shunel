import { Storage } from "./storage.js";

/* =========================================================================
   SHUNEL — QUEUE MANAGER 4.0 (ULTRA ENGINE)
   Smart Queue · Priority Up-Next · Undo/Redo · Artist-Spread Shuffle
   Batch Transactions · Search & Sort · Analytics · JSON Export/Import
   100% compatible con QueueManager 3.0 sin tocar otros archivos.
   ========================================================================= */

const CONFIG = Object.freeze({
  MAX_QUEUE_SIZE: 500,
  MAX_HISTORY_SIZE: 150,
  MAX_UNDO_STEPS: 30,
  MAX_TEXT_LENGTH: 500,
  DEFAULT_REPEAT_MODE: "off",
  VALID_REPEAT_MODES: ["off", "one", "all"],
  META_STORAGE_KEY: "shunel_queue_meta_v4"
});

const YT_ID_RE = /^[a-zA-Z0-9_-]{11}$/;

/* =========================================================================
   01. VALIDACIÓN Y UTILIDADES
   ========================================================================= */

function isValid(track) {
  return (
    track !== null &&
    typeof track === "object" &&
    !Array.isArray(track) &&
    typeof track.videoId === "string" &&
    YT_ID_RE.test(track.videoId)
  );
}

function cleanText(value, maxLength = CONFIG.MAX_TEXT_LENGTH) {
  if (typeof value !== "string") return "";
  return value.trim().slice(0, maxLength);
}

function normalizeForCompare(value) {
  return String(value || "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[\[\(].*?[\]\)]/g, " ")
    .replace(/\b(official|video|audio|lyric|lyrics|visualizer|hd|4k|topic)\b/gi, " ")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function trackSignature(track) {
  if (!track) return "";
  const title = normalizeForCompare(track.title || track.name || "");
  const artist = normalizeForCompare(track.artist || track.channel || track.channelTitle || "");
  return `${artist}::${title}` || track.videoId || "";
}

function cloneValue(value, depth = 0) {
  if (depth > 3) return undefined;
  if (value === null || typeof value === "boolean" || typeof value === "number") {
    return Number.isNaN(value) ? undefined : value;
  }
  if (typeof value === "string") {
    return cleanText(value, 2000);
  }
  if (Array.isArray(value)) {
    return value
      .slice(0, 50)
      .map(item => cloneValue(item, depth + 1))
      .filter(item => item !== undefined);
  }
  if (typeof value === "object") {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (typeof k !== "string") continue;
      const cloned = cloneValue(v, depth + 1);
      if (cloned !== undefined) out[k] = cloned;
    }
    return out;
  }
  return undefined;
}

function cloneTrack(track) {
  if (!isValid(track)) return null;
  const clone = {};
  for (const [key, value] of Object.entries(track)) {
    if (typeof key !== "string") continue;
    const cloned = cloneValue(value, 0);
    if (cloned !== undefined) clone[key] = cloned;
  }
  clone.videoId = track.videoId;
  return clone;
}

function normalizeTracks(tracks) {
  if (!Array.isArray(tracks)) return [];
  return tracks.filter(isValid).map(cloneTrack).filter(Boolean);
}

function getDuration(track) {
  if (!track) return 0;
  const value = track.durationSeconds ?? track.duration ?? track.length ?? 0;
  if (typeof value === "number" && Number.isFinite(value)) {
    return Math.max(0, value);
  }
  if (typeof value === "string") {
    const parts = value.split(":").map(Number);
    if (parts.length >= 2 && parts.length <= 3 && parts.every(Number.isFinite)) {
      return parts.reduce((total, part) => total * 60 + part, 0);
    }
  }
  return 0;
}

function getTrackArtist(track) {
  return String(track?.artist || track?.channel || track?.channelTitle || "")
    .replace(/\s*-\s*Topic$/i, "")
    .trim();
}

function shuffleArray(array) {
  const result = [...array];
  for (let i = result.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [result[i], result[j]] = [result[j], result[i]];
  }
  return result;
}

/**
 * Shuffle inteligente con distribución uniforme de artistas (estilo Spotify/Plexamp):
 * evita agrupar canciones seguidas del mismo artista mientras mantiene aleatoriedad.
 */
function artistSpreadShuffle(tracks, lastPlayedArtist = "") {
  if (!Array.isArray(tracks) || tracks.length <= 2) return shuffleArray(tracks || []);

  const buckets = new Map();
  for (const track of shuffleArray(tracks)) {
    const key = normalizeForCompare(getTrackArtist(track)) || `__id_${track.videoId}`;
    if (!buckets.has(key)) buckets.set(key, []);
    buckets.get(key).push(track);
  }

  // Cada artista recibe posiciones espaciadas uniformemente + jitter controlado
  const total = tracks.length;
  const placed = [];
  for (const [artist, group] of buckets.entries()) {
    const count = group.length;
    const step = total / count;
    const offset = Math.random() * step;
    group.forEach((track, idx) => {
      const jitter = (Math.random() - 0.5) * step * 0.45;
      placed.push({ track, artist, score: offset + idx * step + jitter });
    });
  }

  placed.sort((a, b) => a.score - b.score);
  const result = placed.map(item => item.track);

  // Evita que la primera canción repita el artista recién reproducido si hay otra opción
  const lastNorm = normalizeForCompare(lastPlayedArtist);
  if (lastNorm && result.length > 1 && normalizeForCompare(getTrackArtist(result[0])) === lastNorm) {
    const altIdx = result.findIndex(t => normalizeForCompare(getTrackArtist(t)) !== lastNorm);
    if (altIdx > 0) [result[0], result[altIdx]] = [result[altIdx], result[0]];
  }

  return result;
}

/* =========================================================================
   02. QUEUE MANAGER 4.0
   ========================================================================= */

export class QueueManager {
  constructor(options = {}) {
    this.maxQueueSize = Number.isInteger(options.maxQueueSize)
      ? Math.max(1, options.maxQueueSize)
      : CONFIG.MAX_QUEUE_SIZE;

    this.maxHistorySize = Number.isInteger(options.maxHistorySize)
      ? Math.max(1, options.maxHistorySize)
      : CONFIG.MAX_HISTORY_SIZE;

    this.maxUndoSteps = Number.isInteger(options.maxUndoSteps)
      ? Math.max(1, options.maxUndoSteps)
      : CONFIG.MAX_UNDO_STEPS;

    this.items = this.loadQueue();
    this.current = null;
    this.history = [];
    this.repeat = CONFIG.DEFAULT_REPEAT_MODE;
    this.shuffleEnabled = false;
    this.originalOrder = null;

    // Nuevos estados internos v4.0
    this.pinnedIds = new Set();
    this.priorityCount = 0; // primeros N elementos agregados con "Reproducir siguiente"
    this.undoStack = [];
    this.redoStack = [];
    this.batchDepth = 0;
    this.pendingBatchEvents = [];
    this.crossTabChannel = null;

    this.onChange = () => {};
    this.listeners = new Map();
    this.isMutating = false;
    this.lastError = null;

    this.loadMeta();
  }

  /* =========================================
     03. STORAGE Y METADATOS
  ========================================= */

  loadQueue() {
    try {
      const stored = Storage.getQueue();
      return normalizeTracks(stored).slice(0, this.maxQueueSize || CONFIG.MAX_QUEUE_SIZE);
    } catch (error) {
      this.lastError = error;
      return [];
    }
  }

  loadMeta() {
    try {
      const raw = localStorage.getItem(CONFIG.META_STORAGE_KEY);
      if (!raw) return;
      const meta = JSON.parse(raw);
      if (Array.isArray(meta?.pinnedIds)) {
        this.pinnedIds = new Set(meta.pinnedIds.filter(id => typeof id === "string"));
      }
      if (Number.isInteger(meta?.priorityCount) && meta.priorityCount >= 0) {
        this.priorityCount = Math.min(meta.priorityCount, this.items.length);
      }
    } catch {}
  }

  saveMeta() {
    try {
      localStorage.setItem(
        CONFIG.META_STORAGE_KEY,
        JSON.stringify({
          pinnedIds: [...this.pinnedIds].slice(0, 200),
          priorityCount: Math.max(0, Math.min(this.priorityCount, this.items.length))
        })
      );
    } catch {}
  }

  save() {
    try {
      Storage.saveQueue(this.items.map(cloneTrack));
      this.saveMeta();
      this.lastError = null;
      return true;
    } catch (error) {
      this.lastError = error;
      return false;
    }
  }

  getLastError() {
    return this.lastError;
  }

  /* =========================================
     04. EVENTOS Y TRANSACCIONES (BATCH)
  ========================================= */

  setOnChange(callback) {
    this.onChange = typeof callback === "function" ? callback : () => {};
    this.onChange(this.getItems());
  }

  on(event, callback) {
    if (typeof event !== "string" || typeof callback !== "function") return () => {};
    if (!this.listeners.has(event)) this.listeners.set(event, new Set());
    const callbacks = this.listeners.get(event);
    callbacks.add(callback);
    return () => {
      callbacks.delete(callback);
      if (callbacks.size === 0) this.listeners.delete(event);
    };
  }

  once(event, callback) {
    if (typeof callback !== "function") return () => {};
    const off = this.on(event, payload => {
      off();
      callback(payload);
    });
    return off;
  }

  off(event, callback) {
    this.listeners.get(event)?.delete(callback);
  }

  emitEvent(event, payload = {}) {
    const callbacks = this.listeners.get(event);
    if (!callbacks) return;
    for (const callback of [...callbacks]) {
      try {
        callback(payload);
      } catch (error) {
        console.error(`[Shunel Queue] Event "${event}":`, error);
      }
    }
  }

  emit(event = "change", payload = {}) {
    if (this.batchDepth > 0) {
      this.pendingBatchEvents.push([event, payload]);
      return;
    }

    this.save();
    const state = {
      items: this.getItems(),
      current: this.getCurrent(),
      history: this.getHistory(),
      repeat: this.repeat,
      shuffle: this.shuffleEnabled,
      priorityCount: this.priorityCount
    };

    try {
      this.onChange(state.items);
    } catch (error) {
      console.error("[Shunel Queue] onChange:", error);
    }

    this.emitEvent("change", state);
    if (event && event !== "change") {
      this.emitEvent(event, payload);
    }

    this.broadcastSync();
  }

  /**
   * Agrupa múltiples mutaciones en un solo guardado/render y con rollback si falla.
   */
  batch(fn) {
    if (typeof fn !== "function") return false;
    const rollback = this.createUndoFrame();
    this.batchDepth += 1;
    try {
      const result = fn(this);
      this.batchDepth -= 1;
      if (this.batchDepth === 0) {
        const events = this.pendingBatchEvents.splice(0);
        this.emit("batch", { eventsCount: events.length });
        for (const [ev, pl] of events) {
          if (ev !== "change") this.emitEvent(ev, pl);
        }
      }
      return result;
    } catch (error) {
      this.batchDepth = Math.max(0, this.batchDepth - 1);
      this.pendingBatchEvents = [];
      this.applyUndoFrame(rollback);
      this.lastError = error;
      throw error;
    }
  }

  transaction(fn) {
    return this.batch(fn);
  }

  /* =========================================
     05. UNDO / REDO
  ========================================= */

  createUndoFrame() {
    return {
      items: this.getItems(),
      originalOrder: this.originalOrder ? this.originalOrder.map(cloneTrack) : null,
      shuffleEnabled: this.shuffleEnabled,
      priorityCount: this.priorityCount,
      pinnedIds: [...this.pinnedIds]
    };
  }

  applyUndoFrame(frame) {
    if (!frame) return;
    this.items = normalizeTracks(frame.items).slice(0, this.maxQueueSize);
    this.originalOrder = frame.originalOrder ? normalizeTracks(frame.originalOrder) : null;
    this.shuffleEnabled = Boolean(frame.shuffleEnabled);
    this.priorityCount = Math.max(0, Math.min(frame.priorityCount || 0, this.items.length));
    this.pinnedIds = new Set(Array.isArray(frame.pinnedIds) ? frame.pinnedIds : []);
  }

  pushUndoSnapshot() {
    if (this.batchDepth > 0) return;
    this.undoStack.push(this.createUndoFrame());
    if (this.undoStack.length > this.maxUndoSteps) {
      this.undoStack.shift();
    }
    this.redoStack.length = 0;
  }

  canUndo() {
    return this.undoStack.length > 0;
  }

  canRedo() {
    return this.redoStack.length > 0;
  }

  getUndoCount() {
    return this.undoStack.length;
  }

  undo() {
    if (!this.undoStack.length) return false;
    this.redoStack.push(this.createUndoFrame());
    const prev = this.undoStack.pop();
    this.applyUndoFrame(prev);
    this.emit("undo", { length: this.items.length });
    return true;
  }

  redo() {
    if (!this.redoStack.length) return false;
    this.undoStack.push(this.createUndoFrame());
    const next = this.redoStack.pop();
    this.applyUndoFrame(next);
    this.emit("redo", { length: this.items.length });
    return true;
  }

  /* =========================================
     06. ACCESO AL ESTADO Y CONSULTAS
  ========================================= */

  getItems() {
    return this.items.map(cloneTrack);
  }

  getCurrent() {
    return cloneTrack(this.current);
  }

  getHistory() {
    return this.history.map(cloneTrack);
  }

  getNextItems(limit = 5) {
    const amount = Math.max(0, Math.floor(Number(limit) || 0));
    return this.items.slice(0, amount).map(cloneTrack);
  }

  getLength() {
    return this.items.length;
  }

  isEmpty() {
    return this.items.length === 0;
  }

  hasNext() {
    return this.items.length > 0 || this.repeat === "all";
  }

  hasPrevious() {
    return this.history.length > 0;
  }

  contains(videoId) {
    return this.items.some(track => track.videoId === videoId);
  }

  find(videoId) {
    const track = this.items.find(item => item.videoId === videoId);
    return cloneTrack(track);
  }

  getPosition(videoId) {
    return this.items.findIndex(item => item.videoId === videoId);
  }

  getPriorityItems() {
    return this.items.slice(0, this.priorityCount).map(cloneTrack);
  }

  search(query) {
    const q = normalizeForCompare(query);
    if (!q) return this.getItems();
    return this.items
      .filter(track => {
        const hay = `${normalizeForCompare(track.title)} ${normalizeForCompare(getTrackArtist(track))}`;
        return hay.includes(q);
      })
      .map(cloneTrack);
  }

  getByArtist(artist) {
    const target = normalizeForCompare(artist);
    if (!target) return [];
    return this.items
      .filter(track => normalizeForCompare(getTrackArtist(track)).includes(target))
      .map(cloneTrack);
  }

  getUpcomingAfter(videoId) {
    const idx = this.getPosition(videoId);
    if (idx < 0) return [];
    return this.items.slice(idx + 1).map(cloneTrack);
  }

  /* =========================================
     07. AGREGAR PISTAS (CON PRIORIDAD)
  ========================================= */

  add(track, options = {}) {
    if (!isValid(track)) return false;
    const item = cloneTrack(track);
    if (!item) return false;

    const allowDuplicate = options.allowDuplicate !== false;
    if (!allowDuplicate && this.items.some(existing => existing.videoId === item.videoId)) {
      return false;
    }
    if (this.items.length >= this.maxQueueSize) return false;

    this.pushUndoSnapshot();
    if (!item.addedAt) item.addedAt = Date.now();
    this.items.push(item);

    this.emit("add", {
      track: cloneTrack(item),
      position: this.items.length - 1
    });
    return true;
  }

  addNext(track, options = {}) {
    if (!isValid(track)) return false;
    const item = cloneTrack(track);
    if (!item) return false;
    if (this.items.length >= this.maxQueueSize) return false;

    if (options.allowDuplicate === false && this.items.some(existing => existing.videoId === item.videoId)) {
      return false;
    }

    this.pushUndoSnapshot();
    if (!item.addedAt) item.addedAt = Date.now();

    // Si appendToPriority === true, coloca al final del bloque prioritario "A continuación"
    const insertAt = options.appendToPriority
      ? Math.min(this.priorityCount, this.items.length)
      : 0;

    this.items.splice(insertAt, 0, item);
    if (options.priority !== false) {
      this.priorityCount = Math.min(this.items.length, this.priorityCount + 1);
    }

    this.emit("add", {
      track: cloneTrack(item),
      position: insertAt,
      next: true
    });
    return true;
  }

  addPriorityNext(track, options = {}) {
    return this.addNext(track, { ...options, appendToPriority: true, priority: true });
  }

  addMany(tracks, options = {}) {
    const validTracks = normalizeTracks(tracks);
    if (!validTracks.length) return 0;

    const allowDuplicate = options.allowDuplicate !== false;
    const availableSlots = Math.max(0, this.maxQueueSize - this.items.length);
    if (availableSlots === 0) return 0;

    const existingIds = new Set(this.items.map(track => track.videoId));
    const accepted = [];

    for (const track of validTracks) {
      if (!allowDuplicate && existingIds.has(track.videoId)) continue;
      if (!track.addedAt) track.addedAt = Date.now();
      accepted.push(track);
      if (!allowDuplicate) existingIds.add(track.videoId);
      if (accepted.length >= availableSlots) break;
    }

    if (!accepted.length) return 0;

    this.pushUndoSnapshot();
    if (options.atTop) {
      this.items.unshift(...accepted);
      this.priorityCount = Math.min(this.items.length, this.priorityCount + accepted.length);
    } else {
      this.items.push(...accepted);
    }

    this.emit("addMany", {
      tracks: accepted.map(cloneTrack),
      count: accepted.length
    });
    return accepted.length;
  }

  insertAfterCurrent(track) {
    return this.addNext(track);
  }

  insertAt(index, track) {
    if (!isValid(track) || !Number.isInteger(index)) return false;
    if (this.items.length >= this.maxQueueSize) return false;
    const pos = Math.max(0, Math.min(index, this.items.length));
    const item = cloneTrack(track);
    if (!item.addedAt) item.addedAt = Date.now();

    this.pushUndoSnapshot();
    this.items.splice(pos, 0, item);
    if (pos <= this.priorityCount) this.priorityCount += 1;

    this.emit("add", { track: cloneTrack(item), position: pos });
    return true;
  }

  /* =========================================
     08. ELIMINAR, FIJAR Y DEDUPLICAR
  ========================================= */

  remove(index) {
    if (!Number.isInteger(index) || index < 0 || index >= this.items.length) return null;

    this.pushUndoSnapshot();
    const [removed] = this.items.splice(index, 1);
    if (index < this.priorityCount) {
      this.priorityCount = Math.max(0, this.priorityCount - 1);
    }

    this.emit("remove", {
      track: cloneTrack(removed),
      index
    });
    return cloneTrack(removed);
  }

  removeById(videoId) {
    const index = this.getPosition(videoId);
    if (index === -1) return null;
    return this.remove(index);
  }

  removeByArtist(artist) {
    const target = normalizeForCompare(artist);
    if (!target) return 0;
    const indices = [];
    this.items.forEach((t, i) => {
      if (normalizeForCompare(getTrackArtist(t)) === target) indices.push(i);
    });
    return this.removeMany(indices);
  }

  removeMany(indices = []) {
    if (!Array.isArray(indices)) return 0;
    const validIndices = [...new Set(indices)]
      .filter(index => Number.isInteger(index) && index >= 0 && index < this.items.length)
      .sort((a, b) => b - a);

    if (!validIndices.length) return 0;

    this.pushUndoSnapshot();
    const removed = [];
    for (const index of validIndices) {
      removed.push(this.items.splice(index, 1)[0]);
      if (index < this.priorityCount) {
        this.priorityCount = Math.max(0, this.priorityCount - 1);
      }
    }

    this.emit("removeMany", {
      tracks: removed.map(cloneTrack),
      count: removed.length
    });
    return removed.length;
  }

  /**
   * Elimina duplicados en cola por videoId o por firma título+artista.
   */
  deduplicate({ byTitle = false } = {}) {
    if (this.items.length < 2) return 0;
    const seen = new Set();
    const removeIdx = [];

    this.items.forEach((track, idx) => {
      const key = byTitle ? trackSignature(track) : track.videoId;
      if (seen.has(key)) removeIdx.push(idx);
      else seen.add(key);
    });

    return this.removeMany(removeIdx);
  }

  findDuplicates({ byTitle = false } = {}) {
    const seen = new Set();
    const dups = [];
    for (const track of this.items) {
      const key = byTitle ? trackSignature(track) : track.videoId;
      if (seen.has(key)) dups.push(cloneTrack(track));
      else seen.add(key);
    }
    return dups;
  }

  pin(videoId) {
    if (typeof videoId !== "string" || !YT_ID_RE.test(videoId)) return false;
    this.pinnedIds.add(videoId);
    this.saveMeta();
    this.emitEvent("pin", { videoId, pinned: true });
    return true;
  }

  unpin(videoId) {
    const removed = this.pinnedIds.delete(videoId);
    if (removed) {
      this.saveMeta();
      this.emitEvent("pin", { videoId, pinned: false });
    }
    return removed;
  }

  isPinned(videoId) {
    return this.pinnedIds.has(videoId);
  }

  clearUnpinned() {
    if (!this.items.length) return 0;
    const indices = [];
    this.items.forEach((t, i) => {
      if (!this.pinnedIds.has(t.videoId)) indices.push(i);
    });
    return this.removeMany(indices);
  }

  clear() {
    if (!this.items.length) return false;
    this.pushUndoSnapshot();
    const previousItems = this.getItems();

    this.items = [];
    this.originalOrder = null;
    this.shuffleEnabled = false;
    this.priorityCount = 0;

    this.emit("clear", { tracks: previousItems });
    return true;
  }

  clearUpcoming() {
    return this.clear();
  }

  /* =========================================
     09. REORDENAMIENTO Y SORTING
  ========================================= */

  move(from, to) {
    if (
      !Number.isInteger(from) ||
      !Number.isInteger(to) ||
      from < 0 ||
      to < 0 ||
      from >= this.items.length ||
      to >= this.items.length ||
      from === to
    ) {
      return false;
    }

    this.pushUndoSnapshot();
    const [item] = this.items.splice(from, 1);
    this.items.splice(to, 0, item);

    this.emit("move", {
      track: cloneTrack(item),
      from,
      to
    });
    return true;
  }

  swap(indexA, indexB) {
    if (
      !Number.isInteger(indexA) ||
      !Number.isInteger(indexB) ||
      indexA < 0 ||
      indexB < 0 ||
      indexA >= this.items.length ||
      indexB >= this.items.length ||
      indexA === indexB
    ) {
      return false;
    }

    this.pushUndoSnapshot();
    [this.items[indexA], this.items[indexB]] = [this.items[indexB], this.items[indexA]];
    this.emit("move", { from: indexA, to: indexB, swap: true });
    return true;
  }

  moveToTop(index) {
    return this.move(index, 0);
  }

  promoteToUpNext(videoId) {
    const idx = this.getPosition(videoId);
    if (idx <= 0) return idx === 0;
    return this.move(idx, 0);
  }

  reverse() {
    if (this.items.length < 2) return false;
    this.pushUndoSnapshot();
    this.items.reverse();
    this.priorityCount = 0;
    this.emit("replace", { tracks: this.getItems() });
    return true;
  }

  sortBy(criterion = "title", direction = "asc") {
    if (this.items.length < 2) return false;
    const dir = direction === "desc" ? -1 : 1;

    this.pushUndoSnapshot();
    const copy = [...this.items];
    copy.sort((a, b) => {
      if (criterion === "duration") {
        return (getDuration(a) - getDuration(b)) * dir;
      }
      if (criterion === "artist") {
        return getTrackArtist(a).localeCompare(getTrackArtist(b), "es") * dir;
      }
      if (criterion === "source") {
        const sa = a.source === "autoplay" ? 1 : 0;
        const sb = b.source === "autoplay" ? 1 : 0;
        return (sa - sb) * dir;
      }
      if (criterion === "addedAt") {
        return ((a.addedAt || 0) - (b.addedAt || 0)) * dir;
      }
      return String(a.title || "").localeCompare(String(b.title || ""), "es") * dir;
    });

    this.items = copy;
    this.priorityCount = 0;
    this.emit("sort", { criterion, direction });
    return true;
  }

  replaceQueue(tracks) {
    const validTracks = normalizeTracks(tracks).slice(0, this.maxQueueSize);
    this.pushUndoSnapshot();

    this.items = validTracks;
    this.originalOrder = null;
    this.shuffleEnabled = false;
    this.priorityCount = 0;

    this.emit("replace", { tracks: this.getItems() });
    return this.items.length;
  }

  /* =========================================
     10. SHUFFLE INTELIGENTE
  ========================================= */

  shuffle(options = {}) {
    if (this.items.length < 2) return false;

    this.pushUndoSnapshot();
    if (!this.shuffleEnabled) {
      this.originalOrder = this.getItems();
    }

    const preservePriority = options.preservePriority !== false && this.priorityCount > 0;
    const priorityHead = preservePriority ? this.items.slice(0, this.priorityCount) : [];
    const rest = preservePriority ? this.items.slice(this.priorityCount) : [...this.items];

    const userRest = rest.filter(t => t.source !== "autoplay");
    const autoRest = rest.filter(t => t.source === "autoplay");

    const lastArtist = getTrackArtist(priorityHead[priorityHead.length - 1] || this.current);
    const shuffledUser = artistSpreadShuffle(userRest, lastArtist);
    const shuffledAuto = artistSpreadShuffle(autoRest, getTrackArtist(shuffledUser[shuffledUser.length - 1]));

    this.items = [...priorityHead, ...shuffledUser, ...shuffledAuto];
    this.shuffleEnabled = true;

    this.emit("shuffle", { enabled: true, smart: true });
    return true;
  }

  smartShuffle(options = {}) {
    return this.shuffle(options);
  }

  restoreOrder() {
    if (!this.originalOrder) return false;

    this.pushUndoSnapshot();
    const currentIds = new Set(this.items.map(track => track.videoId));
    const restored = [];

    for (const track of this.originalOrder) {
      if (currentIds.has(track.videoId)) {
        restored.push(cloneTrack(track));
        currentIds.delete(track.videoId);
      }
    }

    for (const track of this.items) {
      if (currentIds.has(track.videoId)) {
        restored.push(cloneTrack(track));
        currentIds.delete(track.videoId);
      }
    }

    this.items = restored;
    this.originalOrder = null;
    this.shuffleEnabled = false;

    this.emit("shuffle", { enabled: false });
    return true;
  }

  isShuffled() {
    return this.shuffleEnabled;
  }

  /* =========================================
     11. PISTA ACTUAL E HISTORIAL
  ========================================= */

  setCurrent(track, options = {}) {
    if (track !== null && !isValid(track)) return false;

    const next = cloneTrack(track);
    if (this.current && next && this.current.videoId === next.videoId) {
      this.current = next;
      return true;
    }

    if (this.current && options.saveHistory !== false) {
      this.pushHistory(this.current);
    }

    this.current = next;
    this.emit("current", { track: this.getCurrent() });
    return true;
  }

  pushHistory(track) {
    if (!isValid(track)) return false;
    this.history.push(cloneTrack(track));
    if (this.history.length > this.maxHistorySize) {
      this.history.shift();
    }
    return true;
  }

  clearHistory() {
    if (!this.history.length) return false;
    this.history = [];
    this.emit("historyClear");
    return true;
  }

  /* =========================================
     12. CONTROL DE REPRODUCCIÓN
  ========================================= */

  takeNext() {
    if (this.repeat === "one" && this.current) {
      return this.getCurrent();
    }

    if (!this.items.length && this.repeat === "all") {
      this.restoreRepeatQueue();
    }

    if (!this.items.length) return null;

    const next = this.items.shift();
    if (this.priorityCount > 0) {
      this.priorityCount = Math.max(0, this.priorityCount - 1);
    }

    if (this.current) {
      this.pushHistory(this.current);
    }

    this.current = cloneTrack(next);
    this.emit("play", { track: this.getCurrent() });
    return cloneTrack(next);
  }

  playNext() {
    return this.takeNext();
  }

  /**
   * Salta directo a un índice o videoId de la cola.
   */
  jumpTo(indexOrVideoId, { saveSkippedToHistory = true } = {}) {
    const idx = typeof indexOrVideoId === "string"
      ? this.getPosition(indexOrVideoId)
      : Number(indexOrVideoId);

    if (!Number.isInteger(idx) || idx < 0 || idx >= this.items.length) return null;

    this.pushUndoSnapshot();
    const skipped = this.items.splice(0, idx);
    const target = this.items.shift();

    this.priorityCount = Math.max(0, this.priorityCount - idx - 1);

    if (this.current) this.pushHistory(this.current);
    if (saveSkippedToHistory) {
      for (const s of skipped) this.pushHistory(s);
    }

    this.current = cloneTrack(target);
    this.emit("play", { track: this.getCurrent(), jumped: true });
    return cloneTrack(target);
  }

  playPrevious() {
    if (!this.history.length) return null;

    const previous = this.history.pop();
    if (this.current) {
      this.items.unshift(cloneTrack(this.current));
    }

    this.current = cloneTrack(previous);
    this.trimQueue();

    this.emit("previous", { track: this.getCurrent() });
    return cloneTrack(previous);
  }

  peekNext() {
    if (this.items.length) return cloneTrack(this.items[0]);
    if (this.repeat === "one") return this.getCurrent();
    if (this.repeat === "all" && this.history.length) return cloneTrack(this.history[0]);
    return null;
  }

  restoreRepeatQueue() {
    if (!this.history.length) return false;
    this.items = this.history
      .filter(track => !this.current || track.videoId !== this.current.videoId)
      .map(cloneTrack)
      .filter(Boolean)
      .slice(0, this.maxQueueSize);

    if (!this.items.length) return false;
    this.history = [];
    this.priorityCount = 0;
    return true;
  }

  trimQueue() {
    if (this.items.length > this.maxQueueSize) {
      this.items = this.items.slice(0, this.maxQueueSize);
    }
  }

  /* =========================================
     13. MODO REPETIR
  ========================================= */

  repeatMode(mode) {
    if (mode === undefined) return this.repeat;
    if (!CONFIG.VALID_REPEAT_MODES.includes(mode)) return false;
    if (this.repeat === mode) return true;

    this.repeat = mode;
    this.emit("repeat", { mode });
    return true;
  }

  getRepeatMode() {
    return this.repeat;
  }

  /* =========================================
     14. ESTADÍSTICAS, ANALÍTICA Y SNAPSHOT
  ========================================= */

  getQueueDuration() {
    return this.items.reduce((total, track) => total + getDuration(track), 0);
  }

  getTotalDuration() {
    return this.getQueueDuration();
  }

  getRemainingDuration(currentPositionSeconds = 0) {
    const currentLeft = Math.max(0, getDuration(this.current) - Math.max(0, Number(currentPositionSeconds) || 0));
    return currentLeft + this.getQueueDuration();
  }

  getEstimatedFinishTime(currentPositionSeconds = 0) {
    return new Date(Date.now() + this.getRemainingDuration(currentPositionSeconds) * 1000);
  }

  getArtistBreakdown() {
    const counts = new Map();
    for (const track of this.items) {
      const artist = getTrackArtist(track) || "Desconocido";
      counts.set(artist, (counts.get(artist) || 0) + 1);
    }
    return [...counts.entries()]
      .map(([artist, count]) => ({ artist, count }))
      .sort((a, b) => b.count - a.count);
  }

  getSourceBreakdown() {
    const counts = { user: 0, autoplay: 0, radio: 0, ai: 0, other: 0 };
    for (const track of this.items) {
      const src = track.source;
      if (src && src in counts) counts[src] += 1;
      else counts.other += 1;
    }
    return counts;
  }

  getStats() {
    return {
      length: this.items.length,
      historyLength: this.history.length,
      priorityCount: this.priorityCount,
      pinnedCount: this.pinnedIds.size,
      totalDurationSeconds: this.getQueueDuration(),
      repeat: this.repeat,
      shuffle: this.shuffleEnabled,
      canUndo: this.canUndo(),
      canRedo: this.canRedo(),
      artists: this.getArtistBreakdown(),
      sources: this.getSourceBreakdown()
    };
  }

  getCurrentPosition() {
    if (!this.current) return -1;
    return this.getPosition(this.current.videoId);
  }

  getSnapshot() {
    return {
      current: this.getCurrent(),
      items: this.getItems(),
      history: this.getHistory(),
      repeat: this.repeat,
      shuffle: this.shuffleEnabled,
      priorityCount: this.priorityCount,
      pinnedIds: [...this.pinnedIds],
      length: this.getLength(),
      duration: this.getQueueDuration()
    };
  }

  /* =========================================
     15. EXPORTAR / IMPORTAR Y SYNC ENTRE PESTAÑAS
  ========================================= */

  exportJSON() {
    return JSON.stringify({
      version: 4,
      exportedAt: new Date().toISOString(),
      ...this.getSnapshot()
    }, null, 2);
  }

  importJSON(jsonText, { merge = false } = {}) {
    try {
      const parsed = typeof jsonText === "string" ? JSON.parse(jsonText) : jsonText;
      if (!parsed || typeof parsed !== "object") return false;
      const incoming = normalizeTracks(parsed.items || []);

      this.pushUndoSnapshot();
      if (merge) {
        this.addMany(incoming, { allowDuplicate: false });
      } else {
        this.items = incoming.slice(0, this.maxQueueSize);
        if (Array.isArray(parsed.history)) {
          this.history = normalizeTracks(parsed.history).slice(-this.maxHistorySize);
        }
        if (CONFIG.VALID_REPEAT_MODES.includes(parsed.repeat)) {
          this.repeat = parsed.repeat;
        }
        this.priorityCount = Math.max(0, Math.min(Number(parsed.priorityCount) || 0, this.items.length));
        this.emit("import", { count: this.items.length });
      }
      return true;
    } catch (error) {
      this.lastError = error;
      return false;
    }
  }

  enableCrossTabSync(channelName = "shunel-queue-sync") {
    if (this.crossTabChannel || typeof BroadcastChannel === "undefined") return false;
    try {
      this.crossTabChannel = new BroadcastChannel(channelName);
      this.crossTabChannel.addEventListener("message", event => {
        if (event.data?.type !== "sync" || !Array.isArray(event.data.items)) return;
        this.items = normalizeTracks(event.data.items).slice(0, this.maxQueueSize);
        this.priorityCount = Math.max(0, Math.min(Number(event.data.priorityCount) || 0, this.items.length));
        try { this.onChange(this.getItems()); } catch {}
        this.emitEvent("sync", { items: this.getItems() });
      });
      return true;
    } catch {
      return false;
    }
  }

  disableCrossTabSync() {
    try { this.crossTabChannel?.close(); } catch {}
    this.crossTabChannel = null;
  }

  broadcastSync() {
    if (!this.crossTabChannel) return;
    try {
      this.crossTabChannel.postMessage({
        type: "sync",
        items: this.getItems(),
        priorityCount: this.priorityCount
      });
    } catch {}
  }

  /* =========================================
     16. RESET Y DESTROY
  ========================================= */

  reset() {
    this.pushUndoSnapshot();
    this.items = [];
    this.current = null;
    this.history = [];
    this.repeat = CONFIG.DEFAULT_REPEAT_MODE;
    this.shuffleEnabled = false;
    this.originalOrder = null;
    this.priorityCount = 0;
    this.pinnedIds.clear();

    this.emit("reset");
    return true;
  }

  destroy() {
    this.disableCrossTabSync();
    this.listeners.clear();
    this.undoStack = [];
    this.redoStack = [];
    this.onChange = () => {};
  }
}