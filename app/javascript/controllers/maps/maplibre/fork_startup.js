/**
 * vicquick fork: how our map opens. Upstream's map_startup.js calls
 * forkMapOptions() before it creates the map and attachForkMap() right after,
 * so a merge only has to keep those two calls.
 */
import { installMapPadding } from "controllers/maps/maplibre/map_overlay_padding"
import * as maplibregl from "maplibre-gl"
import { getCurrentTheme } from "maps_maplibre/utils/popup_theme"

// Picture basemaps are complete style files under /public. Nothing of ours is
// drawn into them, so tile categories and POI groups do not apply.
export const RASTER_BASEMAPS = ["transit", "topo", "aerial", "mapy"]

const START_ZOOM = 14
const GEOLOCATE_KEY = "dawarichGeolocate"

/** Camera and basemap for a new map. `lastView` is what upstream restores. */
export function forkMapOptions(controller, lastView) {
  // Start where the user was last recorded, not on the oldest data.
  const latest = latestPosition(controller)
  const view = latest || lastView
  return {
    mapStyle: themeBasemap(controller),
    ...(view ? { center: view.center, zoom: view.zoom } : {}),
  }
}

function latestPosition(controller) {
  if (!controller.hasCurrentPositionValue) return null
  const { longitude, latitude } = controller.currentPositionValue
  if (!Number.isFinite(longitude) || !Number.isFinite(latitude)) return null
  return { center: [longitude, latitude], zoom: START_ZOOM }
}

/** The basemap follows the UI theme, unless the user built a custom style. */
export function themeBasemap(controller) {
  if (controller?.settings?.mapStyle === "custom") return "custom"
  return getCurrentTheme() === "dark" ? "dark" : "white"
}

/** The basemap on screen: what the user picked, else the theme's. */
export function activeBasemap(controller) {
  return controller._userBasemap || controller._currentBasemap || null
}

export function attachForkMap(controller) {
  const { map } = controller

  // Search, place sheet, traffic and Stories controls live in their own
  // Stimulus controllers and find the map here.
  window.dawarichMap = map
  installMapPadding(map)

  controller._currentBasemap = themeBasemap(controller)
  window.dawarichActiveBasemap = () => activeBasemap(controller)
  window.dawarichSelectBasemap = (name) =>
    controller.settingsController?.style.selectBasemap(name)
  followTheme(controller)
  addGeolocation(controller)
}

export function detachForkMap(controller) {
  controller._themeObserver?.disconnect()
  controller._themeObserver = null
  if (window.dawarichMap !== controller.map) return
  window.dawarichMap = null
  window.dawarichActiveBasemap = null
  window.dawarichSelectBasemap = null
  window.dawarichMapPadding = null
}

function followTheme(controller) {
  if (typeof MutationObserver === "undefined") return
  controller._themeObserver = new MutationObserver(() => {
    // A satellite or topo map stays when the UI theme changes.
    if (RASTER_BASEMAPS.includes(controller._userBasemap)) return
    const wanted = themeBasemap(controller)
    if (wanted === activeBasemap(controller)) return
    controller._userBasemap = null
    controller._currentBasemap = wanted
    controller.settingsController?.style.applyMapStyle(wanted)
  })
  controller._themeObserver.observe(document.documentElement, {
    attributes: true,
    attributeFilter: ["data-theme", "class"],
  })
}

function storedGeolocation(value) {
  try {
    if (value === undefined) return localStorage.getItem(GEOLOCATE_KEY)
    localStorage.setItem(GEOLOCATE_KEY, value)
  } catch {
    /* private mode */
  }
  return null
}

// Locate the user on arrival, but respect that they switched it off: the
// choice used to last only until the next page load.
function addGeolocation(controller) {
  const { map } = controller
  const control = new maplibregl.GeolocateControl({
    positionOptions: { enableHighAccuracy: true },
    trackUserLocation: true,
    showUserLocation: true,
    showUserHeading: true,
  })
  controller.geolocateControl = control
  map.addControl(control, "bottom-left")

  control.on("trackuserlocationstart", () => storedGeolocation("on"))
  control.on("trackuserlocationend", () => {
    // Also fires when panning only moves tracking to the background.
    if (control._watchState === "OFF") storedGeolocation("off")
  })
  const locate = () => {
    if (storedGeolocation() !== "off") control.trigger()
  }
  if (map.loaded()) locate()
  else map.once("load", locate)
}
