/* =========================================================================
   SHUNEL — brain.js (v2)
   El "cerebro" musical: perfil de gusto, ranking de autoplay, shuffle
   inteligente y utilidades de texto. No toca el DOM (lógica pura), así
   app.js solo orquesta y este archivo se puede probar por separado.

   Compatible hacia atrás con v1: mismos exports, mismos métodos y mismo
   formato de almacenamiento (se migra solo). Lo nuevo es opcional.

   // Inspiración (resumen de la investigación):
   // - Spotify: lo que buscas, escuchas, saltas y guardas forma tu "taste
   //   profile". Un saltado rápido pesa mucho más que una escucha completa.
   //   Una reproducción cuenta como "stream" a partir de 30 s.
   // - Spotify Shuffle 2014: repartir las canciones de cada artista a lo largo
   //   de la lista con un desfase aleatorio y un pequeño "jitter".
   // - Spotify Shuffle 2025 ("Fewer repeats"): generar varias secuencias
   //   aleatorias y quedarse con la de mayor "frescura".
   // - Apple Music AutoPlay: se queda en el estilo de lo que escuchas.
   // - Producto: si el usuario salta mucho, cambiar de rumbo; garantizar una
   //   cuota de descubrimiento; explicar por qué suena cada canción y medir
   //   (skip rate, aceptación del autoplay) para poder iterar con datos.
   ========================================================================= */

// // ---------------------------------------------------------------------
// // 1. CONSTANTES
// // ---------------------------------------------------------------------

const STORAGE_KEY = "shunel_brain_v1";
const SESSION_KEY = "shunel_brain_session_v1";
const DATA_VERSION = 2;

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

// // Vida media del gusto: una señal de hace 21 días vale la mitad
const TASTE_HALF_LIFE = 21 * DAY;

// // Límites para que localStorage no crezca sin control
const MAX_TRACKS = 600;
const MAX_ARTISTS = 300;
const MAX_SESSION = 40;
const MAX_BLOCKED = 500;
const STALE_AFTER = 180 * DAY;

const SAVE_DELAY = 1500;
const DUPLICATE_WINDOW = 1500;

// // Umbrales de escucha (segundos)
const FAST_SKIP = 5;        // // saltar antes de 5 s = rechazo fuerte
const SHORT_SKIP = 30;      // // antes de 30 s = no contó como "stream"
const HALF_RATIO = 0.5;     // // pasar de la mitad ya no es un rechazo
const COMPLETE_RATIO = 0.8; // // 80 % escuchado = completa

// // Peso de cada señal en el perfil
const SIGNAL = {
  fastSkip: -3,
  shortSkip: -1.5,
  lateSkip: -0.3,
  lateSkipGood: 0.2,
  complete: 1,
  replay: 2,
  like: 3,
  unlike: -3,
  error: 0
};

const DEFAULT_SETTINGS = Object.freeze({
  autoplay: true,
  shuffle: false,
  discovery: 0.2
});

// // Cuánto tiempo no reintentar un video según el error de YouTube
const BLOCK_BY_ERROR = new Map([
  [2, DAY],
  [5, 10 * MINUTE],
  [100, 30 * DAY],
  [101, 90 * DAY],
  [150, 90 * DAY]
]);

const VIDEO_ID_RE = /^[a-zA-Z0-9_-]{11}$/;

// // Versiones alternativas que casi nunca quieres por sorpresa en autoplay
const VARIANT_RE = /\b(cover|karaoke|instrumental|8d|slowed|sped ?up|nightcore|reverb|bass ?boosted|remix|live|en vivo|ac[uú]stic[oa]|acoustic|tutorial|reaction|reaccion)\b/i;

// // Videos que no son una canción: mixes, álbumes completos, loops de horas
const NON_SONG_RE = /\b(full album|album completo|[aá]lbum completo|megamix|mix|playlist|compilation|recopilaci[oó]n|1 hour|10 hours|hora|horas)\b/i;

// // Si lo que va tras el guion es solo esto, no es el nombre de un artista
const SUFFIX_ONLY_RE = /^(remix|live|en vivo|acoustic|acustico|acustica|instrumental|karaoke|remastered|remaster|version|extended|radio edit|clean|explicit)$/;

// // Ruido típico en títulos de YouTube
const TITLE_NOISE_RE = new RegExp(
  [
    "\\((?:[^)]*?)(?:official|oficial|video|v[ií]deo|audio|lyric|letra|visualizer|visualiser|clip|hd|hq|4k|mv|m\\/v)(?:[^)]*?)\\)",
    "\\[(?:[^\\]]*?)(?:official|oficial|video|v[ií]deo|audio|lyric|letra|visualizer|visualiser|clip|hd|hq|4k|mv|m\\/v)(?:[^\\]]*?)\\]",
    "\\b(?:official|oficial)\\s+(?:music\\s+)?(?:video|v[ií]deo|audio)\\b",
    "\\b(?:video|v[ií]deo)\\s+(?:official|oficial)\\b",
    "\\blyrics?\\b",
    "(?:^|[-–—|•·]\\s*)letra\\b",
    "\\b(?:hd|hq|4k)\\b"
  ].join("|"),
  "gi"
);

// // ---------------------------------------------------------------------
// // 2. TEXTO: normalizar, limpiar títulos, similitud
// // ---------------------------------------------------------------------

const LETTER_MAP = { "ø": "o", "æ": "ae", "œ": "oe", "ß": "ss", "đ": "d", "ł": "l", "ð": "d", "þ": "th" };

