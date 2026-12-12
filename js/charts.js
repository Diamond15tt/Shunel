
/* ==========================================================================
   SHUNEL — COSTA RICA TOP 50
   Frontend Chart Controller v5.0

   Compatible con:
   - app.js
   - searchTracks()
   - playChartTrack()
   - /api/charts/cr

   Características:
   - Caché local stale-while-revalidate.
   - Validación estricta de respuestas.
   - Timeout y reintentos con backoff y jitter.
   - Respeta Retry-After.
   - Control de solicitudes simultáneas.
   - Protección contra respuestas antiguas.
   - Actualización automática y manual.
   - Pausa cuando la pestaña está oculta.
   - Recuperación al volver a tener conexión.
   - Renderizado seguro mediante textContent.
   - Navegación por teclado y accesibilidad.
   - Compatibilidad con Safari/iOS.
   - Una instancia por contenedor.
   - Limpieza completa mediante destroy().
   ========================================================================== */


/* ==========================================================================
   CONFIGURATION
========================================================================== */

const CONFIG = Object.freeze({
  endpoint: "/api/charts/cr",

  refreshInterval: 60 * 60 * 1000,
  errorRetryInterval: 2 * 60 * 1000,

  timeout: 10000,
  maxAttempts: 3,

  retryBase: 800,
  retryMax: 8000,
  retryAfterMax: 30000,

  maxTracks: 50,
  maxResponseSize: 512 * 1024,

  cacheKey: "shunel:chart:cr:v2",
  cacheVersion: 2,
  cacheMaxAge: 24 * 60 * 60 * 1000,

  playNoticeDuration: 5000,
  skeletonRows: 8,

  sourceUrl:
    "https://kworb.net/spotify/country/cr_daily.html",

  retryableStatuses: new Set([
    408, 425, 429, 500, 502, 503, 504
  ])
});

const STYLE_ID = "shunel-chart-styles";

const instances = new WeakMap();

const streamsFormatter = new Intl.NumberFormat("es-CR");

const dateFormatter = new Intl.DateTimeFormat("es-CR", {
  day: "numeric",
  month: "short",
  year: "numeric"
});

const timeFormatter = new Intl.DateTimeFormat("es-CR", {
  hour: "2-digit",
  minute: "2-digit"
});


/* ==========================================================================
   GENERAL HELPERS
========================================================================== */

function safeText(value) {
  return String(value ?? "");
}

function isObject(value) {
  return (
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value)
  );
}

function normalizeNumber(value, fallback = NaN) {
  if (
    value === null ||
    value === undefined ||
    value === "" ||
    typeof value === "boolean"
  ) {
    return fallback;
  }

  const normalized = typeof value === "string"
    ? value.trim().replace(/[\s,]/g, "")
    : value;

  if (normalized === "") return fallback;

  const number = Number(normalized);

  return Number.isFinite(number)
    ? number
    : fallback;
}

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function isValidDate(value) {
  return (
    value instanceof Date &&
    Number.isFinite(value.getTime())
  );
}

function formatStreams(value) {
  const number = normalizeNumber(value);

  if (!Number.isFinite(number) || number <= 0) {
    return "Reproducciones no disponibles";
  }

  return `${streamsFormatter.format(number)} reproducciones`;
}

function formatChartDate(value) {
  const text = safeText(value).trim();

  if (!text) return "";

  const match = /^(\d{4})[-/.](\d{2})[-/.](\d{2})/.exec(text);

  let date;

  if (match) {
    const year = Number(match[1]);
    const month = Number(match[2]);
    const day = Number(match[3]);

    date = new Date(year, month - 1, day);

    if (
      date.getFullYear() !== year ||
      date.getMonth() !== month - 1 ||
      date.getDate() !== day
    ) {
      return text;
    }
  } else {
    date = new Date(text);
  }

  return isValidDate(date)
    ? dateFormatter.format(date)
    : text;
}

function formatTime(timestamp) {
  const date = new Date(timestamp);

  return isValidDate(date)
    ? timeFormatter.format(date)
    : "";
}

function createElement(tag, className = "", text) {
  const element = document.createElement(tag);

  if (className) {
    element.className = className;
  }

  if (text !== undefined) {
    element.textContent = safeText(text);
  }

  return element;
}


/* ==========================================================================
   MOVEMENT NORMALIZATION
========================================================================== */

function resolveMovement(track, rank) {
  const explicit = safeText(track?.movementType)
    .trim()
    .toLowerCase();

  if (explicit === "new") {
    return {
      type: "new",
      movement: 0
    };
  }

  if (explicit === "reentry") {
    return {
      type: "reentry",
      movement: 0
    };
  }

  const previous = normalizeNumber(
    track?.previousPosition
  );

  let movement = normalizeNumber(track?.movement);

  if (
    !Number.isFinite(movement) &&
    Number.isFinite(previous) &&
    previous > 0
  ) {
    movement = previous - rank;
  }

  if (!Number.isFinite(movement)) {
    movement = 0;
  }

  if (explicit === "up") {
    return {
      type: "up",
      movement: Math.abs(movement)
    };
  }

  if (explicit === "down") {
    return {
      type: "down",
      movement: -Math.abs(movement)
    };
  }

  if (explicit === "stable") {
    return {
      type: "stable",
      movement: 0
    };
  }

  if (movement > 0) {
    return {
      type: "up",
      movement
    };
  }

  if (movement < 0) {
    return {
      type: "down",
      movement
    };
  }

  return {
    type: "stable",
    movement: 0
  };
}

