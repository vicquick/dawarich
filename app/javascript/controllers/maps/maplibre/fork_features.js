/**
 * vicquick fork: the managers upstream does not have. The map controller calls
 * buildForkFeatures() once its own managers exist and destroyForkFeatures() on
 * disconnect; everything else of ours hangs off this file.
 */
import { DirectionsManager } from "controllers/maps/maplibre/directions_manager"
import { DopManager } from "controllers/maps/maplibre/dop_manager"
import {
  attachPlaceSelection,
  detachPlaceSelection,
} from "controllers/maps/maplibre/fork_place_pins"
import { detachForkMap } from "controllers/maps/maplibre/fork_startup"
import { ImmichManager } from "controllers/maps/maplibre/immich_manager"
import { POIsManager } from "controllers/maps/maplibre/pois_manager"
import { StreetView } from "controllers/maps/maplibre/street_view"
import { TrackProfileManager } from "controllers/maps/maplibre/track_profile"
import { TrailsManager } from "controllers/maps/maplibre/trails_manager"
import { WeatherManager } from "controllers/maps/maplibre/weather_manager"
import {
  hiddenTrackSources,
  LIVE_TRACKS,
} from "maps_maplibre/utils/track_source_filter"

// Reached from other Stimulus controllers (Layers menu, place sheet, …).
const GLOBALS = {
  dawarichDirections: "directionsManager",
  dawarichStreetView: "streetView",
  dawarichImmich: "immichManager",
  dawarichWeather: "weatherManager",
  dawarichTrackProfile: "trackProfile",
  dawarichTrails: "trailsManager",
  dawarichDop: "dopManager",
}

export function buildForkFeatures(controller) {
  const { map } = controller

  controller.directionsManager = new DirectionsManager(controller)
  controller.poisManager = new POIsManager(controller)
  controller.streetView = new StreetView(controller)
  controller.immichManager = new ImmichManager(controller)
  controller.weatherManager = new WeatherManager(controller)
  controller.trackProfile = new TrackProfileManager(controller)
  controller.trailsManager = new TrailsManager(controller)
  controller.dopManager = new DopManager(controller)
  for (const [name, key] of Object.entries(GLOBALS))
    window[name] = controller[key]

  attachPlaceSelection(controller)
  syncTrackSourceCheckboxes(controller)

  const onceStyled = () => {
    controller.poisManager.setup()
    restoreSharedRoute()
    restoreSharedPlace(map)
  }
  if (map.isStyleLoaded()) onceStyled()
  else map.once("load", onceStyled)

  // Aerial images are added per view; a basemap change drops them, which
  // "idle" catches.
  const refreshAerial = () => controller.dopManager.refresh().catch(() => {})
  map.on("moveend", refreshAerial)
  map.on("idle", refreshAerial)
  refreshAerial()
}

export function destroyForkFeatures(controller) {
  for (const [name, key] of Object.entries(GLOBALS)) {
    if (controller[key] && window[name] === controller[key]) window[name] = null
  }
  detachPlaceSelection(controller)
  detachForkMap(controller)
}

/** Show or hide tracks by where they came from: live, or one imported file. */
export function toggleTrackSource(controller) {
  const hidden = trackSourceCheckboxes(controller)
    .filter((box) => !box.checked)
    .map(trackSourceKey)
  controller.layerManager.getLayer("tracks-mvt")?.setSourceFilter(hidden)
  controller.layerManager.getLayer("map-editor")?.reapplyTileFilters()
}

function syncTrackSourceCheckboxes(controller) {
  const hidden = hiddenTrackSources()
  for (const box of trackSourceCheckboxes(controller))
    box.checked = !hidden.includes(trackSourceKey(box))
}

function trackSourceCheckboxes(controller) {
  return [...controller.element.querySelectorAll("[data-track-source]")]
}

function trackSourceKey(box) {
  const { trackSource } = box.dataset
  return trackSource === "tracking" ? LIVE_TRACKS : Number(trackSource)
}

/** `?dir=` carries a shared route as base64url; the place sheet rebuilds it. */
function restoreSharedRoute() {
  const encoded = new URLSearchParams(window.location.search).get("dir")
  if (!encoded) return
  try {
    const binary = atob(encoded.replace(/-/g, "+").replace(/_/g, "/"))
    const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0))
    const detail = JSON.parse(new TextDecoder().decode(bytes))
    setTimeout(
      () =>
        document.dispatchEvent(
          new CustomEvent("directions:restore", { detail }),
        ),
      600,
    )
  } catch (error) {
    console.warn("[Fork] Ignoring a malformed route link:", error)
  }
}

/** `?p=lon,lat&pname=…` opens the shared place. */
function restoreSharedPlace(map) {
  const query = new URLSearchParams(window.location.search)
  const [lon, lat] = (query.get("p") || "").split(",").map(Number)
  if (!query.get("p") || !Number.isFinite(lon) || !Number.isFinite(lat)) return

  const name = query.get("pname") || `${lat.toFixed(5)}, ${lon.toFixed(5)}`
  setTimeout(() => {
    map.flyTo({ center: [lon, lat], zoom: 17 })
    document.dispatchEvent(
      new CustomEvent("place-sheet:open", { detail: { name, lat, lon } }),
    )
  }, 700)
}