// // minúsculas + sin tildes + sin signos → "Canción Ñ!" → "cancion n"
export function normalizeText(value) {
  return String(value ?? "")
    .toLocaleLowerCase("es")
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[øæœßđłðþ]/g, char => LETTER_MAP[char] || char)
    .replace(/['’`´]/g, "")
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

// // "Køddy G - Topic" / "KoddyGVEVO" / "Køddy G Oficial" → "Køddy G"
export function cleanArtist(value) {
  return String(value ?? "")
    .replace(/\s*-\s*topic$/i, "")
    .replace(/vevo$/i, "")
    .replace(/\s+(official|oficial)$/i, "")
    .replace(/\s+/g, " ")
    .trim();
}

// // Quita "(Video Oficial)", "[Lyrics]", "HD"… pero respeta el resto
export function cleanTitle(value) {
  return String(value ?? "")
    .replace(TITLE_NOISE_RE, " ")
    .replace(/\(\s*\)|\[\s*\]/g, " ")
    .replace(/\s*[|•·]\s*$/g, "")
    .replace(/^\s*[-–—|•·]\s*/g, "")
    .replace(/\s{2,}/g, " ")
    .replace(/\s+[-–—]\s*$/g, "")
    .trim();
}

// // Separa "Artista - Canción" cuando el título lo trae así.
// // Si el canal coincide con un lado, ese lado es el artista.
export function parseTitle(title, channel = "") {
  const clean = cleanTitle(title);
  const artistGuess = cleanArtist(channel);
  const parts = clean.split(/\s+[-–—]\s+/);
  if (parts.length >= 2) {
    const [left, ...rest] = parts;
    const right = rest.join(" - ");
    const nLeft = normalizeText(left);
    const nRight = normalizeText(right);
    const nArtist = normalizeText(artistGuess);
    // // "Canción - Remix" no es "Artista - Canción": el guion solo etiqueta la versión
    if (SUFFIX_ONLY_RE.test(nRight)) {
      return { artist: artistGuess, song: clean };
    }
    if (nArtist && nRight.includes(nArtist) && !nLeft.includes(nArtist)) {
      return { artist: right.trim(), song: left.trim() };
    }
    return { artist: left.trim(), song: right.trim() };
  }
  return { artist: artistGuess, song: clean };
}

// // "Canción (feat. X)" / "Canción [con Y]" → "Canción"
function stripFeatured(text) {
  return String(text ?? "").replace(/[([]\s*(?:feat|ft|featuring|con|with|prod)\b[^)\]]*[)\]]/gi, " ");
}

// // Clave "misma canción" aunque sean subidas distintas:
// // "Peli de Terror (Video Oficial)" y "PELI DE TERROR - Letra" → igual
export function songKey(track) {
  const title = track?.title || track?.name || "";
  const channel = track?.artist || track?.channel || track?.channelTitle || "";
  const { song } = parseTitle(title, channel);
  // // Solo se corta en feat/ft/prod: "con" es palabra normal en español
  const base = normalizeText(stripFeatured(song))
    .replace(/\b(feat|ft|featuring|prod)\b.*$/, "")
    .trim();
  return base || normalizeText(title);
}

export function artistKey(track) {
  const raw = typeof track === "string"
    ? track
    : track?.artist || track?.channel || track?.channelTitle || "";
  return normalizeText(cleanArtist(raw));
}

export function isVariant(track) {
  return VARIANT_RE.test(String(track?.title || ""));
}

export function isValidVideoId(value) {
  return typeof value === "string" && VIDEO_ID_RE.test(value);
}

// // Coeficiente de Dice con bigramas: 0 (nada) → 1 (igual).
// // Tolera tildes, mayúsculas y pequeñas diferencias; si uno contiene
// // al otro (título + artista pegados) no se hunde por las palabras extra.
export function similarity(a, b) {
  const x = normalizeText(a).replace(/\s/g, "");
  const y = normalizeText(b).replace(/\s/g, "");
  if (!x || !y) return 0;
  if (x === y) return 1;
  if (x.length < 2 || y.length < 2) return 0;
  const grams = new Map();
  for (let i = 0; i < x.length - 1; i++) {
    const g = x.slice(i, i + 2);
    grams.set(g, (grams.get(g) || 0) + 1);
  }
  let hits = 0;
  for (let i = 0; i < y.length - 1; i++) {
    const g = y.slice(i, i + 2);
    const n = grams.get(g) || 0;
    if (n > 0) { grams.set(g, n - 1); hits++; }
  }
  const dice = (2 * hits) / (x.length + y.length - 2);
  const [short, long] = x.length <= y.length ? [x, y] : [y, x];
  if (short.length >= 4 && long.includes(short)) {
    return Math.max(dice, 0.7 + 0.3 * (short.length / long.length));
  }
  return dice;
}

// // "A, B & C feat. D" → ["a", "b", "c", "d"]
function artistParts(value) {
  return String(value ?? "")
    .split(/\s*(?:,|&|\+|\bfeat\.?|\bft\.?|\bfeaturing\b|\by\b|\bx\b|\band\b|\bcon\b)\s*/i)
    .map(part => part.trim())
    .filter(Boolean);
}