function movementLabel(track) {
  const amount = Math.abs(track.movement);

  switch (track.movementType) {
    case "new":
      return "NUEVA";

    case "reentry":
      return "REGRESA";

    case "up":
      return amount > 0 ? `↑ ${amount}` : "↑";

    case "down":
      return amount > 0 ? `↓ ${amount}` : "↓";

    default:
      return "—";
  }
}

function movementText(track) {
  const amount = Math.abs(track.movement);

  const places = amount === 1
    ? "puesto"
    : "puestos";

  switch (track.movementType) {
    case "new":
      return "Nueva entrada";

    case "reentry":
      return "Regresa al ranking";

    case "up":
      return amount > 0
        ? `Sube ${amount} ${places}`
        : "Sube";

    case "down":
      return amount > 0
        ? `Baja ${amount} ${places}`
        : "Baja";

    default:
      return "Sin cambios";
  }
}

function movementClass(track) {
  switch (track.movementType) {
    case "new":
    case "reentry":
      return "is-new";

    case "up":
      return "is-up";

    case "down":
      return "is-down";

    default:
      return "is-stable";
  }
}


/* ==========================================================================
   TRACK NORMALIZATION
========================================================================== */

function normalizeTrack(track, index) {
  if (!isObject(track)) {
    return null;
  }

  const artist = safeText(track.artist).trim();
  const title = safeText(track.title).trim();

  if (!artist || !title) {
    return null;
  }

  const rawRank = normalizeNumber(
    track.rank,
    index + 1
  );

  if (
    !Number.isInteger(rawRank) ||
    rawRank < 1 ||
    rawRank > CONFIG.maxTracks
  ) {
    return null;
  }

  const rank = rawRank;

  const movementData = resolveMovement(track, rank);

  const streams = normalizeNumber(track.streams);

  const previousPosition = normalizeNumber(
    track.previousPosition,
    0
  );

  return {
    rank,
    artist,
    title,

    streams:
      Number.isFinite(streams) && streams > 0
        ? streams
        : null,

    movement: movementData.movement,
    movementType: movementData.type,

    previousPosition:
      Number.isFinite(previousPosition) &&
      previousPosition > 0
        ? previousPosition
        : 0
  };
}


/* ==========================================================================
   PAYLOAD VALIDATION
========================================================================== */

function normalizePayload(payload) {
  if (!isObject(payload)) {
    throw new Error(
      "El servidor devolvió una respuesta inválida."
    );
  }

  if (payload.ok === false) {
    throw new Error(
      safeText(payload.error) ||
      "El servidor no pudo obtener el ranking."
    );
  }

  if (!Array.isArray(payload.tracks)) {
    throw new Error(
      "La respuesta no contiene una lista de canciones válida."
    );
  }

  const tracks = [];
  const seenSongs = new Set();
  const seenRanks = new Set();

  for (let index = 0; index < payload.tracks.length; index++) {
    const track = normalizeTrack(
      payload.tracks[index],
      index
    );

    if (!track) continue;

    const songKey = [
      track.artist.toLocaleLowerCase(),
      track.title.toLocaleLowerCase()
    ].join("\u0000");

    if (seenSongs.has(songKey)) continue;
    if (seenRanks.has(track.rank)) continue;

    seenSongs.add(songKey);
    seenRanks.add(track.rank);

    tracks.push(track);
  }

  tracks.sort((a, b) => a.rank - b.rank);

  if (!tracks.length) {
    throw new Error(
      "El ranking llegó vacío o no contiene canciones válidas."
    );
  }

  if (tracks.length > CONFIG.maxTracks) {
    tracks.length = CONFIG.maxTracks;
  }

  return {
    ...payload,
    tracks
  };
}


/* ==========================================================================
   DATA SIGNATURE
========================================================================== */

function signatureOf(tracks) {
  return JSON.stringify(
    tracks.map(track => [
      track.rank,
      track.artist,
      track.title,
      track.streams,
      track.movementType,
      track.movement,
      track.previousPosition
    ])
  );
}


/* ==========================================================================
   LOCAL CACHE
========================================================================== */

function readCache() {
  try {
    const raw = window.localStorage.getItem(
      CONFIG.cacheKey
    );

    if (!raw) return null;

    const entry = JSON.parse(raw);

    if (
      !isObject(entry) ||
      entry.version !== CONFIG.cacheVersion ||
      !Number.isFinite(entry.savedAt)
    ) {
      return null;
    }

    const age = Date.now() - entry.savedAt;

    if (
      age < 0 ||
      age > CONFIG.cacheMaxAge
    ) {
      return null;
    }

    const payload = normalizePayload(entry.payload);

    return {
      payload,
      savedAt: entry.savedAt
    };

  } catch {
    return null;
  }
}

