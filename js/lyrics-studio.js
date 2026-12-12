/* =========================================================
   SHUNEL — LYRICS STUDIO 4.2
   Personalización, accesibilidad y gestión de preferencias

   FUNCIONES:
   - 6 estilos visuales
   - Tamaño de letra configurable
   - Movimiento y alineación
   - Colores activos
   - Desplazamiento automático (expuesto al motor de letras)
   - Ajuste fino de sincronización (-0.5s / +0.5s, con límites)
   - Copiar letra limpia al portapapeles (con alternativa)
   - Preferencias persistentes y versionadas
   - Importación y exportación de ajustes (validada)
   - Detección de estados de letras (incl. instrumental)
   - Compatibilidad con Lyrics Engine
   - Accesibilidad de teclado y lectores de pantalla
   - Compatibilidad con dispositivos móviles
   - Optimización de MutationObserver
   - Limpieza completa de eventos y recursos
========================================================= */

(() => {
  "use strict";

  /* Evita doble carga del script: limpia la instancia anterior */
  const previousInstance = window.ShunelLyricsStudio;
  if (previousInstance && typeof previousInstance.destroy === "function") {
    try {
      previousInstance.destroy();
    } catch {}
  }

  /* =======================================================
     01. CONFIGURACIÓN GENERAL
  ======================================================= */

  const VERSION = "4.2";
  const STORAGE_KEY = "shunel_lyrics_studio";
  const STORAGE_VERSION = 4;

  const MIN_SIZE = 16;
  const MAX_SIZE = 38;

  const MIN_OFFSET = -15;
  const MAX_OFFSET = 15;

  const SAVE_DELAY = 180;
  const ANNOUNCE_HOLD = 3000;
  const MAX_IMPORT_BYTES = 64 * 1024;

  const CHANGE_EVENT = "shunel:lyrics-settings";

  function deepFreeze(object) {
    Object.values(object).forEach(value => {
      if (value && typeof value === "object") deepFreeze(value);
    });
    return Object.freeze(object);
  }

  const DEFAULTS = deepFreeze({
    style: "pure",
    size: 25,
    motion: "smooth",
    alignment: "center",
    activeColor: "white",
    autoScroll: true
  });

  const OPTIONS = deepFreeze({
    style: [
      ["Pure", "pure"],
      ["Cinema", "cinema"],
      ["Karaoke", "karaoke"],
      ["Editorial", "editorial"],
      ["Midnight", "midnight"],
      ["Focus", "focus"]
    ],

    motion: [
      ["Suave", "smooth"],
      ["Cinemático", "cinematic"],
      ["Instantáneo", "none"]
    ],

    alignment: [
      ["Centro", "center"],
      ["Izquierda", "left"]
    ],

    activeColor: [
      ["Blanco", "white"],
      ["Azul", "blue"],
      ["Plateado", "silver"]
    ]
  });

  const LABELS = deepFreeze({
    loading: "Buscando letras...",
    empty: "No hay letras disponibles",
    synced: "Letras sincronizadas",
    plain: "Letras sin sincronización",
    instrumental: "Canción instrumental",
    error: "No se pudieron cargar las letras"
  });

  const LOADING_HINTS = ["buscando", "cargando", "obteniendo"];
  const ERROR_HINTS = [
    "no se pudo cargar la letra",
    "no se pudieron cargar las letras"
  ];

  const CONTAINER_ATTRIBUTES = [
    "data-lyrics-style",
    "data-lyrics-motion",
    "data-lyrics-alignment",
    "data-lyrics-color",
    "data-lyrics-autoscroll",
    "data-lyrics-state",
    "data-reduced-motion",
    "data-high-contrast"
  ];

  const TRIGGER_ATTRIBUTES = [
    "aria-expanded",
    "aria-controls",
    "aria-haspopup"
  ];

  const PANEL_ATTRIBUTES = [
    "aria-hidden",
    "aria-label",
    "aria-labelledby",
    "aria-modal",
    "role",
    "tabindex",
    "inert",
    "data-studio-version"
  ];

  /* =======================================================
     02. ESTADO INTERNO
  ======================================================= */

  let settings = { ...DEFAULTS };

  let container = null;
  let panel = null;
  let trigger = null;
  let statusElement = null;
  let offsetValueElement = null;
  let importInput = null;

  const refs = {
    range: null,
    sizeValue: null,
    autoScroll: null,
    preview: null,
    offsetMinus: null,
    offsetPlus: null
  };

  let observer = null;
  let waitObserver = null;
  let waitFrame = 0;
  let observerFrame = 0;

  let initialized = false;
  let destroyed = false;

  let eventController = null;
  let saveTimeout = null;
  let pendingSave = false;

  let announceTimer = null;
  let announceHold = false;

  let createdTrigger = false;
  let createdPanel = false;

  let previousFocus = null;
  let originalPanelChildren = null;
  let originalPanelAttributes = null;
  let originalTriggerAttributes = null;
  let originalContainerAttributes = null;
  let originalContainerSize = null;

  let reducedMotionQuery = null;
  let highContrastQuery = null;
  const mediaCleanups = [];

  let lastEmitted = "";

  /* =======================================================
     03. UTILIDADES
  ======================================================= */

  function clamp(value, min, max) {
    return Math.min(max, Math.max(min, value));
  }

  function toFiniteNumber(value) {
    if (typeof value === "number") {
      return Number.isFinite(value) ? value : null;
    }

    if (typeof value === "string" && value.trim() !== "") {
      const parsed = Number(value);
      return Number.isFinite(parsed) ? parsed : null;
    }

    return null;
  }

  function normalizeBoolean(value) {
    return typeof value === "boolean" ? value : null;
  }

  function isPlainObject(value) {
    return Boolean(value) && typeof value === "object" && !Array.isArray(value);
  }

  function hasOwn(object, key) {
    return Object.prototype.hasOwnProperty.call(object, key);
  }

  function normalizeText(value) {
    return String(value || "").toLowerCase();
  }

  function createElement(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = String(text);
    return node;
  }

  function getOptionValues(key) {
    return hasOwn(OPTIONS, key) ? OPTIONS[key].map(option => option[1]) : [];
  }

  function isValidOption(key, value) {
    return getOptionValues(key).includes(value);
  }

  function safeMediaQuery(query) {
    try {
      return window.matchMedia ? window.matchMedia(query) : null;
    } catch {
      return null;
    }
  }

  function listenMedia(query, handler, signal) {
    if (!query) return;

    if (typeof query.addEventListener === "function") {
      query.addEventListener("change", handler, { signal });
    } else if (typeof query.addListener === "function") {
      query.addListener(handler);
      mediaCleanups.push(() => query.removeListener(handler));
    }
  }

  function snapshotAttributes(element, names) {
    const snapshot = {};
    names.forEach(name => {
      snapshot[name] = element.getAttribute(name);
    });
    return snapshot;
  }

  function restoreAttributes(element, snapshot) {
    if (!element || !snapshot) return;

    Object.entries(snapshot).forEach(([name, value]) => {
      if (value === null) element.removeAttribute(name);
      else element.setAttribute(name, value);
    });
  }

  function extractSource(data) {
    return isPlainObject(data?.settings) ? data.settings : data;
  }

  /* =======================================================
     04. VALIDACIÓN DE PREFERENCIAS
  ======================================================= */

  function countValidKeys(source) {
    if (!isPlainObject(source)) return 0;

    let count = 0;

    Object.keys(OPTIONS).forEach(key => {
      if (hasOwn(source, key) && isValidOption(key, source[key])) count++;
    });

    if (hasOwn(source, "size") && toFiniteNumber(source.size) !== null) count++;
    if (hasOwn(source, "autoScroll") && normalizeBoolean(source.autoScroll) !== null) count++;

    return count;
  }

  function validateSettings(source, base = DEFAULTS) {
    const result = { ...base };

    if (!isPlainObject(source)) return result;

    Object.keys(OPTIONS).forEach(key => {
      if (hasOwn(source, key) && isValidOption(key, source[key])) {
        result[key] = source[key];
      }
    });

    const size = hasOwn(source, "size") ? toFiniteNumber(source.size) : null;
    if (size !== null) {
      result.size = clamp(Math.round(size), MIN_SIZE, MAX_SIZE);
    }

    const autoScroll = hasOwn(source, "autoScroll")
      ? normalizeBoolean(source.autoScroll)
      : null;
    if (autoScroll !== null) {
      result.autoScroll = autoScroll;
    }

    return result;
  }

  /* =======================================================
     05. ALMACENAMIENTO
  ======================================================= */

  function loadSettings() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);

      if (!raw) {
        settings = { ...DEFAULTS };
        return;
      }

      const saved = JSON.parse(raw);

      if (!isPlainObject(saved)) {
        settings = { ...DEFAULTS };
        saveSettings(true);
        return;
      }

      settings = validateSettings(extractSource(saved));

      /* Solo reescribe si hay que migrar el formato */
      if (saved.version !== STORAGE_VERSION || !isPlainObject(saved.settings)) {
        saveSettings(true);
      }
    } catch (error) {
      console.warn("[Lyrics Studio] No se pudieron cargar las preferencias.", error);
      settings = { ...DEFAULTS };
    }
  }

  function writeSettings() {
    pendingSave = false;

    try {
      const payload = {
        version: STORAGE_VERSION,
        settings: { ...settings }
      };
      localStorage.setItem(STORAGE_KEY, JSON.stringify(payload));
    } catch (error) {
      console.warn("[Lyrics Studio] No se pudieron guardar las preferencias.", error);
    }
  }

  function cancelPendingSave() {
    if (saveTimeout) {
      clearTimeout(saveTimeout);
      saveTimeout = null;
    }
    pendingSave = false;
  }

  function flushSave() {
    if (saveTimeout) {
      clearTimeout(saveTimeout);
      saveTimeout = null;
    }
    if (pendingSave) writeSettings();
  }

  function saveSettings(immediate = false) {
    pendingSave = true;

    if (saveTimeout) {
      clearTimeout(saveTimeout);
      saveTimeout = null;
    }

    if (immediate) {
      writeSettings();
      return;
    }

    saveTimeout = setTimeout(() => {
      saveTimeout = null;
      if (pendingSave) writeSettings();
    }, SAVE_DELAY);
  }

  function handleStorageChange(event) {
    const cleared = event.key === null;
    if (!cleared && event.key !== STORAGE_KEY) return;

    /* Un cambio externo descarta cualquier guardado propio pendiente */
    cancelPendingSave();

    if (cleared || !event.newValue) {
      settings = { ...DEFAULTS };
      applySettings();
      return;
    }

    try {
      const saved = JSON.parse(event.newValue);
      if (!isPlainObject(saved)) return;

      settings = validateSettings(extractSource(saved));
      applySettings();
    } catch {}
  }

  /* =======================================================
     06. CREACIÓN DE INTERFAZ
  ======================================================= */

  function createSection(title, headingId) {
    const section = createElement("section", "studio-section");
    const heading = createElement("h3", "studio-label", title);
    if (headingId) heading.id = headingId;
    section.appendChild(heading);
    return section;
  }

  function createOptionGroup(title, settingName, options) {
    const headingId = `lyricsStudio-${settingName}-label`;
    const section = createSection(title, headingId);
    const grid = createElement("div", "studio-options");
    grid.setAttribute("role", "group");
    grid.setAttribute("aria-labelledby", headingId);

    options.forEach(([label, value]) => {
      const button = createElement("button", "studio-option", label);
      button.type = "button";
      button.dataset.setting = settingName;
      button.dataset.value = value;
      button.setAttribute("aria-pressed", "false");
      grid.appendChild(button);
    });

    section.appendChild(grid);
    return section;
  }

  function createSizeSection() {
    const section = createSection("TAMAÑO", "lyricsStudio-size-label");
    const rangeInfo = createElement("div", "studio-range-info");

    const label = createElement("label", "", "Tamaño de letra");
    label.htmlFor = "lyricsStudioSize";

    const sizeValue = createElement("strong", "", `${settings.size}px`);
    sizeValue.id = "lyricsStudioSizeValue";
    refs.sizeValue = sizeValue;

    rangeInfo.appendChild(label);
    rangeInfo.appendChild(sizeValue);
    section.appendChild(rangeInfo);

    const range = createElement("input");
    range.type = "range";
    range.min = String(MIN_SIZE);
    range.max = String(MAX_SIZE);
    range.step = "1";
    range.value = String(settings.size);
    range.id = "lyricsStudioSize";
    range.name = "lyricsStudioSize";
    refs.range = range;

    range.addEventListener(
      "input",
      () => setSize(range.value, false),
      { signal: eventController.signal }
    );

    range.addEventListener(
      "change",
      () => saveSettings(true),
      { signal: eventController.signal }
    );

    section.appendChild(range);
    return section;
  }

  function readCurrentUserOffset() {
    if (typeof window.ShunelLyricsOffset?.get === "function") {
      return Number(window.ShunelLyricsOffset.get()) || 0;
    }
    return Number(container?.dataset?.lyricsUserOffset) || 0;
  }

  function updateUserOffsetBy(delta, resetZero = false) {
    const current = readCurrentUserOffset();
    const next = resetZero
      ? 0
      : clamp(Number((current + delta).toFixed(2)), MIN_OFFSET, MAX_OFFSET);

    if (typeof window.ShunelLyricsOffset?.set === "function") {
      window.ShunelLyricsOffset.set(next);
    } else if (container) {
      container.dataset.lyricsUserOffset = String(next);
    }

    refreshOffsetDisplay();
  }

  function refreshOffsetDisplay() {
    if (!offsetValueElement) return;

    /* "|| 0" evita mostrar "-0.0s" */
    const value = (Math.round(readCurrentUserOffset() * 10) / 10) || 0;
    const sign = value > 0 ? "+" : "";
    offsetValueElement.textContent = `${sign}${value.toFixed(1)}s`;

    if (refs.offsetMinus) refs.offsetMinus.disabled = value <= MIN_OFFSET;
    if (refs.offsetPlus) refs.offsetPlus.disabled = value >= MAX_OFFSET;
  }

  function createScrollSection() {
    const section = createSection("REPRODUCCIÓN", "lyricsStudio-playback-label");

    const toggleButton = createElement("button", "studio-toggle");
    toggleButton.type = "button";
    toggleButton.id = "lyricsStudioAutoScroll";
    toggleButton.setAttribute("aria-pressed", "true");
    toggleButton.appendChild(createElement("span", "", "Desplazamiento automático"));
    toggleButton.appendChild(createElement("span", "studio-switch"));
    refs.autoScroll = toggleButton;

    toggleButton.addEventListener(
      "click",
      () => setAutoScroll(!settings.autoScroll),
      { signal: eventController.signal }
    );

    section.appendChild(toggleButton);

    /* Ajuste fino de sincronización para intros o videos desfasados */
    const offsetRow = createElement("div", "studio-range-info");
    offsetRow.style.marginTop = "12px";
    offsetRow.appendChild(createElement("span", "", "Sincronización"));

    offsetValueElement = createElement("strong", "", "0.0s");
    offsetValueElement.setAttribute("aria-live", "polite");
    offsetRow.appendChild(offsetValueElement);
    section.appendChild(offsetRow);

    const offsetActions = createElement("div", "studio-reset-actions");
    const signal = eventController.signal;

    const minusBtn = createElement("button", "studio-reset-secondary", "-0.5s");
    minusBtn.type = "button";
    minusBtn.setAttribute("aria-label", "Atrasar letra medio segundo");
    minusBtn.addEventListener("click", () => updateUserOffsetBy(-0.5), { signal });
    refs.offsetMinus = minusBtn;

    const zeroBtn = createElement("button", "studio-reset-secondary", "0s");
    zeroBtn.type = "button";
    zeroBtn.setAttribute("aria-label", "Restablecer sincronización");
    zeroBtn.addEventListener("click", () => updateUserOffsetBy(0, true), { signal });

    const plusBtn = createElement("button", "studio-reset-secondary", "+0.5s");
    plusBtn.type = "button";
    plusBtn.setAttribute("aria-label", "Adelantar letra medio segundo");
    plusBtn.addEventListener("click", () => updateUserOffsetBy(0.5), { signal });
    refs.offsetPlus = plusBtn;

    offsetActions.append(minusBtn, zeroBtn, plusBtn);
    section.appendChild(offsetActions);

    return section;
  }

  function createPreview() {
    const section = createSection("VISTA PREVIA", "lyricsStudio-preview-label");
    const preview = createElement("div", "studio-preview");
    preview.id = "lyricsStudioPreview";
    preview.setAttribute("aria-hidden", "true");
    refs.preview = preview;

    preview.appendChild(createElement("p", "studio-preview-line", "La música continúa"));
    preview.appendChild(createElement("p", "studio-preview-active", "Sigue el ritmo de la canción"));
    preview.appendChild(createElement("p", "studio-preview-line", "Y encuentra tu momento"));

    section.appendChild(preview);
    return section;
  }

  function createResetSection() {
    const section = createSection("RESTABLECER", "lyricsStudio-reset-label");
    const buttons = createElement("div", "studio-reset-actions");
    const signal = eventController.signal;

    const resetStyle = createElement("button", "studio-reset-secondary", "Restablecer estilo");
    resetStyle.type = "button";
    resetStyle.addEventListener("click", resetStyleSettings, { signal });

    const resetSize = createElement("button", "studio-reset-secondary", "Restablecer tamaño");
    resetSize.type = "button";
    resetSize.addEventListener("click", resetSizeSettings, { signal });

    const resetAll = createElement("button", "studio-reset", "Restablecer todos los ajustes");
    resetAll.type = "button";
    resetAll.addEventListener("click", reset, { signal });

    buttons.appendChild(resetStyle);
    buttons.appendChild(resetSize);
    buttons.appendChild(resetAll);
    section.appendChild(buttons);
    return section;
  }

  /* ---------- Copiar letra ---------- */

  function collectLyricsText() {
    if (!container || !container.isConnected) return "";

    const output = [];

    container.querySelectorAll(".lyric-line").forEach(element => {
      if (element.classList.contains("lyric-gap")) {
        if (output.length && output[output.length - 1] !== "") output.push("");
        return;
      }

      const text = (element.textContent || "").replace(/\s+/g, " ").trim();
      if (text) output.push(text);
    });

    while (output.length && output[output.length - 1] === "") output.pop();

    return output.join("\n");
  }

  function legacyCopy(text) {
    const active = document.activeElement;
    const area = createElement("textarea");

    area.value = text;
    area.setAttribute("readonly", "");
    area.setAttribute("aria-hidden", "true");
    area.style.cssText =
      "position:fixed;top:0;left:0;opacity:0;pointer-events:none;";

    document.body.appendChild(area);
    area.select();

    let copied = false;
    try {
      copied = document.execCommand("copy");
    } catch {}

    area.remove();

    if (active && typeof active.focus === "function") {
      active.focus({ preventScroll: true });
    }

    return copied;
  }

  async function copyText(text) {
    if (navigator.clipboard?.writeText && window.isSecureContext) {
      try {
        await navigator.clipboard.writeText(text);
        return true;
      } catch {}
    }

    return legacyCopy(text);
  }

  async function copyVisibleLyrics() {
    const text = collectLyricsText();

    if (!text) {
      announce("No hay letra para copiar.");
      return;
    }

    const copied = await copyText(text);
    announce(copied ? "Letra copiada al portapapeles." : "No se pudo copiar la letra.");
  }

  function createDataSection() {
    const section = createSection("PREFERENCIAS Y LETRA", "lyricsStudio-data-label");
    const actions = createElement("div", "studio-data-actions");
    const signal = eventController.signal;

    const copyButton = createElement("button", "studio-reset-secondary", "Copiar letra");
    copyButton.type = "button";
    copyButton.addEventListener("click", copyVisibleLyrics, { signal });

    const exportButton = createElement("button", "studio-reset-secondary", "Exportar ajustes");
    exportButton.type = "button";
    exportButton.addEventListener("click", exportSettings, { signal });

    const importButton = createElement("button", "studio-reset-secondary", "Importar ajustes");
    importButton.type = "button";
    importButton.addEventListener("click", () => importInput?.click(), { signal });

    importInput = createElement("input");
    importInput.type = "file";
    importInput.accept = "application/json,.json";
    importInput.hidden = true;
    importInput.tabIndex = -1;
    importInput.setAttribute("aria-hidden", "true");
    importInput.addEventListener("change", handleImportFile, { signal });

    actions.appendChild(copyButton);
    actions.appendChild(exportButton);
    actions.appendChild(importButton);
    section.appendChild(actions);
    section.appendChild(importInput);

    return section;
  }

  function setPanelHidden(hidden) {
    if (!panel) return;
    panel.setAttribute("aria-hidden", hidden ? "true" : "false");
    /* inert saca del orden de tabulación todo el contenido oculto */
    panel.toggleAttribute("inert", hidden);
  }

  function createInterface() {
    trigger = document.getElementById("lyricsStudioTrigger");

    if (!trigger) {
      trigger = createElement("button", "lyrics-studio-trigger", "Aa Lyrics Studio");
      trigger.id = "lyricsStudioTrigger";
      trigger.type = "button";
      trigger.setAttribute("aria-label", "Abrir configuración de letras");
      document.body.appendChild(trigger);
      createdTrigger = true;
    }

    originalTriggerAttributes = snapshotAttributes(trigger, TRIGGER_ATTRIBUTES);

    trigger.setAttribute("aria-expanded", "false");
    trigger.setAttribute("aria-controls", "lyricsStudio");
    trigger.setAttribute("aria-haspopup", "dialog");

    panel = document.getElementById("lyricsStudio");

    if (!panel) {
      panel = createElement("aside");
      panel.id = "lyricsStudio";
      document.body.appendChild(panel);
      createdPanel = true;
    } else {
      originalPanelChildren = Array.from(panel.childNodes).map(node => node.cloneNode(true));
      originalPanelAttributes = snapshotAttributes(panel, PANEL_ATTRIBUTES);
    }

    panel.dataset.studioVersion = "4";
    panel.setAttribute("role", "dialog");
    panel.setAttribute("aria-modal", "false");
    panel.setAttribute("aria-labelledby", "lyricsStudioHeading");
    panel.removeAttribute("aria-label");
    panel.setAttribute("tabindex", "-1");
    setPanelHidden(true);
    panel.replaceChildren();

    const header = createElement("div", "studio-header");
    const heading = createElement("h2", "studio-heading", "Lyrics Studio");
    heading.id = "lyricsStudioHeading";

    const closeButton = createElement("button", "studio-close", "×");
    closeButton.type = "button";
    closeButton.setAttribute("aria-label", "Cerrar Lyrics Studio");
    closeButton.addEventListener("click", () => close(), { signal: eventController.signal });

    header.appendChild(heading);
    header.appendChild(closeButton);
    panel.appendChild(header);

    statusElement = createElement("div", "studio-status", "Esperando letras...");
    statusElement.setAttribute("role", "status");
    statusElement.setAttribute("aria-live", "polite");
    statusElement.setAttribute("aria-atomic", "true");
    panel.appendChild(statusElement);

    panel.appendChild(createOptionGroup("ESTILO", "style", OPTIONS.style));
    panel.appendChild(createSizeSection());
    panel.appendChild(createOptionGroup("MOVIMIENTO", "motion", OPTIONS.motion));
    panel.appendChild(createOptionGroup("ALINEACIÓN", "alignment", OPTIONS.alignment));
    panel.appendChild(createOptionGroup("COLOR ACTIVO", "activeColor", OPTIONS.activeColor));
    panel.appendChild(createScrollSection());
    panel.appendChild(createPreview());
    panel.appendChild(createResetSection());
    panel.appendChild(createDataSection());
  }

  /* =======================================================
     07. ACTUALIZACIÓN DE PREFERENCIAS
  ======================================================= */

  function updateSetting(key, value) {
    if (key === "size") return setSize(value);
    if (key === "autoScroll") return setAutoScroll(value);
    if (!isValidOption(key, value)) return false;
    if (settings[key] === value) return true;

    settings[key] = value;
    applySettings();
    saveSettings();
    return true;
  }

  function setSize(value, persist = true) {
    const parsed = toFiniteNumber(value);
    if (parsed === null) return false;

    settings.size = clamp(Math.round(parsed), MIN_SIZE, MAX_SIZE);
    applySettings();
    if (persist) saveSettings();
    return true;
  }

  function setAutoScroll(value) {
    if (typeof value !== "boolean") return false;
    if (settings.autoScroll === value) return true;

    settings.autoScroll = value;
    applySettings();
    saveSettings();
    return true;
  }

  function emitChange() {
    const snapshot = JSON.stringify(settings);
    if (snapshot === lastEmitted) return;
    lastEmitted = snapshot;

    try {
      document.dispatchEvent(
        new CustomEvent(CHANGE_EVENT, { detail: { ...settings } })
      );
    } catch {}
  }

  function applySettings() {
    if (container && container.isConnected) {
      container.dataset.lyricsStyle = settings.style;
      container.dataset.lyricsMotion = settings.motion;
      container.dataset.lyricsAlignment = settings.alignment;
      container.dataset.lyricsColor = settings.activeColor;
      container.dataset.lyricsAutoscroll = settings.autoScroll ? "true" : "false";
      container.style.setProperty("--lyrics-size", `${settings.size}px`);

      container.dataset.reducedMotion = reducedMotionQuery?.matches ? "true" : "false";
      container.dataset.highContrast = highContrastQuery?.matches ? "true" : "false";
    }

    if (refs.sizeValue) refs.sizeValue.textContent = `${settings.size}px`;

    if (refs.range) {
      refs.range.value = String(settings.size);
      refs.range.setAttribute("aria-valuetext", `${settings.size} píxeles`);
    }

    panel?.querySelectorAll("[data-setting]").forEach(button => {
      const selected = settings[button.dataset.setting] === button.dataset.value;
      button.classList.toggle("is-selected", selected);
      button.setAttribute("aria-pressed", String(selected));
    });

    if (refs.autoScroll) {
      refs.autoScroll.setAttribute("aria-pressed", String(settings.autoScroll));
      refs.autoScroll.dataset.enabled = settings.autoScroll ? "true" : "false";
    }

    if (refs.preview) {
      refs.preview.dataset.lyricsStyle = settings.style;
      refs.preview.dataset.lyricsMotion = settings.motion;
      refs.preview.dataset.lyricsAlignment = settings.alignment;
      refs.preview.dataset.lyricsColor = settings.activeColor;
      refs.preview.style.setProperty("--lyrics-size", `${settings.size}px`);
    }

    refreshOffsetDisplay();
    refreshStatus();
    emitChange();
  }

  /* =======================================================
     08. DETECCIÓN DE ESTADO DE LETRAS
  ======================================================= */

  function detectLyricsState() {
    if (!container || !container.isConnected) return "empty";

    if (container.dataset.lyricsType === "instrumental") {
      return "instrumental";
    }

    const title = normalizeText(
      document.getElementById("lyricsTitle")?.textContent
    ).trim();

    if (LOADING_HINTS.some(hint => title.includes(hint))) {
      return "loading";
    }

    if (title.includes("instrumental")) {
      return "instrumental";
    }

    if (title.includes("error")) {
      return "error";
    }

    const lines = container.querySelectorAll(".lyric-line");

    /* Solo se busca texto de error cuando casi no hay líneas,
       para no recorrer una letra completa en cada cambio */
    if (lines.length <= 2) {
      const text = normalizeText(container.textContent);
      if (ERROR_HINTS.some(hint => text.includes(hint))) return "error";
    }

    if (!lines.length) return "empty";

    if (container.querySelector(".lyric-line[data-time], .lyric-line[data-index]")) {
      return "synced";
    }

    return "plain";
  }

  function refreshStatus() {
    if (!statusElement) return;

    if (container && !container.isConnected) ensureContainer();

    const state = detectLyricsState();

    if (container && container.isConnected) {
      if (container.dataset.lyricsState !== state) {
        container.dataset.lyricsState = state;
      }
    }

    refreshOffsetDisplay();

    /* No pisa un mensaje de accesibilidad que aún se está mostrando */
    if (announceHold) return;

    let text = LABELS[state] || LABELS.empty;

    const source = container?.dataset?.lyricsSource;
    const introOffset = Number(container?.dataset?.lyricsIntroOffset || 0);

    if ((state === "synced" || state === "plain") && source) {
      text += ` · ${source}`;
      if (introOffset > 0) text += ` (Intro +${Math.round(introOffset)}s)`;
    }

    /* Evita reescribir el mismo texto y que un lector lo repita */
    if (statusElement.textContent !== text) {
      statusElement.textContent = text;
    }

    statusElement.classList.toggle("is-synced", state === "synced");
    statusElement.classList.toggle("is-plain", state === "plain");
    statusElement.classList.toggle("is-loading", state === "loading");
    statusElement.classList.toggle("is-error", state === "error");
    statusElement.dataset.state = state;
  }

  /* =======================================================
     09. OBSERVACIÓN DE CAMBIOS
  ======================================================= */

  function scheduleStatusRefresh() {
    if (observerFrame) return;

    observerFrame = requestAnimationFrame(() => {
      observerFrame = 0;
      refreshStatus();
    });
  }

  function watchLyrics() {
    destroyObserver();

    if (!container || !container.isConnected) return;
    if (!("MutationObserver" in window)) return;

    observer = new MutationObserver(scheduleStatusRefresh);

    observer.observe(container, {
      childList: true,
      subtree: true,
      characterData: true,
      attributes: true,
      attributeFilter: [
        "data-lyrics-type",
        "data-lyrics-source",
        "data-lyrics-intro-offset"
      ]
    });

    const title = document.getElementById("lyricsTitle");
    if (title && !container.contains(title)) {
      observer.observe(title, {
        childList: true,
        subtree: true,
        characterData: true
      });
    }
  }

  function destroyObserver() {
    observer?.disconnect();
    observer = null;

    if (observerFrame) {
      cancelAnimationFrame(observerFrame);
      observerFrame = 0;
    }
  }

  /* ---------- Contenedor reemplazado o aún inexistente ---------- */

  function adoptContainer(element) {
    container = element;
    originalContainerAttributes = snapshotAttributes(element, CONTAINER_ATTRIBUTES);
    originalContainerSize = element.style.getPropertyValue("--lyrics-size");
  }

  function ensureContainer() {
    if (destroyed) return false;
    if (container && container.isConnected) return true;

    const fresh = document.getElementById("lyricsContainer");
    if (!fresh) return false;

    adoptContainer(fresh);
    watchLyrics();
    applySettings();
    return true;
  }

  function startWaiting() {
    if (waitObserver || !("MutationObserver" in window)) return;

    waitObserver = new MutationObserver(() => {
      if (waitFrame) return;

      waitFrame = requestAnimationFrame(() => {
        waitFrame = 0;
        if (document.getElementById("lyricsContainer")) {
          stopWaiting();
          initialize();
        }
      });
    });

    waitObserver.observe(document.documentElement, {
      childList: true,
      subtree: true
    });
  }

  function stopWaiting() {
    waitObserver?.disconnect();
    waitObserver = null;

    if (waitFrame) {
      cancelAnimationFrame(waitFrame);
      waitFrame = 0;
    }
  }

  /* =======================================================
     10. PANEL Y NAVEGACIÓN
  ======================================================= */

  function open() {
    if (
      !panel ||
      !trigger ||
      destroyed ||
      !panel.isConnected ||
      !trigger.isConnected
    ) {
      return false;
    }

    if (panel.classList.contains("is-open")) return true;

    ensureContainer();

    previousFocus = document.activeElement;
    panel.classList.add("is-open");
    setPanelHidden(false);
    trigger.setAttribute("aria-expanded", "true");

    const closeButton = panel.querySelector(".studio-close");
    if (closeButton) closeButton.focus({ preventScroll: true });
    else panel.focus({ preventScroll: true });

    refreshStatus();
    return true;
  }

  function close(restoreFocus = true) {
    if (!panel || !trigger) return false;
    if (!panel.classList.contains("is-open")) return true;

    /* Solo se devuelve el foco si el usuario seguía dentro del panel */
    const active = document.activeElement;
    const hadFocus =
      !active || active === document.body || panel.contains(active);

    panel.classList.remove("is-open");
    setPanelHidden(true);
    trigger.setAttribute("aria-expanded", "false");

    if (restoreFocus && hadFocus) {
      if (
        previousFocus &&
        previousFocus.isConnected &&
        typeof previousFocus.focus === "function"
      ) {
        previousFocus.focus({ preventScroll: true });
      } else if (trigger.isConnected) {
        trigger.focus({ preventScroll: true });
      }
    }

    previousFocus = null;
    return true;
  }

  function toggle() {
    if (panel?.classList.contains("is-open")) return close();
    return open();
  }

  /* =======================================================
     11. TECLADO, OPCIONES Y CLICS EXTERIORES
  ======================================================= */

  function handleKeydown(event) {
    if (!panel?.classList.contains("is-open")) return;
    if (event.defaultPrevented || event.isComposing) return;

    if (event.key === "Escape") {
      event.preventDefault();
      close();
    }
  }

  function handlePointerDown(event) {
    if (!panel?.classList.contains("is-open")) return;

    const target = event.target;
    if (!(target instanceof Node)) return;

    if (panel.contains(target) || trigger?.contains(target)) return;
    close(false);
  }

  function handleVisibilityChange() {
    if (document.visibilityState === "hidden") {
      flushSave();
    } else {
      ensureContainer();
      refreshStatus();
    }
  }

  function setupEvents() {
    if (!trigger || !panel || !eventController) return;

    const signal = eventController.signal;

    /* Botones de Estilo, Movimiento, Alineación y Color activo */
    panel.addEventListener(
      "click",
      event => {
        const target = event.target;
        if (!(target instanceof Element)) return;

        const optionButton = target.closest("[data-setting][data-value]");
        if (!optionButton || !panel.contains(optionButton)) return;

        updateSetting(optionButton.dataset.setting, optionButton.dataset.value);
      },
      { signal }
    );

    trigger.addEventListener("click", () => toggle(), { signal });
    document.addEventListener("keydown", handleKeydown, { signal });
    document.addEventListener("pointerdown", handlePointerDown, { signal });
    document.addEventListener("visibilitychange", handleVisibilityChange, { signal });
    window.addEventListener("storage", handleStorageChange, { signal });
    window.addEventListener("pagehide", flushSave, { signal });

    listenMedia(reducedMotionQuery, () => applySettings(), signal);
    listenMedia(highContrastQuery, () => applySettings(), signal);
  }

  /* =======================================================
     12. RESTABLECER AJUSTES
  ======================================================= */

  function resetStyleSettings() {
    settings.style = DEFAULTS.style;
    settings.motion = DEFAULTS.motion;
    settings.alignment = DEFAULTS.alignment;
    settings.activeColor = DEFAULTS.activeColor;

    applySettings();
    saveSettings(true);
  }

  function resetSizeSettings() {
    settings.size = DEFAULTS.size;
    applySettings();
    saveSettings(true);
  }

  function reset() {
    settings = { ...DEFAULTS };
    applySettings();
    saveSettings(true);
  }

  /* =======================================================
     13. EXPORTAR PREFERENCIAS
  ======================================================= */

  function exportSettings() {
    try {
      const payload = {
        application: "Shunel Lyrics Studio",
        version: STORAGE_VERSION,
        exportedAt: new Date().toISOString(),
        settings: { ...settings }
      };

      const blob = new Blob([JSON.stringify(payload, null, 2)], {
        type: "application/json"
      });
      const url = URL.createObjectURL(blob);
      const link = createElement("a");
      link.href = url;
      link.download = `shunel-lyrics-settings-${payload.exportedAt.slice(0, 10)}.json`;

      document.body.appendChild(link);
      link.click();
      link.remove();

      setTimeout(() => URL.revokeObjectURL(url), 4000);
      announce("Preferencias exportadas.");
      return true;
    } catch (error) {
      console.error("[Lyrics Studio] Error exportando preferencias.", error);
      announce("No se pudieron exportar las preferencias.");
      return false;
    }
  }

  /* =======================================================
     14. IMPORTAR PREFERENCIAS
  ======================================================= */

  function applyImportedData(data) {
    let parsed = data;

    if (typeof parsed === "string") {
      try {
        parsed = JSON.parse(parsed);
      } catch {
        return false;
      }
    }

    if (!isPlainObject(parsed)) return false;

    const source = extractSource(parsed);

    /* Un JSON sin ningún ajuste reconocible no debe borrar lo actual */
    if (!isPlainObject(source) || countValidKeys(source) === 0) return false;

    settings = validateSettings(source, settings);
    applySettings();
    saveSettings(true);
    return true;
  }

  async function handleImportFile(event) {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;

    if (file.size > MAX_IMPORT_BYTES) {
      announce("El archivo de preferencias es demasiado grande.");
      return;
    }

    try {
      const text = await file.text();
      const imported = applyImportedData(text);

      announce(
        imported
          ? "Preferencias importadas correctamente."
          : "El archivo no contiene ajustes válidos."
      );
    } catch (error) {
      console.warn("[Lyrics Studio] Archivo de preferencias inválido.", error);
      announce("No se pudo importar el archivo.");
    }
  }

  function importSettings(data) {
    const imported = applyImportedData(data);
    if (imported) announce("Preferencias importadas correctamente.");
    return imported;
  }

  /* =======================================================
     15. MENSAJES ACCESIBLES
  ======================================================= */

  function announce(message) {
    if (!statusElement) return;

    if (announceTimer) clearTimeout(announceTimer);

    announceHold = true;
    statusElement.textContent = message;
    statusElement.dataset.state = "info";
    statusElement.classList.remove("is-synced", "is-plain", "is-loading", "is-error");

    announceTimer = setTimeout(() => {
      announceTimer = null;
      announceHold = false;
      refreshStatus();
    }, ANNOUNCE_HOLD);
  }

  /* =======================================================
     16. LIMPIEZA Y DESTRUCCIÓN
  ======================================================= */

  function teardown() {
    flushSave();
    close(false);
    destroyObserver();
    stopWaiting();

    if (announceTimer) {
      clearTimeout(announceTimer);
      announceTimer = null;
    }
    announceHold = false;

    eventController?.abort();
    eventController = null;

    mediaCleanups.splice(0).forEach(cleanup => {
      try {
        cleanup();
      } catch {}
    });

    /* Restaura el contenedor tal como estaba */
    if (container) {
      restoreAttributes(container, originalContainerAttributes);

      if (originalContainerSize) {
        container.style.setProperty("--lyrics-size", originalContainerSize);
      } else {
        container.style.removeProperty("--lyrics-size");
      }
    }

    if (trigger) {
      if (createdTrigger) trigger.remove();
      else restoreAttributes(trigger, originalTriggerAttributes);
    }

    if (panel) {
      if (createdPanel) {
        panel.remove();
      } else if (originalPanelChildren) {
        panel.replaceChildren(...originalPanelChildren.map(node => node.cloneNode(true)));
        panel.classList.remove("is-open");
        restoreAttributes(panel, originalPanelAttributes);
      }
    }

    container = null;
    panel = null;
    trigger = null;
    statusElement = null;
    offsetValueElement = null;
    importInput = null;

    Object.keys(refs).forEach(key => {
      refs[key] = null;
    });

    originalPanelChildren = null;
    originalPanelAttributes = null;
    originalTriggerAttributes = null;
    originalContainerAttributes = null;
    originalContainerSize = null;
    previousFocus = null;

    createdPanel = false;
    createdTrigger = false;

    reducedMotionQuery = null;
    highContrastQuery = null;

    lastEmitted = "";
    initialized = false;
  }

  function destroy() {
    if (destroyed) return;
    teardown();
    destroyed = true;
  }

  /* =======================================================
     17. INICIALIZACIÓN
  ======================================================= */

  function initialize() {
    if (initialized || destroyed) return;

    const lyricsContainer = document.getElementById("lyricsContainer");

    /* Si el contenedor se crea más tarde, se espera sin bloquear */
    if (!lyricsContainer) {
      startWaiting();
      return;
    }

    stopWaiting();
    adoptContainer(lyricsContainer);

    reducedMotionQuery = safeMediaQuery("(prefers-reduced-motion: reduce)");
    highContrastQuery = safeMediaQuery("(prefers-contrast: more)");

    loadSettings();
    eventController = new AbortController();

    try {
      createInterface();
      if (!trigger || !panel) throw new Error("No se pudo crear la interfaz.");

      setupEvents();
      watchLyrics();
      initialized = true;
      applySettings();
    } catch (error) {
      console.error("[Lyrics Studio] Error al inicializar.", error);
      teardown();
    }
  }

  function init() {
    destroyed = false;
    initialize();
    return isInitialized();
  }

  /* =======================================================
     18. API PÚBLICA
  ======================================================= */

  function getSettings() {
    return { ...settings };
  }

  function getLyricsState() {
    return detectLyricsState();
  }

  function getOptions() {
    return {
      style: OPTIONS.style.map(option => [...option]),
      motion: OPTIONS.motion.map(option => [...option]),
      alignment: OPTIONS.alignment.map(option => [...option]),
      activeColor: OPTIONS.activeColor.map(option => [...option]),
      defaults: { ...DEFAULTS },
      minSize: MIN_SIZE,
      maxSize: MAX_SIZE,
      minOffset: MIN_OFFSET,
      maxOffset: MAX_OFFSET
    };
  }

  function isInitialized() {
    return initialized && !destroyed;
  }

  /* =======================================================
     19. COMPATIBILIDAD CON SHUNEL
  ======================================================= */

  window.ShunelLyricsStudio = {
    version: VERSION,
    changeEvent: CHANGE_EVENT,
    init,
    getSettings,
    getLyricsState,
    open,
    close,
    toggle,
    setStyle: value => updateSetting("style", value),
    setSize,
    setMotion: value => updateSetting("motion", value),
    setAlignment: value => updateSetting("alignment", value),
    setActiveColor: value => updateSetting("activeColor", value),
    setAutoScroll,
    reset,
    refresh: refreshStatus,
    refreshLyrics: refreshStatus,
    destroyObserver,
    getOptions,
    isInitialized,
    resetStyle: resetStyleSettings,
    resetSize: resetSizeSettings,
    exportSettings,
    importSettings,
    destroy
  };

  /* =======================================================
     20. ARRANQUE AUTOMÁTICO
  ======================================================= */

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", initialize, { once: true });
  } else {
    initialize();
  }

})();
