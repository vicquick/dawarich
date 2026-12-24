/**
 * vicquick fork: a saved place opens our place sheet, and the tapped pin wears
 * a blue ring until that sheet closes. The ring is feature state on the places
 * source, keyed by the place id (`promoteId`).
 */
import { translate } from "i18n"

const SOURCE = "places-source"
const POP_MS = 160

export function openPlaceSheet(controller, feature) {
  const { properties } = feature
  const tags = parseTags(properties.tags)
  // The outline of a place's visit area opens it too, so the position comes
  // from the properties; the geometry may be a polygon.
  document.dispatchEvent(
    new CustomEvent("place-sheet:open", {
      detail: {
        name: properties.name || translate("map_info.place"),
        address: properties.note || "",
        lat: Number(properties.latitude),
        lon: Number(properties.longitude),
        type: tags[0]?.name || "Saved place",
        tags,
        savedPlaceId: properties.id,
      },
    }),
  )
  selectPin(controller, properties.id)
}

export function attachPlaceSelection(controller) {
  window.dawarichClearPlaceSel = () => clearPin(controller)
  // One marker after tagging or saving, without reloading the whole layer.
  window.dawarichUpsertPlace = (place) => {
    if (!place) return
    controller.placesManager.handlePlaceUpdated({ detail: { place } })
  }
  controller._clearPlaceSelection = window.dawarichClearPlaceSel
}

export function detachPlaceSelection(controller) {
  clearTimeout(controller._pinTimer)
  if (window.dawarichClearPlaceSel !== controller._clearPlaceSelection) return
  window.dawarichClearPlaceSel = null
  window.dawarichUpsertPlace = null
}

function parseTags(tags) {
  if (typeof tags !== "string") return tags || []
  try {
    return JSON.parse(tags)
  } catch {
    return []
  }
}

function setPinState(controller, id, state) {
  const { map } = controller
  if (id == null || !map?.getSource(SOURCE)) return
  map.setFeatureState({ source: SOURCE, id }, state)
}

function selectPin(controller, id) {
  if (controller._selectedPin !== id) clearPin(controller)
  controller._selectedPin = id
  setPinState(controller, id, { selected: true, pop: true })
  clearTimeout(controller._pinTimer)
  controller._pinTimer = setTimeout(
    () => setPinState(controller, id, { pop: false }),
    POP_MS,
  )
}

function clearPin(controller) {
  setPinState(controller, controller._selectedPin, {
    selected: false,
    pop: false,
  })
  controller._selectedPin = null
}