// // Elige el mejor resultado de YouTube para una canción del Top 50.
// // Premia: título y artista parecidos, canales "- Topic"/VEVO (audio oficial),
// // duración casi igual. Castiga: covers, karaoke, slowed, 8D, mixes de horas…
// // salvo que se pidan. `duration` en segundos (opcional en ambos lados).
export function scoreSearchMatch(result, wanted) {
  const title = result?.title || result?.name || "";
  const channel = result?.channel || result?.artist || result?.channelTitle || "";
  const wantedTitle = wanted?.title || "";
  const wantedArtist = wanted?.artist || "";
  const nTitle = normalizeText(title);

  const titleSim = Math.max(
    similarity(cleanTitle(title), wantedTitle),
    similarity(parseTitle(title, channel).song, wantedTitle)
  );

  let artistSim = 0;
  const wantedParts = artistParts(wantedArtist);
  for (const part of wantedParts.length ? wantedParts : [wantedArtist]) {
    const nPart = normalizeText(part);
    if (!nPart) continue;
    artistSim = Math.max(
      artistSim,
      similarity(cleanArtist(channel), part),
      nTitle.includes(nPart) ? 0.9 : 0
    );
  }

  let score = titleSim * 10 + artistSim * 7;
  if (/-\s*topic$/i.test(channel) || /vevo$/i.test(channel)) score += 2;
  if (/\b(official|oficial)\b/i.test(title)) score += 1;
  if (VARIANT_RE.test(title) && !VARIANT_RE.test(wantedTitle)) score -= 6;
  if (NON_SONG_RE.test(title) && !NON_SONG_RE.test(wantedTitle)) score -= 5;
  if (result?.videoId) score += 1;

  const wantedDuration = Number(wanted?.duration);
  const resultDuration = Number(result?.duration);
  if (wantedDuration > 0 && resultDuration > 0) {
    const diff = Math.abs(wantedDuration - resultDuration);
    if (diff <= 3) score += 2;
    else if (diff <= 8) score += 1;
    else if (diff > 45) score -= 3;
  }
  return score;
}

// // ---------------------------------------------------------------------
// // 3. UTILIDADES
// // ---------------------------------------------------------------------

function now() { return Date.now(); }

function decay(value, since, halfLife = TASTE_HALF_LIFE) {
  if (!value) return 0;
  const age = Math.max(0, now() - (since || 0));
  return value * Math.pow(0.5, age / halfLife);
}

function clamp(value, min, max) { return Math.min(max, Math.max(min, value)); }

function num(value, min = 0, max = 1e9, fallback = 0) {
  const parsed = typeof value === "number" ? value : Number(value);
  return Number.isFinite(parsed) ? clamp(parsed, min, max) : fallback;
}

function counter(value) { return Math.round(num(value, 0, 1e6)); }

function text(value, max) { return String(value ?? "").slice(0, max); }

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

// // Mapas sin prototipo: un artista llamado "constructor" no puede
// // tocar Object ni heredar propiedades.
function createMap() { return Object.create(null); }

