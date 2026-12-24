import { BaseLayer } from "maps_maplibre/layers/base_layer"

const ARCHIVED_COLOR = "#94a3b8"
const FALLBACK_COLOR = "#6366f1"
const SELECTION_COLOR = "#1a73e8"

const isArchived = ["==", ["get", "archived"], true]
const isGeofence = ["==", ["get", "geofence"], true]
const isSelected = ["boolean", ["feature-state", "selected"], false]
const isPressed = ["boolean", ["feature-state", "pop"], false]
const placeColor = [
  "case",
  isArchived,
  ARCHIVED_COLOR,
  ["coalesce", ["get", "color"], FALLBACK_COLOR],
]

// vicquick fork: the server gives a colour only to places that belong on the
// map; untagged ones and those only in the default list come without.
const ofKind = (kind) => [
  "all",
  ["==", ["get", "featureKind"], kind],
  ["to-boolean", ["get", "color"]],
]

const byZoom = (...stops) => ["interpolate", ["linear"], ["zoom"], ...stops]

/**
 * Saved places: the area a visit counts for (optional) and a pin per place.
 *
 * vicquick fork: pins are flat dots in the tag colour. The selected one gets a
 * blue ring that springs in (see fork_place_pins.js). Names come late and
 * sparse, since hundreds of them at city zoom are a wall of text.
 */
export class PlacesLayer extends BaseLayer {
  constructor(map, options = {}) {
    super(map, { id: "places", ...options })
    this.boundariesVisible = options.boundariesVisible === true
  }

  setBoundariesVisible(visible) {
    this.boundariesVisible = visible
    this.setVisibility(this.visible)
  }

  setVisibility(visible) {
    const boundaryIds = [`${this.id}-radius-fill`, `${this.id}-radius-outline`]
    this.getLayerIds().forEach((layerId) => {
      if (!this.map.getLayer(layerId)) return

      const shown =
        visible && (this.boundariesVisible || !boundaryIds.includes(layerId))
      this.map.setLayoutProperty(
        layerId,
        "visibility",
        shown ? "visible" : "none",
      )
    })
  }

  getSourceConfig() {
    return {
      type: "geojson",
      // Feature state (the selection ring) is keyed by the place id.
      promoteId: "id",
      data: this.data || {
        type: "FeatureCollection",
        features: [],
      },
    }
  }

  getLayerConfigs() {
    return [
      {
        id: `${this.id}-radius-fill`,
        type: "fill",
        source: this.sourceId,
        filter: ofKind("boundary"),
        paint: {
          "fill-color": placeColor,
          "fill-opacity": ["case", isArchived, 0.04, 0.1],
        },
      },
      {
        id: `${this.id}-radius-outline`,
        type: "line",
        source: this.sourceId,
        filter: ofKind("boundary"),
        paint: {
          "line-color": [
            "case",
            isArchived,
            ARCHIVED_COLOR,
            isGeofence,
            "#f59e0b",
            ["coalesce", ["get", "color"], FALLBACK_COLOR],
          ],
          "line-width": ["case", isArchived, 2, isGeofence, 4, 2],
          "line-opacity": ["case", isArchived, 0.3, isGeofence, 1, 0.65],
        },
      },
      {
        id: this.id,
        type: "circle",
        source: this.sourceId,
        filter: ofKind("center"),
        paint: {
          "circle-radius": byZoom(8, 3.5, 12, 5, 15, 6.5, 18, 8.5),
          "circle-color": placeColor,
          "circle-opacity": ["case", isArchived, 0.4, 1],
        },
      },
      {
        id: `${this.id}-ring`,
        type: "circle",
        source: this.sourceId,
        filter: ofKind("center"),
        paint: {
          "circle-radius": byZoom(8, 5, 12, 6.5, 15, 8, 18, 10),
          "circle-color": "rgba(0,0,0,0)",
          "circle-stroke-color": SELECTION_COLOR,
          "circle-stroke-width": ["case", isPressed, 4.5, isSelected, 2.5, 0],
          "circle-stroke-opacity": ["case", isSelected, 1, 0],
          "circle-stroke-width-transition": { duration: 170, delay: 0 },
          "circle-stroke-opacity-transition": { duration: 150, delay: 0 },
        },
      },
      {
        id: `${this.id}-labels`,
        type: "symbol",
        source: this.sourceId,
        filter: ofKind("center"),
        minzoom: 15,
        layout: {
          "text-field": ["get", "label"],
          // The only font the basemap's glyph source has.
          "text-font": ["Noto Sans Regular"],
          "text-size": byZoom(15, 10, 18, 12.5),
          "text-offset": [0, 1.1],
          "text-anchor": "top",
          "text-optional": true,
          "text-allow-overlap": false,
          "text-padding": 8,
          "text-max-width": 7,
          // When names collide, the ones that matter most survive.
          "symbol-sort-key": [
            "match",
            ["get", "state"],
            "home",
            0,
            "work",
            1,
            "favourite",
            2,
            "starred",
            3,
            "want_to_go",
            4,
            5,
          ],
        },
        paint: {
          "text-color": "#111827",
          "text-halo-color": "#ffffff",
          "text-halo-width": 2,
          "text-opacity": ["case", isArchived, 0.5, 1],
        },
      },
    ]
  }

  getLayerIds() {
    return ["-radius-fill", "-radius-outline", "", "-ring", "-labels"].map(
      (suffix) => `${this.id}${suffix}`,
    )
  }
}
