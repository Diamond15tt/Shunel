
/* SHUNEL — Artist Radio */

import { startArtistRadio } from "./recommendations.js";

let currentRadio = null;
let generation = 0;

function createRequestController(externalSignal) {
  const controller = new AbortController();

  let removeExternalListener = () => {};

  if (externalSignal) {
    if (externalSignal.aborted) {
      controller.abort();
    } else {
      const abortFromExternal = () => controller.abort();

      externalSignal.addEventListener(
        "abort",
        abortFromExternal,
        { once: true }
      );

      removeExternalListener = () => {
        externalSignal.removeEventListener(
          "abort",
          abortFromExternal
        );
      };
    }
  }

  return {
    controller,
    removeExternalListener
  };
}

export async function startRadio(artist, options = {}) {
  const name = String(artist || "")
    .trim()
    .slice(0, 120);

  if (!name) {
    throw new TypeError(
      "Indica el nombre de un artista."
    );
  }

  const requestId = ++generation;

  currentRadio?.controller.abort();

  const {
    controller,
    removeExternalListener
  } = createRequestController(options.signal);

  const request = {
    artist: name,
    controller,
    tracks: [],
    index: 0
  };

  currentRadio = request;

  try {
    const tracks = await startArtistRadio(name, {
      ...options,
      signal: controller.signal,
      limit: options.limit || 15
    });

    if (
      requestId !== generation ||
      controller.signal.aborted
    ) {
      return [];
    }

    request.tracks = Array.isArray(tracks)
      ? tracks
      : [];

    document.dispatchEvent(
      new CustomEvent("shunel:radio-started", {
        detail: {
          artist: name,
          tracks: request.tracks
        }
      })
    );

    return request.tracks;

  } catch (error) {
    if (
      requestId !== generation ||
      controller.signal.aborted ||
      error?.name === "AbortError"
    ) {
      if (currentRadio === request) {
        currentRadio = null;
      }

      return [];
    }

    if (currentRadio === request) {
      currentRadio = null;
    }

    throw error;

  } finally {
    removeExternalListener();
  }
}

export function getRadioState() {
  if (!currentRadio) return null;

  return {
    artist: currentRadio.artist,
    tracks: [...currentRadio.tracks],
    index: currentRadio.index
  };
}

export function stopRadio() {
  generation++;

  currentRadio?.controller.abort();
  currentRadio = null;

  document.dispatchEvent(
    new CustomEvent("shunel:radio-stopped")
  );
}

export function playRadioTrack(index = 0) {
  if (
    !currentRadio ||
    !Number.isInteger(index) ||
    index < 0 ||
    index >= currentRadio.tracks.length
  ) {
    return false;
  }

  currentRadio.index = index;

  const track = currentRadio.tracks[index];

  document.dispatchEvent(
    new CustomEvent("shunel:play-request", {
      detail: {
        track,
        source: "artist-radio"
      }
    })
  );

  return true;
}

document.addEventListener(
  "shunel:radio-ready",
  event => {
    const tracks = event.detail?.tracks;

    if (Array.isArray(tracks)) {
      document.dispatchEvent(
        new CustomEvent("shunel:radio-results", {
          detail: event.detail
        })
      );
    }
  }
);