// // Fisher–Yates: barajado uniforme (sin sesgo)
export function fisherYates(list, random = Math.random) {
  const out = [...list];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

function safeRead(storage, key, fallback) {
  try {
    const raw = storage?.getItem(key);
    return raw ? JSON.parse(raw) : fallback;
  } catch { return fallback; }
}

function safeWrite(storage, key, value) {
  try { storage?.setItem(key, JSON.stringify(value)); return true; }
  catch { return false; } // // cuota llena o modo privado: la música sigue
}

function getLocal() { try { return window.localStorage; } catch { return null; } }
function getSession() { try { return window.sessionStorage; } catch { return null; } }

// // Todo lo que viene de localStorage o de un archivo importado se
// // reconstruye campo a campo: un dato corrupto no puede romper el ranking.
function sanitizeTracks(source) {
  const out = createMap();
  if (!isPlainObject(source)) return out;
  let count = 0;
  for (const [id, raw] of Object.entries(source)) {
    if (count >= MAX_TRACKS * 2) break;
    if (!isValidVideoId(id) || !isPlainObject(raw)) continue;
    out[id] = {
      plays: counter(raw.plays),
      completes: counter(raw.completes),
      skips: counter(raw.skips),
      fastSkips: counter(raw.fastSkips),
      likes: counter(raw.likes),
      score: num(raw.score, -20, 40),
      last: num(raw.last, 0, now() + DAY),
      title: text(raw.title, 120),
      artist: text(raw.artist, 80),
      key: text(raw.key, 80)
    };
    count++;
  }
  return out;
}

function sanitizeArtists(source) {
  const out = createMap();
  if (!isPlainObject(source)) return out;
  let count = 0;
  for (const [key, raw] of Object.entries(source)) {
    if (count >= MAX_ARTISTS * 2) break;
    if (!key || key.length > 80 || !isPlainObject(raw)) continue;
    out[key] = {
      score: num(raw.score, -20, 60),
      plays: counter(raw.plays),
      skips: counter(raw.skips),
      last: num(raw.last, 0, now() + DAY),
      name: text(raw.name, 80)
    };
    count++;
  }
  return out;
}

function sanitizeBlocked(source) {
  const out = createMap();
  if (!isPlainObject(source)) return out;
  const t = now();
  for (const [id, until] of Object.entries(source)) {
    const value = Number(until);
    if (isValidVideoId(id) && Number.isFinite(value) && value > t) out[id] = value;
  }
  return out;
}

function sanitizeSettings(source) {
  const out = { ...DEFAULT_SETTINGS };
  if (!isPlainObject(source)) return out;
  for (const [key, fallback] of Object.entries(DEFAULT_SETTINGS)) {
    const value = source[key];
    if (typeof fallback === "boolean" && typeof value === "boolean") out[key] = value;
    else if (typeof fallback === "number" && Number.isFinite(value)) out[key] = clamp(value, 0, 1);
  }
  return out;
}

function newTrackEntry() {
  return { plays: 0, completes: 0, skips: 0, fastSkips: 0, likes: 0, score: 0, last: 0, title: "", artist: "", key: "" };
}

const COUNTER_FIELDS = ["plays", "completes", "skips", "fastSkips", "likes"];

// // ---------------------------------------------------------------------
// // 4. CEREBRO: perfil de gusto + sesión
// // ---------------------------------------------------------------------

export class ShunelBrain {
  constructor() {
    const data = safeRead(getLocal(), STORAGE_KEY, null);
    this.tracks = sanitizeTracks(data?.tracks);
    this.artists = sanitizeArtists(data?.artists);
    this.blocked = sanitizeBlocked(data?.blocked);
    this.settings = sanitizeSettings(data?.settings);
    this.epoch = num(data?.epoch, 0, now() + DAY);

    // // La sesión vive en sessionStorage: se reinicia al cerrar la app
    const session = safeRead(getSession(), SESSION_KEY, []);
    this.session = Array.isArray(session)
      ? session.filter(isPlainObject).slice(-MAX_SESSION)
      : [];

    this.saveTimer = null;
    this.dirty = false;
    this.skipMerge = false;
    this.pruneBlocked();
    this.bindLifecycle();
  }

  // // 4.1 Persistencia con debounce (máximo una escritura cada 1.5 s)
  save(immediate = false) {
    clearTimeout(this.saveTimer);
    this.saveTimer = null;
    this.dirty = true;
    if (immediate) {
      this.writeNow();
    } else {
      this.saveTimer = setTimeout(() => {
        this.saveTimer = null;
        this.writeNow();
      }, SAVE_DELAY);
    }
  }

  // // Escribe lo pendiente ya (al cerrar la pestaña o esconder la app)
  flush() {
    clearTimeout(this.saveTimer);
    this.saveTimer = null;
    if (this.dirty) this.writeNow();
  }

  writeNow() {
    this.dirty = false;
    const merge = !this.skipMerge;
    this.skipMerge = false;
    if (merge) this.mergeStored();
    this.prune();

    const payload = () => ({
      v: DATA_VERSION,
      epoch: this.epoch,
      tracks: this.tracks,
      artists: this.artists,
      blocked: this.blocked,
      settings: this.settings
    });

    // // Si la cuota está llena, se recorta más y se reintenta una vez
    if (!safeWrite(getLocal(), STORAGE_KEY, payload())) {
      this.prune(0.6);
      safeWrite(getLocal(), STORAGE_KEY, payload());
    }
    safeWrite(getSession(), SESSION_KEY, this.session.slice(-MAX_SESSION));
  }

  // // Varias pestañas: gana el dato más reciente de cada canción/artista,
  // // en vez de que la última pestaña en escribir borre a las demás.
  mergeStored() {
    const stored = safeRead(getLocal(), STORAGE_KEY, null);
    if (!isPlainObject(stored)) return;

    const epoch = num(stored.epoch, 0, now() + DAY);
    if (epoch > this.epoch) {
      // // Otra pestaña hizo reset o importó: se adopta su estado completo
      this.tracks = sanitizeTracks(stored.tracks);
      this.artists = sanitizeArtists(stored.artists);
      this.blocked = sanitizeBlocked(stored.blocked);
      this.epoch = epoch;
      return;
    }

    const tracks = sanitizeTracks(stored.tracks);
    for (const [id, entry] of Object.entries(tracks)) {
      const mine = this.tracks[id];
      if (!mine || entry.last > mine.last) this.tracks[id] = entry;
    }

    const artists = sanitizeArtists(stored.artists);
    for (const [key, entry] of Object.entries(artists)) {
      const mine = this.artists[key];
      if (!mine || entry.last > mine.last) this.artists[key] = entry;
    }

    const blocked = sanitizeBlocked(stored.blocked);
    for (const [id, until] of Object.entries(blocked)) {
      if (until > (this.blocked[id] || 0)) this.blocked[id] = until;
    }
  }

  bindLifecycle() {
    if (typeof window === "undefined" || typeof window.addEventListener !== "function") return;
    this.onHide = () => this.flush();
    this.onVisibility = () => {
      if (typeof document !== "undefined" && document.visibilityState === "hidden") this.flush();
    };
    this.onStorage = event => {
      if (event.key === STORAGE_KEY) this.mergeStored();
    };
    window.addEventListener("pagehide", this.onHide);
    window.addEventListener("storage", this.onStorage);
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", this.onVisibility);
    }
  }

  // // Libera listeners y guarda lo pendiente (útil en tests y en HMR)
  dispose() {
    this.flush();
    if (typeof window !== "undefined" && typeof window.removeEventListener === "function") {
      window.removeEventListener("pagehide", this.onHide);
      window.removeEventListener("storage", this.onStorage);
    }
    if (typeof document !== "undefined") {
      document.removeEventListener("visibilitychange", this.onVisibility);
    }
  }

  // // 4.2 Recorta lo menos relevante cuando se pasa del límite
  prune(factor = 1) {
    const t = now();
    const trim = (map, max) => {
      // // Lo viejo sin likes ya no pesa nada (decay ≈ 0): fuera
      for (const key of Object.keys(map)) {
        const entry = map[key];
        if (!entry.likes && t - (entry.last || 0) > STALE_AFTER) delete map[key];
      }
      const limit = Math.max(1, Math.floor(max * factor));
      const keys = Object.keys(map);
      if (keys.length <= limit) return;
      const weight = key => Math.abs(decay(map[key].score, map[key].last)) + (map[key].likes ? 5 : 0);
      keys
        .sort((a, b) => weight(a) - weight(b) || (map[a].last || 0) - (map[b].last || 0))
        .slice(0, keys.length - limit)
        .forEach(key => delete map[key]);
    };
    trim(this.tracks, MAX_TRACKS);
    trim(this.artists, MAX_ARTISTS);
    this.pruneBlocked();
  }

  pruneBlocked() {
    const t = now();
    for (const [id, until] of Object.entries(this.blocked)) {
      if (!(until > t)) delete this.blocked[id];
    }
    const ids = Object.keys(this.blocked);
    if (ids.length > MAX_BLOCKED) {
      ids
        .sort((a, b) => this.blocked[a] - this.blocked[b])
        .slice(0, ids.length - MAX_BLOCKED)
        .forEach(id => delete this.blocked[id]);
    }
  }

  // // 4.3 Señales
  applySignal(track, delta, extra = {}) {
    const id = track?.videoId;
    if (!isValidVideoId(id)) return;
    const t = now();
    const entry = this.tracks[id] || newTrackEntry();
    entry.score = clamp(decay(entry.score, entry.last) + num(delta, -50, 50), -20, 40);
    entry.title = text(track.title, 120);
    entry.artist = text(cleanArtist(track.artist || track.channel || track.channelTitle || ""), 80);
    entry.key = text(songKey(track), 80);
    entry.last = t;
    for (const field of COUNTER_FIELDS) {
      if (extra[field]) entry[field] = Math.max(0, (entry[field] || 0) + extra[field]);
    }
    this.tracks[id] = entry;

    const aKey = artistKey(track);
    if (aKey && aKey.length <= 80) {
      const artist = this.artists[aKey] || { score: 0, plays: 0, skips: 0, last: 0, name: entry.artist };
      artist.score = clamp(decay(artist.score, artist.last) + delta * 0.5, -20, 60);
      artist.last = t;
      artist.name = entry.artist || artist.name;
      if (extra.plays) artist.plays += extra.plays;
      if (extra.skips || extra.fastSkips) artist.skips += 1;
      this.artists[aKey] = artist;
    }
    this.save();
  }

  // // Se llama al terminar/cambiar una canción con cuánto se escuchó.
  // // `source` (opcional): "autoplay", "manual", "search"… sirve para medir
  // // cuánto acepta el usuario lo que el cerebro le pone.
  recordListen(track, { listened = 0, duration = 0, reason = "switch", source = "" } = {}) {
    if (!isValidVideoId(track?.videoId)) return null;

    const length = num(duration, 0, 24 * 3600);
    const heard = length > 0 ? num(listened, 0, length) : num(listened, 0, 24 * 3600);
    const ratio = length > 0 ? heard / length : 0;
    const t = now();

    // // Los reproductores disparan "ended" y "switch" casi a la vez:
    // // la misma canción no se cuenta dos veces.
    const previous = this.session[this.session.length - 1];
    if (previous && previous.videoId === track.videoId && t - previous.at < DUPLICATE_WINDOW) {
      return previous.outcome;
    }

    let outcome = "partial";
    let delta = 0;
    const extra = {};

    if (reason === "error") {
      outcome = "error";
    } else if (reason === "ended" || ratio >= COMPLETE_RATIO) {
      outcome = "complete";
      delta = SIGNAL.complete;
      extra.completes = 1;
    } else if (reason === "skip" || reason === "switch") {
      if (heard < FAST_SKIP) { outcome = "fastSkip"; delta = SIGNAL.fastSkip; extra.fastSkips = 1; }
      else if (heard < SHORT_SKIP) { outcome = "shortSkip"; delta = SIGNAL.shortSkip; extra.skips = 1; }
      else {
        // // Pasar de la mitad de la canción no es rechazarla
        outcome = "lateSkip";
        delta = ratio >= HALF_RATIO ? SIGNAL.lateSkipGood : SIGNAL.lateSkip;
        extra.skips = 1;
      }
      // // Cambiar de canción a mano (no "siguiente") castiga la mitad
      if (reason === "switch") delta *= 0.5;
    }

    // // Regla de Spotify: cuenta como reproducción desde 30 s
    if (heard >= SHORT_SKIP) extra.plays = 1;

    // // Saltar una canción que ya marcaste con like pesa mucho menos
    const known = this.tracks[track.videoId];
    if (delta < 0 && known?.likes > 0) delta *= 0.4;

    // // Volver a escuchar completa la misma canción en la sesión = señal
    // // muy positiva, con rendimientos decrecientes (sin inflar un loop)
    const key = songKey(track);
    if (key && outcome === "complete") {
      const replays = this.session.filter(item =>
        item.key === key && (item.outcome === "complete" || item.outcome === "lateSkip")
      ).length;
      if (replays >= 1) delta += SIGNAL.replay * (replays === 1 ? 1 : 0.25);
    }

    if (delta || Object.keys(extra).length) this.applySignal(track, delta, extra);

    this.session.push({
      videoId: track.videoId,
      key,
      artist: artistKey(track),
      at: t,
      outcome,
      listened: Math.round(heard),
      source: text(source, 20)
    });
    if (this.session.length > MAX_SESSION) this.session.splice(0, this.session.length - MAX_SESSION);
    this.save();
    return outcome;
  }

  recordLike(track, liked) {
    this.applySignal(track, liked ? SIGNAL.like : SIGNAL.unlike, { likes: liked ? 1 : -1 });
  }

  // // 4.4 Videos que YouTube no deja reproducir (error 100/101/150)
  block(videoId, ms = 7 * DAY) {
    if (!isValidVideoId(videoId)) return;
    const until = now() + num(ms, 0, 365 * DAY);
    this.blocked[videoId] = Math.max(this.blocked[videoId] || 0, until);
    this.pruneBlocked();
    this.save();
  }

  // // Tiempo de bloqueo según el código de error de la API de YouTube:
  // // 100 = eliminado, 101/150 = sin permiso para insertar, 5 = fallo temporal
  blockForError(videoId, code) {
    const ms = BLOCK_BY_ERROR.get(Number(code)) ?? HOUR;
    this.block(videoId, ms);
    return ms;
  }

  isBlocked(videoId) {
    const until = this.blocked[videoId];
    return Boolean(until && until > now());
  }

  // // 4.5 Consultas
  trackAffinity(track) {
    const entry = this.tracks[track?.videoId];
    const artist = this.artists[artistKey(track)];
    return decay(entry?.score || 0, entry?.last) + decay(artist?.score || 0, artist?.last) * 0.6;
  }

  playedRecently(track, windowMs = 90 * MINUTE) {
    const key = songKey(track);
    const t = now();
    const id = track?.videoId;
    if (this.session.some(item =>
      ((id && item.videoId === id) || (key && item.key === key)) &&
      item.outcome !== "error" &&
      t - item.at < windowMs
    )) return true;
    const entry = this.tracks[id];
    return Boolean(entry && t - entry.last < windowMs && (entry.plays || entry.completes));
  }

  // // ¿El usuario rechaza este artista en esta sesión? (2+ saltos rápidos)
  artistRejected(track) {
    const aKey = artistKey(track);
    if (!aKey) return false;
    return this.session.filter(item => item.artist === aKey && item.outcome === "fastSkip").length >= 2;
  }

  sessionArtists(limit = 6) {
    const out = [];
    for (let i = this.session.length - 1; i >= 0 && out.length < limit; i--) {
      const item = this.session[i];
      if (["fastSkip", "shortSkip", "error"].includes(item.outcome) || !item.artist) continue;
      if (!out.includes(item.artist)) out.push(item.artist);
    }
    return out;
  }

  topArtists(limit = 5) {
    return Object.values(this.artists)
      .map(a => ({ name: a.name, score: decay(a.score, a.last) }))
      .filter(a => a.name && a.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, limit)
      .map(a => a.name);
  }

  // // Ritmo de la sesión: si salta mucho, lo que suena no está funcionando
  momentum(window = 6) {
    const recent = this.session.slice(-window).filter(item => item.outcome !== "error");
    if (!recent.length) return { size: 0, skipRate: 0, completeRate: 0 };
    const skipped = recent.filter(i => i.outcome === "fastSkip" || i.outcome === "shortSkip").length;
    const completed = recent.filter(i => i.outcome === "complete").length;
    return {
      size: recent.length,
      skipRate: skipped / recent.length,
      completeRate: completed / recent.length
    };
  }

  // // ---------------------------------------------------------------------
  // // 5. RANKING DE AUTOPLAY ("Infinity" estilo Apple Music)
  // // candidates: [{ track, source: "recs"|"favorites"|"library"|"history"|"radio", rank, total? }]
  // // Devuelve pistas con `autoplayReason` ("same-artist", "session",
  // // "discovery", "favorite", "similar") para explicar el "por qué suena".
  // // ---------------------------------------------------------------------
  rankCandidates(candidates, seed, { limit = 5, exclude = [], explore = 0.15, discovery = null, random = Math.random } = {}) {
    const list = Array.isArray(candidates) ? candidates : [];
    const excluded = Array.isArray(exclude) ? exclude : [];
    const seedArtist = artistKey(seed);
    const seedKey = songKey(seed);
    const seedVariant = isVariant(seed);
    const sessionArtists = this.sessionArtists();
    const excludeIds = new Set(excluded.map(t => t?.videoId).filter(Boolean));
    const excludeKeys = new Set(excluded.map(t => songKey(t)).filter(Boolean));
    const sourceWeight = new Map([["recs", 1], ["radio", 1], ["favorites", 0.8], ["library", 0.6], ["history", 0.45]]);

    // // Si el usuario está saltando mucho, cambiar de rumbo: menos "más de lo
    // // mismo" y más exploración
    const momentum = this.momentum();
    const struggling = momentum.size >= 3 && momentum.skipRate >= 0.5;
    const exploreRate = clamp(num(explore, 0, 1, 0.15) + (struggling ? 0.2 : 0), 0, 0.6);
    const seedBonus = struggling ? 0.2 : 0.6;
    const discoveryRate = clamp(discovery ?? this.settings.discovery ?? 0.2, 0, 1);

    // // Cuántos candidatos trae cada fuente (para el bonus por posición)
    const sourceTotals = new Map();
    for (const item of list) {
      if (item?.source) sourceTotals.set(item.source, (sourceTotals.get(item.source) || 0) + 1);
    }

    // // 5.1 Filtrar + puntuar
    const seen = new Set();
    const fresh = [];
    const recentOnly = [];
    for (const item of list) {
      const track = item?.track;
      const id = track?.videoId;
      if (!isValidVideoId(id)) continue;
      const key = songKey(track);
      if (id === seed?.videoId || (key && key === seedKey)) continue;
      if (seen.has(id) || (key && seen.has(`k:${key}`))) continue;
      if (excludeIds.has(id) || (key && excludeKeys.has(key))) continue;
      if (this.isBlocked(id)) continue;
      const entry = this.tracks[id];
      if (entry && (entry.fastSkips || 0) >= 2 && decay(entry.score, entry.last) < -2) continue;
      seen.add(id);
      if (key) seen.add(`k:${key}`);

      const aKey = artistKey(track);
      const artistEntry = aKey ? this.artists[aKey] : null;
      const affinity = this.trackAffinity(track);
      const total = Number.isFinite(item.total) && item.total > 0 ? item.total : sourceTotals.get(item.source) || 0;

      let score = sourceWeight.get(item.source) ?? 0.5;
      if (Number.isFinite(item.rank) && total > 0) score += 0.5 * (1 - clamp(item.rank / total, 0, 1));

      let reason = "similar";
      if (aKey && aKey === seedArtist) { score += seedBonus; reason = "same-artist"; }  // // se queda en el estilo
      else if (aKey && sessionArtists.includes(aKey)) { score += 0.3; reason = "session"; } // // coherente con la sesión
      score += clamp(affinity, -6, 10) * 0.08;
      if (!entry) score += 0.25;                                  // // novedad: algo que no has oído
      const freshArtist = Boolean(aKey) && !artistEntry;
      if (freshArtist) {
        score += 0.2;                                             // // artista nuevo para ti
        if (reason === "similar") reason = "discovery";
      } else if (reason === "similar" && affinity > 2) {
        reason = "favorite";
      }
      if (this.artistRejected(track)) score -= 1.2;
      if (isVariant(track) && !seedVariant) score -= 0.8;

      const candidate = { track, score, artist: aKey, source: item.source, reason, fresh: freshArtist };
      if (this.playedRecently(track)) {
        // // No se descarta del todo: con catálogos chicos Shunel no se queda mudo
        candidate.score -= 1.5;
        recentOnly.push(candidate);
      } else {
        fresh.push(candidate);
      }
    }

    // // 5.2 Re-ranking por diversidad (estilo MMR): castiga repetir artista
    const lastArtists = this.session.slice(-3).map(s => s.artist);
    const picked = [];
    const pool = (fresh.length >= limit ? fresh : [...fresh, ...recentOnly]).sort((a, b) => b.score - a.score);
    const targetFresh = Math.round(limit * discoveryRate);
    let freshPicked = 0;

    while (picked.length < limit && pool.length) {
      const remaining = limit - picked.length;
      // // 5.3 Cuota de descubrimiento: si faltan artistas nuevos para llegar
      // // a la meta, los últimos huecos se reservan para ellos
      const mustFresh = (targetFresh - freshPicked) >= remaining && pool.some(c => c.fresh);

      let bestIndex = -1;
      let bestValue = -Infinity;
      for (let i = 0; i < pool.length; i++) {
        const c = pool[i];
        if (mustFresh && !c.fresh) continue;
        let redundancy = 0;
        if (picked.length && picked[picked.length - 1].artist === c.artist) redundancy += 1;
        redundancy += picked.filter(p => p.artist === c.artist).length * 0.5;
        if (lastArtists.includes(c.artist)) redundancy += 0.3;
        const value = c.score - 0.7 * redundancy;
        if (value > bestValue) { bestValue = value; bestIndex = i; }
      }

      // // 5.4 Exploración (epsilon-greedy): a veces una opción de la mitad alta
      if (!mustFresh && pool.length > 3 && random() < exploreRate) {
        bestIndex = Math.floor(random() * Math.ceil(pool.length / 2));
      }

      if (bestIndex < 0) break;
      const [chosen] = pool.splice(bestIndex, 1);
      if (chosen.fresh) freshPicked++;
      picked.push(chosen);
    }

    return picked.map(p => ({
      ...p.track,
      source: "autoplay",
      autoplaySource: p.source,
      autoplayReason: p.reason
    }));
  }

  // // ---------------------------------------------------------------------
  // // 6. SHUFFLE INTELIGENTE
  // // 2014: reparte cada artista con desfase aleatorio + jitter.
  // // 2025: genera N secuencias y elige la más "fresca".
  // // ---------------------------------------------------------------------
  spreadShuffle(tracks, random = Math.random) {
    const groups = new Map();
    for (const track of tracks) {
      const key = artistKey(track) || `_${track.videoId}`;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(track);
    }
    const placed = [];
    for (const group of groups.values()) {
      const songs = fisherYates(group, random);
      const n = songs.length;
      const spacing = 1 / n;
      const offset = random() * spacing;
      songs.forEach((track, i) => {
        const jitter = (random() - 0.5) * spacing * 0.2;
        placed.push({ track, pos: offset + i * spacing + jitter });
      });
    }
    return placed.sort((a, b) => a.pos - b.pos).map(p => p.track);
  }

  freshness(order) {
    const t = now();
    let penalty = 0;
    const head = order.slice(0, 12);
    head.forEach((track, index) => {
      const entry = this.tracks[track.videoId];
      const recent = this.session.some(s => s.videoId === track.videoId);
      const age = entry?.last ? t - entry.last : Infinity;
      const recency = recent ? 1 : Number.isFinite(age) ? Math.exp(-age / (6 * HOUR)) : 0;
      penalty += recency / (index + 1);

      // // El mismo artista dos veces seguidas se nota mucho al principio
      const previous = head[index - 1];
      const aKey = artistKey(track);
      if (previous && aKey && aKey === artistKey(previous)) penalty += 1;
    });
    return -penalty;
  }

  // // `first`: videoId que debe quedar de primero (la canción que ya suena)
  smartShuffle(tracks, { candidates = 8, random = Math.random, first = null } = {}) {
    const seenIds = new Set();
    const list = (Array.isArray(tracks) ? tracks : []).filter(track => {
      const id = track?.videoId;
      if (!id || seenIds.has(id) || this.isBlocked(id)) return false;
      seenIds.add(id);
      return true;
    });

    let pinned = null;
    let rest = list;
    if (first) {
      const index = list.findIndex(track => track.videoId === first);
      if (index >= 0) {
        pinned = list[index];
        rest = list.filter((_, i) => i !== index);
      }
    }

    if (rest.length < 3) {
      const small = fisherYates(rest, random);
      return pinned ? [pinned, ...small] : small;
    }

    let best = null;
    let bestScore = -Infinity;
    for (let i = 0; i < Math.max(1, candidates); i++) {
      const order = this.spreadShuffle(rest, random);
      const score = this.freshness(order);
      if (score > bestScore) { bestScore = score; best = order; }
    }
    return pinned ? [pinned, ...best] : best;
  }

  // // ---------------------------------------------------------------------
  // // 7. AJUSTES, MÉTRICAS Y DIAGNÓSTICO
  // // ---------------------------------------------------------------------
  setSetting(name, value) {
    if (!Object.prototype.hasOwnProperty.call(DEFAULT_SETTINGS, name)) return false;
    const fallback = DEFAULT_SETTINGS[name];
    if (typeof fallback === "boolean") {
      if (typeof value !== "boolean") return false;
      this.settings[name] = value;
    } else {
      if (!Number.isFinite(value)) return false;
      this.settings[name] = clamp(value, 0, 1);
    }
    this.save();
    return true;
  }

  // // Métricas de producto de la sesión actual: lo que se mide, se mejora
  metrics() {
    const items = this.session.filter(item => item.outcome !== "error");
    const total = items.length;
    const count = outcomes => items.filter(i => outcomes.includes(i.outcome)).length;
    const autoplay = items.filter(i => i.source === "autoplay");
    const accepted = autoplay.filter(i => !["fastSkip", "shortSkip"].includes(i.outcome)).length;
    return {
      tracks: total,
      completionRate: total ? count(["complete"]) / total : 0,
      skipRate: total ? count(["fastSkip", "shortSkip"]) / total : 0,
      fastSkipRate: total ? count(["fastSkip"]) / total : 0,
      autoplayAcceptance: autoplay.length ? accepted / autoplay.length : null,
      listenedMinutes: Math.round(items.reduce((sum, i) => sum + (i.listened || 0), 0) / 60)
    };
  }

  // // Resumen de todo el perfil (base para un "Wrapped" propio)
  recap(limit = 5) {
    const entries = Object.entries(this.tracks).map(([videoId, e]) => ({ videoId, ...e }));
    const weight = e => (e.plays || 0) + (e.completes || 0) + (e.likes || 0) * 2;
    const topTracks = entries
      .filter(e => weight(e) > 0)
      .sort((a, b) => weight(b) - weight(a))
      .slice(0, limit)
      .map(e => ({ videoId: e.videoId, title: e.title, artist: e.artist, plays: e.plays, likes: e.likes }));
    const topByPlays = Object.values(this.artists)
      .filter(a => a.name && a.plays > 0)
      .sort((a, b) => b.plays - a.plays)
      .slice(0, limit)
      .map(a => ({ name: a.name, plays: a.plays }));
    const plays = entries.reduce((sum, e) => sum + (e.plays || 0), 0);
    const skips = entries.reduce((sum, e) => sum + (e.skips || 0) + (e.fastSkips || 0), 0);
    return {
      totalPlays: plays,
      totalLikes: entries.reduce((sum, e) => sum + (e.likes || 0), 0),
      skipRate: plays + skips ? skips / (plays + skips) : 0,
      topTracks,
      topArtists: topByPlays
    };
  }

  stats() {
    return {
      tracks: Object.keys(this.tracks).length,
      artists: Object.keys(this.artists).length,
      blocked: Object.keys(this.blocked).length,
      session: this.session.length,
      topArtists: this.topArtists(5),
      settings: { ...this.settings }
    };
  }

  exportData() {
    return {
      v: DATA_VERSION,
      tracks: { ...this.tracks },
      artists: { ...this.artists },
      settings: { ...this.settings }
    };
  }

  // // Reemplaza el perfil por el del archivo, pero reconstruido campo a campo:
  // // un JSON ajeno o dañado no puede meter datos inválidos.
  importData(data) {
    if (!isPlainObject(data)) return false;
    const hasTracks = isPlainObject(data.tracks);
    const hasArtists = isPlainObject(data.artists);
    const hasSettings = isPlainObject(data.settings);
    if (!hasTracks && !hasArtists && !hasSettings) return false;

    if (hasTracks) this.tracks = sanitizeTracks(data.tracks);
    if (hasArtists) this.artists = sanitizeArtists(data.artists);
    if (hasSettings) this.settings = sanitizeSettings({ ...this.settings, ...data.settings });

    this.epoch = Math.max(now(), this.epoch + 1);
    this.skipMerge = true;
    this.save(true);
    return true;
  }

  reset() {
    this.tracks = createMap();
    this.artists = createMap();
    this.blocked = createMap();
    this.session = [];
    this.epoch = Math.max(now(), this.epoch + 1);
    this.skipMerge = true;
    this.save(true);
  }
}