function writeCache(payload) {
  try {
    const entry = {
      version: CONFIG.cacheVersion,
      savedAt: Date.now(),

      payload: {
        ok: true,
        chartId: payload.chartId,
        parserVersion: payload.parserVersion,
        country: payload.country,
        countryCode: payload.countryCode,
        chart: payload.chart,
        date: payload.date,
        chartDate: payload.chartDate,
        updatedAt: payload.updatedAt,
        count: payload.count,
        totalAvailable: payload.totalAvailable,
        quality: payload.quality,
        source: payload.source,
        tracks: payload.tracks
      }
    };

    window.localStorage.setItem(
      CONFIG.cacheKey,
      JSON.stringify(entry)
    );

  } catch {
    // La caché es opcional. La aplicación sigue funcionando.
  }
}

function clearCache() {
  try {
    window.localStorage.removeItem(CONFIG.cacheKey);
  } catch {
    // Almacenamiento no disponible.
  }
}


/* ==========================================================================
   STYLES
========================================================================== */

function injectStyles() {
  if (document.getElementById(STYLE_ID)) {
    return;
  }

  const style = document.createElement("style");

  style.id = STYLE_ID;

  style.textContent = `
    .shunel-chart {
      margin: 34px 0;
      min-width: 0;
      width: 100%;
    }

    .shunel-chart__heading {
      display: flex;
      align-items: flex-end;
      justify-content: space-between;
      gap: 16px;
      margin-bottom: 16px;
    }

    .shunel-chart__heading h2 {
      margin: 3px 0 0;
    }

    .shunel-chart__actions {
      display: grid;
      justify-items: end;
      gap: 6px;
    }

    .shunel-chart__meta {
      color: var(--muted, #9299a6);
      font-size: 12px;
      text-align: right;
    }

    .shunel-chart__refresh {
      border: 1px solid var(--border, rgba(255,255,255,.12));
      color: inherit;
      background: transparent;
      border-radius: 999px;
      padding: 8px 12px;
      min-height: 36px;
      font: inherit;
      font-size: 12px;
      cursor: pointer;
      transition: opacity .2s ease, background .2s ease;
    }

    .shunel-chart__refresh:hover:not(:disabled) {
      background: color-mix(in srgb, currentColor 8%, transparent);
    }

    .shunel-chart__refresh:disabled {
      opacity: .5;
      cursor: wait;
    }

    .shunel-chart__refresh:focus-visible,
    button.shunel-chart__row:focus-visible {
      outline: 2px solid var(--accent, #6699e8);
      outline-offset: 3px;
    }

    .shunel-chart__list {
      display: grid;
      gap: 2px;
      min-width: 0;
      margin: 0;
      padding: 0;
      list-style: none;
    }

    .shunel-chart__list:empty {
      display: none;
    }

    .shunel-chart__item {
      display: block;
      margin: 0;
      padding: 0;
      min-width: 0;
      content-visibility: auto;
      contain-intrinsic-size: auto 66px;
    }

    .shunel-chart__row {
      display: grid;
      grid-template-columns: 30px 4px minmax(0,1fr) auto;
      align-items: center;
      gap: 11px;
      min-height: 66px;
      padding: 8px 10px;
      border: 0;
      border-bottom: 1px solid var(--border, rgba(255,255,255,.07));
      color: inherit;
      text-align: left;
      background: transparent;
      border-radius: 8px;
      width: 100%;
      box-sizing: border-box;
      font: inherit;
      -webkit-tap-highlight-color: transparent;
    }

    button.shunel-chart__row {
      cursor: pointer;
      transition: background .18s ease, opacity .18s ease;
    }

    .shunel-chart.is-readonly .shunel-chart__row {
      cursor: default;
    }

    @media (hover: hover) {
      button.shunel-chart__row:hover:not([aria-disabled="true"]) {
        background: color-mix(in srgb, currentColor 6%, transparent);
      }
    }

    .shunel-chart__row.is-busy,
    .shunel-chart__row[aria-disabled="true"] {
      opacity: .55;
      cursor: wait;
    }

    .shunel-chart__rank {
      color: var(--muted, #9299a6);
      font-size: 13px;
      font-variant-numeric: tabular-nums;
      text-align: center;
    }

    .shunel-chart__cover {
      width: 4px;
      height: 34px;
      border-radius: 3px;
      background: rgba(255,255,255,.13);
    }

    .shunel-chart__cover.is-up {
      background: #66c995;
    }

    .shunel-chart__cover.is-down {
      background: #e28b8b;
    }

    .shunel-chart__cover.is-new {
      background: #8db8ff;
    }

    .shunel-chart__song {
      min-width: 0;
      display: grid;
      gap: 4px;
    }

    .shunel-chart__title {
      overflow: hidden;
      white-space: nowrap;
      text-overflow: ellipsis;
      font-size: 14px;
      font-weight: 650;
    }

    .shunel-chart__artist {
      overflow: hidden;
      white-space: nowrap;
      text-overflow: ellipsis;
      color: var(--muted, #9299a6);
      font-size: 12px;
    }

    .shunel-chart__stats {
      display: grid;
      justify-items: end;
      gap: 5px;
      white-space: nowrap;
      font-size: 11px;
      color: var(--muted, #9299a6);
    }

    .shunel-chart__movement {
      font-weight: 700;
      font-variant-numeric: tabular-nums;
    }

    .shunel-chart__movement.is-up {
      color: #66c995;
    }

    .shunel-chart__movement.is-down {
      color: #e28b8b;
    }

    .shunel-chart__movement.is-new {
      color: #8db8ff;
    }

    .shunel-chart__movement.is-stable {
      color: var(--muted, #9299a6);
    }

    .shunel-chart__state {
      padding: 18px 0;
      color: var(--muted, #9299a6);
      font-size: 13px;
      line-height: 1.45;
    }

    .shunel-chart__state[data-error="true"] {
      color: var(--danger, #e28b8b);
    }

    .shunel-chart__source {
      margin-top: 12px;
      color: var(--muted, #9299a6);
      font-size: 11px;
    }

    .shunel-chart__source a {
      color: inherit;
      text-underline-offset: 3px;
    }

    .shunel-chart__source a:hover {
      color: var(--text, #e8edf7);
    }

    .shunel-chart__skeleton-bar {
      display: block;
      height: 10px;
      border-radius: 5px;
      background: color-mix(in srgb, currentColor 12%, transparent);
      animation: shunel-chart-pulse 1.4s ease-in-out infinite;
    }

    .shunel-chart__skeleton-bar.is-short {
      width: 60%;
    }

    .shunel-chart__skeleton-bar.is-tiny {
      width: 70px;
    }

    @keyframes shunel-chart-pulse {
      0%, 100% { opacity: .45; }
      50% { opacity: 1; }
    }

    @media (max-width: 480px) {
      .shunel-chart__row {
        grid-template-columns: 25px 3px minmax(0,1fr) auto;
        gap: 8px;
        padding-inline: 4px;
      }

      .shunel-chart__stats {
        font-size: 10px;
      }

      .shunel-chart__heading {
        align-items: center;
      }

      .shunel-chart__meta {
        max-width: 150px;
      }
    }

    @media (prefers-reduced-motion: reduce) {
      button.shunel-chart__row,
      .shunel-chart__refresh {
        transition: none;
      }

      .shunel-chart__skeleton-bar {
        animation: none;
      }
    }
  `;

  document.head.appendChild(style);
}


