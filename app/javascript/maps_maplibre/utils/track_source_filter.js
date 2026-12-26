/**
 * vicquick fork: tracks can be hidden by source. A track recorded live carries
 * no import id; -1 stands for those. The choice is kept per browser.
 */
export const LIVE_TRACKS = -1

const STORAGE_KEY = "dawarichTrackSourceHidden"

export function hiddenTrackSources() {
  try {
    const stored = JSON.parse(localStorage.getItem(STORAGE_KEY) || "[]")
    return Array.isArray(stored) ? stored : []
  } catch {
    return []
  }
}

export function storeHiddenTrackSources(hidden) {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(hidden))
  } catch {
    /* private mode: applies until the page is reloaded */
  }
}

/** MapLibre filter that keeps every track not hidden; null keeps all. */
export function trackSourceFilter(hidden) {
  if (!hidden?.length) return null
  return [
    "!",
    [
      "in",
      ["coalesce", ["get", "import_id"], LIVE_TRACKS],
      ["literal", hidden],
    ],
  ]
}
