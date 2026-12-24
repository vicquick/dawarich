import { VectorTileLayer } from "maps_maplibre/layers/base_layer"
import {
  hiddenTrackSources,
  storeHiddenTrackSources,
  trackSourceFilter,
} from "maps_maplibre/utils/track_source_filter"

const DEFAULT_TRACK_COLOR = "#6366F1"

// vicquick fork: every track has its own colour, picked from its id, so a day
// with several hikes is not one tangle. Legible on light and dark basemaps.
const TRACK_PALETTE = [
  "#3b82f6",
  "#f97316",
  "#a855f7",
  "#10b981",
  "#ef4444",
  "#eab308",
  "#06b6d4",
  "#ec4899",
  "#84cc16",
  "#f43f5e",
]
// A `match`, since ["at", i, ["literal", colours]] is an array of strings that
// MapLibre does not take as a colour.
const PALETTE_COLOR = [
  "match",
  ["%", ["to-number", ["get", "id"], 0], TRACK_PALETTE.length],
  ...TRACK_PALETTE.flatMap((color, index) => [index, color]),
  TRACK_PALETTE[0],
]

/**
 * Vector-tile line layer for canonical backend Tracks.
 */
export class TracksMvtLayer extends VectorTileLayer {
  constructor(map, options = {}) {
    const tracksEnabled = options.tracksEnabled === true
    super(map, {
      id: "tracks-mvt",
      ...options,
      visible: tracksEnabled,
    })
    this.tileKind = "tracks"
    this.flightBounds = ["start_timestamp", "end_timestamp"]
    this.tracksEnabled = tracksEnabled
    this.trackColor = options.trackColor || DEFAULT_TRACK_COLOR
    this.speedColoring = options.speedColoring === true
    this.speedColorScale = options.speedColorScale
    this.hiddenSources = hiddenTrackSources()
    this.onEmptyTracks = options.onEmptyTracks || null
    this._sourceDataHandler = null
    this._emptyTracksReported = false
  }

  add(data, beforeId = null) {
    super.add(data, beforeId)
    if (this.hiddenSources.length) this._applyFlightFilter()
    this._emptyTracksReported = false
    this._watchEmptyTracks()
  }

  remove() {
    this._unwatchEmptyTracks()
    super.remove()
  }

  _watchEmptyTracks() {
    if (this._sourceDataHandler || !this.onEmptyTracks) return

    this._sourceDataHandler = (event) => {
      if (event?.sourceId !== this.sourceId || !event?.isSourceLoaded) return
      if (this._emptyTracksReported || !this.tracksEnabled) return

      const features =
        this.map.querySourceFeatures?.(this.sourceId, {
          sourceLayer: "tracks",
        }) ?? []
      if (features.length > 0) {
        this._unwatchEmptyTracks()
        return
      }

      this._emptyTracksReported = true
      this.onEmptyTracks()
    }
    this.map.on("sourcedata", this._sourceDataHandler)
  }

  _unwatchEmptyTracks() {
    if (!this._sourceDataHandler) return

    this.map.off("sourcedata", this._sourceDataHandler)
    this._sourceDataHandler = null
  }

  getLayerConfigs() {
    return [
      {
        id: this.id,
        type: "line",
        source: this.sourceId,
        "source-layer": "tracks",
        layout: {
          "line-join": "round",
          "line-cap": "round",
        },
        paint: {
          "line-color": this._lineColor(),
          // vicquick fork: wider when zoomed in, so a hike reads as a route.
          "line-width": [
            "interpolate",
            ["linear"],
            ["zoom"],
            8,
            3.5,
            12,
            5,
            16,
            7,
          ],
          "line-opacity": 0.95,
        },
      },
    ]
  }

  /** vicquick fork: hide tracks by source, on top of the flight filter. */
  setSourceFilter(hidden) {
    this.hiddenSources = hidden
    storeHiddenTrackSources(hidden)
    this._applyFlightFilter()
  }

  _applyFlightFilter() {
    super._applyFlightFilter()
    const bySource = trackSourceFilter(this.hiddenSources)
    if (!bySource || !this.map.getLayer(this.id)) return
    const byFlight = this.map.getFilter(this.id)
    this.map.setFilter(
      this.id,
      byFlight ? ["all", byFlight, bySource] : bySource,
    )
  }

  setEnabled(enabled) {
    this.tracksEnabled = enabled === true
    this.toggle(this.tracksEnabled)
  }

  setColors({ trackColor } = {}) {
    if (trackColor) this.trackColor = trackColor
    this._repaint()
  }

  _repaint() {
    if (!this.map.getLayer(this.id)) return
    this.map.setPaintProperty(this.id, "line-color", this._lineColor())
  }

  _lineColor() {
    if (!this.speedColoring) {
      // vicquick fork: a colour the user picked wins over the palette.
      const picked =
        this.trackColor.toLowerCase() !== DEFAULT_TRACK_COLOR.toLowerCase()
      return picked ? this.trackColor : PALETTE_COLOR
    }

    const defaults = "0:#00ff00|15:#00ffff|30:#ff00ff|50:#ffff00|100:#ff3300"
    const parse = (scale) => {
      const stops = new Map()
      for (const segment of String(scale).split("|")) {
        const [speed, color, extra] = segment.split(":")
        const value = Number(speed)
        if (
          !speed?.trim() ||
          !Number.isFinite(value) ||
          value < 0 ||
          !/^#[0-9a-f]{6}$/i.test(color) ||
          extra !== undefined
        )
          return []
        stops.set(value, color)
      }
      return [...stops].sort(([a], [b]) => a - b)
    }
    let stops = parse(this.speedColorScale)
    if (stops.length < 2) stops = parse(defaults)
    return [
      "interpolate",
      ["linear"],
      [
        "to-number",
        ["coalesce", ["get", "segment_speed"], ["get", "avg_speed"]],
        0,
      ],
      ...stops.flatMap(([speed, color]) => [speed, ["to-color", color]]),
    ]
  }

  setSpeedColoring({ enabled, scale } = {}) {
    const changed = this.speedColoring !== (enabled === true)
    this.speedColoring = enabled === true
    this.speedColorScale = scale
    if (!changed) {
      this._repaint()
      return
    }

    this._rebuild({ startAt: this.startAt, endAt: this.endAt })
  }

  _appendTileParams(params) {
    if (this.speedColoring) params.set("speed_coloring", "true")
  }
}