/* ==========================================================================
   CONTAINER
========================================================================== */

function resolveContainer(container) {
  if (
    typeof Element !== "undefined" &&
    container instanceof Element
  ) {
    return container;
  }

  if (typeof container === "string") {
    try {
      const selected = document.querySelector(container);

      if (selected) return selected;
    } catch {
      console.warn(
        "[Shunel Charts] Selector inválido:",
        container
      );
    }
  }

  const existing = document.getElementById(
    "spotifyCostaRicaTop50"
  );

  if (existing) return existing;

  const section = createElement(
    "section",
    "shunel-chart"
  );

  section.id = "spotifyCostaRicaTop50";

  const discover = document.querySelector(".home-discover");

  if (discover?.parentNode) {
    discover.insertAdjacentElement("afterend", section);
    return section;
  }

  const fallback =
    document.querySelector("main") || document.body;

  if (!fallback) {
    throw new Error(
      "No se encontró un contenedor válido para el Top 50."
    );
  }

  fallback.appendChild(section);

  return section;
}


/* ==========================================================================
   LAYOUT
========================================================================== */

function buildLayout(root) {
  root.classList.add("shunel-chart");

  const heading = createElement(
    "div",
    "shunel-chart__heading"
  );

  const titleGroup = document.createElement("div");

  titleGroup.append(
    createElement(
      "p",
      "eyebrow",
      "RANKING DE COSTA RICA"
    ),
    createElement(
      "h2",
      "",
      "Top 50 de Spotify"
    )
  );

  const actions = createElement(
    "div",
    "shunel-chart__actions"
  );

  const refreshButton = createElement(
    "button",
    "shunel-chart__refresh",
    "Actualizar"
  );

  refreshButton.type = "button";

  const meta = createElement(
    "span",
    "shunel-chart__meta"
  );

  meta.setAttribute("aria-live", "polite");

  actions.append(
    refreshButton,
    meta
  );

  heading.append(
    titleGroup,
    actions
  );

  const state = createElement(
    "p",
    "shunel-chart__state",
    "Cargando ranking..."
  );

  state.setAttribute("role", "status");
  state.setAttribute("aria-live", "polite");

  const list = createElement(
    "ol",
    "shunel-chart__list"
  );

  list.setAttribute(
    "aria-label",
    "Las 50 canciones más escuchadas en Costa Rica"
  );

  const source = createElement(
    "p",
    "shunel-chart__source"
  );

  const sourceLink = document.createElement("a");

  sourceLink.href = CONFIG.sourceUrl;
  sourceLink.target = "_blank";
  sourceLink.rel = "noopener noreferrer";

  sourceLink.textContent =
    "Fuente: Kworb · Spotify Daily Chart";

  source.appendChild(sourceLink);

  root.replaceChildren(
    heading,
    state,
    list,
    source
  );

  return {
    refreshButton,
    meta,
    state,
    list
  };
}


/* ==========================================================================
   RENDERING
========================================================================== */

function renderSkeleton(list) {
  const fragment = document.createDocumentFragment();

  for (let index = 0; index < CONFIG.skeletonRows; index++) {
    const item = createElement(
      "li",
      "shunel-chart__item"
    );

    item.setAttribute("aria-hidden", "true");

    const row = createElement(
      "div",
      "shunel-chart__row"
    );

    const song = createElement(
      "span",
      "shunel-chart__song"
    );

    song.append(
      createElement(
        "span",
        "shunel-chart__skeleton-bar"
      ),
      createElement(
        "span",
        "shunel-chart__skeleton-bar is-short"
      )
    );

    const stats = createElement(
      "span",
      "shunel-chart__stats"
    );

    stats.append(
      createElement(
        "span",
        "shunel-chart__skeleton-bar is-tiny"
      )
    );

    row.append(
      createElement("span", "shunel-chart__rank"),
      createElement("span", "shunel-chart__cover"),
      song,
      stats
    );

    item.appendChild(row);
    fragment.appendChild(item);
  }

  list.replaceChildren(fragment);
  list.setAttribute("aria-busy", "true");
}

function renderTracks(list, tracks, playable) {
  const fragment = document.createDocumentFragment();

  for (let index = 0; index < tracks.length; index++) {
    const track = tracks[index];

    const item = createElement(
      "li",
      "shunel-chart__item"
    );

    const row = createElement(
      playable ? "button" : "div",
      "shunel-chart__row"
    );

    row.dataset.index = String(index);
    row.dataset.rank = String(track.rank);

    if (playable) {
      row.type = "button";

      row.title =
        `Reproducir ${track.title} de ${track.artist}`;

      row.setAttribute(
        "aria-label",
        `Puesto ${track.rank}: ${track.title}, ${track.artist}. ${formatStreams(track.streams)}. ${movementText(track)}. Reproducir.`
      );
    }

    const rank = createElement(
      "span",
      "shunel-chart__rank",
      track.rank
    );

    const marker = createElement(
      "span",
      `shunel-chart__cover ${movementClass(track)}`
    );

    marker.setAttribute("aria-hidden", "true");

    const song = createElement(
      "span",
      "shunel-chart__song"
    );

    song.append(
      createElement(
        "span",
        "shunel-chart__title",
        track.title
      ),
      createElement(
        "span",
        "shunel-chart__artist",
        track.artist
      )
    );

    const stats = createElement(
      "span",
      "shunel-chart__stats"
    );

    const movement = createElement(
      "span",
      `shunel-chart__movement ${movementClass(track)}`,
      movementLabel(track)
    );

    movement.title = movementText(track);

    stats.append(
      movement,
      createElement(
        "span",
        "",
        formatStreams(track.streams)
      )
    );

    row.append(
      rank,
      marker,
      song,
      stats
    );

    item.appendChild(row);
    fragment.appendChild(item);
  }

  list.replaceChildren(fragment);
  list.removeAttribute("aria-busy");
}


/* ==========================================================================
   NETWORK ERRORS
========================================================================== */

class ChartError extends Error {
  constructor(message, options = {}) {
    super(message);

    this.name = "ChartError";

    this.status = options.status || 0;
    this.retryable = Boolean(options.retryable);
    this.retryAfterMs = options.retryAfterMs || 0;
    this.code = options.code || "";
  }
}

function makeAbortError() {
  const error = new Error("Petición cancelada.");

  error.name = "AbortError";

  return error;
}

function parseRetryAfter(header) {
  if (!header) return 0;

  const seconds = Number(header);

  if (Number.isFinite(seconds) && seconds >= 0) {
    return clamp(
      seconds * 1000,
      0,
      CONFIG.retryAfterMax
    );
  }

  const timestamp = Date.parse(header);

  if (!Number.isFinite(timestamp)) {
    return 0;
  }

  return clamp(
    timestamp - Date.now(),
    0,
    CONFIG.retryAfterMax
  );
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(makeAbortError());
      return;
    }

    let timer;

    const cleanup = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
    };

    const onAbort = () => {
      cleanup();
      reject(makeAbortError());
    };

    timer = setTimeout(() => {
      cleanup();
      resolve();
    }, ms);

    signal.addEventListener(
      "abort",
      onAbort,
      { once: true }
    );
  });
}


/* ==========================================================================
   HTTP REQUEST
========================================================================== */

async function fetchOnce(outerSignal) {
  if (outerSignal.aborted) {
    throw makeAbortError();
  }

  const controller = new AbortController();

  let timedOut = false;

  const onOuterAbort = () => {
    controller.abort();
  };

  outerSignal.addEventListener(
    "abort",
    onOuterAbort,
    { once: true }
  );

  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, CONFIG.timeout);

  const timeoutError = () => new ChartError(
    "El servidor tardó demasiado en responder.",
    {
      retryable: true,
      code: "timeout"
    }
  );

  try {
    let response;

    try {
      response = await fetch(CONFIG.endpoint, {
        method: "GET",

        headers: {
          Accept: "application/json"
        },

        cache: "no-store",
        credentials: "same-origin",
        redirect: "error",
        signal: controller.signal
      });

    } catch {
      if (outerSignal.aborted) {
        throw makeAbortError();
      }

      if (timedOut) {
        throw timeoutError();
      }

      throw new ChartError(
        "No se pudo conectar con el servidor del ranking.",
        {
          retryable: true,
          code: "network"
        }
      );
    }

    if (!response.ok) {
      let message =
        `Error del servidor (${response.status}).`;

      let body = null;

      try {
        body = await response.text();

        if (body.length <= 10000) {
          const parsed = JSON.parse(body);

          if (parsed?.error) {
            message = safeText(parsed.error);
          }
        }
      } catch {
        // El cuerpo de error puede no ser JSON.
      }

      if (timedOut) {
        throw timeoutError();
      }

      throw new ChartError(message, {
        status: response.status,

        retryable: CONFIG.retryableStatuses.has(
          response.status
        ),

        retryAfterMs: parseRetryAfter(
          response.headers.get("Retry-After")
        ),

        code: "http"
      });
    }

    const contentType = safeText(
      response.headers.get("Content-Type")
    ).toLowerCase();

    if (
      !contentType.includes("application/json") &&
      !contentType.includes("+json")
    ) {
      throw new ChartError(
        "El servidor no devolvió contenido JSON.",
        {
          code: "content_type"
        }
      );
    }

    const declaredLength = normalizeNumber(
      response.headers.get("Content-Length")
    );

    if (
      Number.isFinite(declaredLength) &&
      declaredLength > CONFIG.maxResponseSize
    ) {
      throw new ChartError(
        "La respuesta del ranking supera el tamaño permitido.",
        {
          code: "response_size"
        }
      );
    }

    let raw;

    try {
      raw = await response.text();

    } catch {
      if (outerSignal.aborted) {
        throw makeAbortError();
      }

      if (timedOut) {
        throw timeoutError();
      }

      throw new ChartError(
        "No se pudo leer la respuesta del ranking.",
        {
          retryable: true,
          code: "body"
        }
      );
    }

    if (timedOut) {
      throw timeoutError();
    }

    if (raw.length > CONFIG.maxResponseSize) {
      throw new ChartError(
        "La respuesta del ranking supera el tamaño permitido.",
        {
          code: "response_size"
        }
      );
    }

    let payload;

    try {
      payload = JSON.parse(raw);

    } catch {
      throw new ChartError(
        "El servidor devolvió una respuesta JSON inválida.",
        {
          code: "json"
        }
      );
    }

    return normalizePayload(payload);

  } finally {
    clearTimeout(timer);

    outerSignal.removeEventListener(
      "abort",
      onOuterAbort
    );
  }
}


/* ==========================================================================
   RETRY MANAGER
========================================================================== */

async function fetchChart(signal) {
  let lastError;

  for (
    let attempt = 0;
    attempt < CONFIG.maxAttempts;
    attempt++
  ) {
    if (signal.aborted) {
      throw makeAbortError();
    }

    try {
      return await fetchOnce(signal);

    } catch (error) {
      if (error?.name === "AbortError") {
        throw error;
      }

      lastError = error;

      const offline =
        typeof navigator !== "undefined" &&
        navigator.onLine === false;

      const shouldStop =
        !error?.retryable ||
        offline ||
        attempt === CONFIG.maxAttempts - 1;

      if (shouldStop) {
        throw error;
      }

      const exponential = Math.min(
        CONFIG.retryMax,
        CONFIG.retryBase * 2 ** attempt
      );

      const jitter =
        exponential * Math.random() * 0.3;

      const backoff = exponential + jitter;

      const delay = Math.min(
        CONFIG.retryAfterMax,
        Math.max(
          error.retryAfterMs || 0,
          backoff
        )
      );

      await sleep(delay, signal);
    }
  }

  throw lastError;
}


/* ==========================================================================
   MAIN INITIALIZER
========================================================================== */

/**
 * Inicializa el ranking de Spotify Costa Rica.
 *
 * API pública:
 *
 * initCostaRicaTop50({
 *   searchTracks,
 *   onPlay,
 *   container
 * });
 *
 * Métodos:
 * - refresh()
 * - getData()
 * - getElement()
 * - isDestroyed()
 * - destroy()
 */

export function initCostaRicaTop50({
  searchTracks,
  onPlay,
  container
} = {}) {

  if (
    searchTracks !== undefined &&
    typeof searchTracks !== "function"
  ) {
    throw new TypeError(
      "searchTracks debe ser una función."
    );
  }

  if (
    onPlay !== undefined &&
    typeof onPlay !== "function"
  ) {
    throw new TypeError(
      "onPlay debe ser una función."
    );
  }

  injectStyles();

  const root = resolveContainer(container);

  if (!root) {
    throw new Error(
      "No se pudo crear el contenedor del Top 50."
    );
  }

  /* Destruye una instancia anterior del mismo contenedor. */

  instances.get(root)?.destroy();

  const chartUI = buildLayout(root);

  const playable = typeof onPlay === "function";

  root.classList.toggle(
    "is-readonly",
    !playable
  );


  /* ========================================================================
     INSTANCE STATE
  ======================================================================== */

  let lastPayload = null;
  let currentTracks = [];

  let lastSignature = null;
  let lastSuccessAt = 0;

  let fromLocalCache = false;

  let destroyed = false;
  let playing = false;
  let dueWhileHidden = false;

  let activeRequest = null;
  let refreshTimer = null;
  let noticeTimer = null;

  let requestSequence = 0;

  let chartStatus = {
    message: "Cargando ranking...",
    visible: true,
    isError: false
  };


  /* ========================================================================
     STATUS
  ======================================================================== */

  function applyStatus(status) {
    chartUI.state.textContent = safeText(
      status.message
    );

    chartUI.state.hidden = !status.visible;

    chartUI.state.setAttribute(
      "role",
      status.isError ? "alert" : "status"
    );

    chartUI.state.setAttribute(
      "aria-live",
      status.isError ? "assertive" : "polite"
    );

    chartUI.state.dataset.error =
      status.isError ? "true" : "false";
  }

  function setStatus(
    message,
    visible = true,
    isError = false
  ) {
    chartStatus = {
      message: safeText(message),
      visible,
      isError
    };

    if (noticeTimer) return;

    applyStatus(chartStatus);
  }

  function showNotice(message) {
    clearTimeout(noticeTimer);

    applyStatus({
      message,
      visible: true,
      isError: true
    });

    noticeTimer = setTimeout(() => {
      noticeTimer = null;

      if (!destroyed) {
        applyStatus(chartStatus);
      }
    }, CONFIG.playNoticeDuration);
  }

  function setLoading(loading) {
    chartUI.refreshButton.disabled = loading;

    chartUI.refreshButton.textContent = loading
      ? "Actualizando…"
      : "Actualizar";

    if (loading) {
      root.setAttribute("aria-busy", "true");
    } else {
      root.removeAttribute("aria-busy");
    }
  }

  function updateMeta() {
    if (!lastPayload) return;

    const parts = [];

    const date = formatChartDate(lastPayload.date);

    parts.push(
      date
        ? `Datos del ${date}`
        : "Ranking diario"
    );

    parts.push(
      `${currentTracks.length} canciones`
    );

    if (fromLocalCache) {
      parts.push("Copia local");
    }

    chartUI.meta.textContent = parts.join(" · ");

    chartUI.meta.title = lastSuccessAt
      ? `Última actualización: ${formatTime(lastSuccessAt)}`
      : "";
  }


  /* ========================================================================
     RENDERING
  ======================================================================== */

  function renderList() {
    const active = document.activeElement;

    const focusedRank =
      active && chartUI.list.contains(active)
        ? Number(active.dataset?.rank)
        : NaN;

    renderTracks(
      chartUI.list,
      currentTracks,
      playable
    );

    if (Number.isFinite(focusedRank)) {
      const selector =
        `.shunel-chart__row[data-rank="${focusedRank}"]`;

      chartUI.list
        .querySelector(selector)
        ?.focus?.({ preventScroll: true });
    }
  }

  function applyPayload(payload) {
    const signature = signatureOf(payload.tracks);

    lastPayload = payload;
    currentTracks = payload.tracks;

    if (signature !== lastSignature) {
      renderList();
      lastSignature = signature;
    }

    updateMeta();
  }


  /* ========================================================================
     SCHEDULER
  ======================================================================== */

  function clearRefreshTimer() {
    if (refreshTimer !== null) {
      clearTimeout(refreshTimer);
      refreshTimer = null;
    }
  }

  function scheduleNext(delay) {
    clearRefreshTimer();

    if (destroyed) return;

    refreshTimer = setTimeout(() => {
      refreshTimer = null;

      if (destroyed) return;

      if (document.hidden) {
        dueWhileHidden = true;
        return;
      }

      refresh();
    }, delay);
  }


  /* ========================================================================
     REFRESH
  ======================================================================== */

  async function refresh() {
    if (destroyed) return;

    /*
     * No se crean peticiones duplicadas.
     * Si ya existe una actualización, se reutiliza.
     */

    if (activeRequest) {
      return activeRequest.promise;
    }

    clearRefreshTimer();

    dueWhileHidden = false;

    const controller = new AbortController();

    const currentSequence = ++requestSequence;

    const request = {
      controller,
      promise: null
    };

    activeRequest = request;

    let succeeded = false;

    setLoading(true);

    if (!lastPayload) {
      if (lastSignature !== "skeleton") {
        renderSkeleton(chartUI.list);
        lastSignature = "skeleton";
      }

      setStatus("Cargando ranking...");
    }

    request.promise = (async () => {
      try {
        const payload = await fetchChart(
          controller.signal
        );

        if (
          destroyed ||
          controller.signal.aborted ||
          currentSequence !== requestSequence
        ) {
          return;
        }

        succeeded = true;

        fromLocalCache = false;
        lastSuccessAt = Date.now();

        applyPayload(payload);
        writeCache(payload);

        setStatus("", false);

      } catch (error) {
        if (
          destroyed ||
          currentSequence !== requestSequence
        ) {
          return;
        }

        if (error?.name === "AbortError") {
          return;
        }

        console.error(
          "[Shunel Charts] Error cargando Top 50:",
          error
        );

        const message =
          error?.message ||
          "No se pudo cargar el ranking.";

        if (lastPayload?.tracks?.length) {
          setStatus(
            `No se pudo actualizar. Se muestran los últimos datos disponibles. ${message}`,
            true,
            true
          );

        } else {
          chartUI.list.replaceChildren();

          chartUI.list.removeAttribute(
            "aria-busy"
          );

          lastSignature = null;

          setStatus(
            `${message} Comprueba tu conexión e inténtalo de nuevo.`,
            true,
            true
          );
        }

      } finally {
        /*
         * Una petición antigua no puede modificar
         * el estado de una petición posterior.
         */

        if (
          activeRequest === request &&
          currentSequence === requestSequence
        ) {
          activeRequest = null;

          setLoading(false);

          scheduleNext(
            succeeded
              ? CONFIG.refreshInterval
              : CONFIG.errorRetryInterval
          );
        }
      }
    })();

    return request.promise;
  }


  /* ========================================================================
     PLAYBACK
  ======================================================================== */

  async function onListClick(event) {
    const row = event.target?.closest?.(
      "button.shunel-chart__row"
    );

    if (
      !row ||
      !chartUI.list.contains(row) ||
      !playable ||
      playing ||
      row.getAttribute("aria-disabled") === "true"
    ) {
      return;
    }

    const index = Number(row.dataset.index);

    if (
      !Number.isInteger(index) ||
      index < 0 ||
      index >= currentTracks.length
    ) {
      return;
    }

    const track = currentTracks[index];

    if (!track) return;

    playing = true;

    row.setAttribute("aria-disabled", "true");
    row.classList.add("is-busy");

    const originalTitle = row.title;

    row.title = "Buscando canción en YouTube...";

    try {
      await onPlay({
        ...track,
        query: `${track.artist} ${track.title}`.trim()
      });

    } catch (error) {
      console.error(
        "[Shunel Charts] Error de reproducción:",
        error
      );

      if (!destroyed) {
        showNotice(
          "No se pudo reproducir esa canción. Inténtalo de nuevo."
        );
      }

    } finally {
      playing = false;

      if (row.isConnected) {
        row.removeAttribute("aria-disabled");
        row.classList.remove("is-busy");
        row.title = originalTitle;
      }
    }
  }


  /* ========================================================================
     KEYBOARD NAVIGATION
  ======================================================================== */

  function onListKeydown(event) {
    const supportedKeys = [
      "ArrowDown",
      "ArrowUp",
      "Home",
      "End"
    ];

    if (!supportedKeys.includes(event.key)) {
      return;
    }

    const rows = Array.from(
      chartUI.list.querySelectorAll(
        "button.shunel-chart__row"
      )
    );

    if (!rows.length) return;

    const current = rows.indexOf(
      document.activeElement
    );

    let next = current;

    switch (event.key) {
      case "Home":
        next = 0;
        break;

      case "End":
        next = rows.length - 1;
        break;

      case "ArrowDown":
        if (current === -1) return;

        next = Math.min(
          rows.length - 1,
          current + 1
        );
        break;

      case "ArrowUp":
        if (current === -1) return;

        next = Math.max(
          0,
          current - 1
        );
        break;
    }

    event.preventDefault();

    rows[next]?.focus();
  }


  /* ========================================================================
     VISIBILITY AND CONNECTION
  ======================================================================== */

  function onVisibilityChange() {
    if (destroyed || document.hidden) return;

    const stale =
      !lastSuccessAt ||
      Date.now() - lastSuccessAt >= CONFIG.refreshInterval;

    if (
      (dueWhileHidden || stale) &&
      !activeRequest
    ) {
      refresh();
    }
  }

  function onOnline() {
    if (
      destroyed ||
      activeRequest ||
      !chartStatus.isError
    ) {
      return;
    }

    refresh();
  }


  /* ========================================================================
     EVENT BINDING
  ======================================================================== */

  function onRefreshClick() {
    refresh();
  }

  chartUI.refreshButton.addEventListener(
    "click",
    onRefreshClick
  );

  chartUI.list.addEventListener(
    "click",
    onListClick
  );

  chartUI.list.addEventListener(
    "keydown",
    onListKeydown
  );

  document.addEventListener(
    "visibilitychange",
    onVisibilityChange
  );

  window.addEventListener(
    "online",
    onOnline
  );


  /* ========================================================================
     INITIAL CACHE
  ======================================================================== */

  const cached = readCache();

  if (cached) {
    lastSuccessAt = cached.savedAt;
    fromLocalCache = true;

    applyPayload(cached.payload);

    setStatus("", false);
  }


  /* ========================================================================
     PUBLIC API
  ======================================================================== */

  const api = {
    refresh() {
      return refresh();
    },

    getData() {
      return lastPayload;
    },

    getElement() {
      return root;
    },

    isDestroyed() {
      return destroyed;
    },

    destroy() {
      if (destroyed) return;

      destroyed = true;

      clearRefreshTimer();

      clearTimeout(noticeTimer);

      noticeTimer = null;

      chartUI.refreshButton.removeEventListener(
        "click",
        onRefreshClick
      );

      chartUI.list.removeEventListener(
        "click",
        onListClick
      );

      chartUI.list.removeEventListener(
        "keydown",
        onListKeydown
      );

      document.removeEventListener(
        "visibilitychange",
        onVisibilityChange
      );

      window.removeEventListener(
        "online",
        onOnline
      );

      if (activeRequest) {
        activeRequest.controller.abort();
        activeRequest = null;
      }

      requestSequence++;

      if (instances.get(root) === api) {
        instances.delete(root);
      }

      root.removeAttribute("aria-busy");

      root.classList.remove("is-readonly");

      root.replaceChildren();
    }
  };


  /* ========================================================================
     INSTANCE REGISTRATION
  ======================================================================== */

  instances.set(root, api);

  /*
   * La primera carga empieza después de registrar
   * la instancia para evitar inicializaciones repetidas.
   */

  refresh();

  return api;
}


/* ==========================================================================
   DEFAULT EXPORT
========================================================================== */

export default initCostaRicaTop50;
