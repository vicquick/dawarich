import assert from "node:assert/strict"
import test from "node:test"
import { expression, validateStyleMin } from "@maplibre/maplibre-gl-style-spec"
import { DataLoader } from "controllers/maps/maplibre/data_loader"
import { PlacesLayer } from "maps_maplibre/layers/places_layer"
import { TracksMvtLayer } from "maps_maplibre/layers/tracks_mvt_layer"
import { LIVE_TRACKS } from "maps_maplibre/utils/track_source_filter"

// This fork's own look and filters on the map, checked against the style spec
// MapLibre itself uses: an expression it rejects makes a layer vanish.
function fakeMap() {
  const layers = new Map()
  const sources = new Map()
  return {
    layers,
    addSource: (id, config) => sources.set(id, config),
    getSource: (id) => sources.get(id),
    addLayer: (config) => layers.set(config.id, structuredClone(config)),
    getLayer: (id) => layers.get(id),
    getFilter: (id) => layers.get(id)?.filter,
    setFilter: (id, filter) => {
      layers.get(id).filter = filter ?? undefined
    },
    setPaintProperty: (id, name, value) => {
      layers.get(id).paint[name] = value
    },
    setLayoutProperty: (id, name, value) => {
      layers.get(id).layout = { ...layers.get(id).layout, [name]: value }
    },
    getStyle: () => ({ layers: [...layers.values()] }),
    on() {},
    off() {},
  }
}

function evaluate(definition, properties, type) {
  const parsed = expression.createExpression(definition, { type })
  assert.equal(parsed.result, "success", JSON.stringify(parsed.value))
  return parsed.value.evaluate({ zoom: 12 }, { properties, type: 2 })
}

function tracks(options = {}) {
  const map = fakeMap()
  const layer = new TracksMvtLayer(map, { tracksEnabled: true, ...options })
  layer.add({})
  const shows = (properties) => {
    const { filter } = map.layers.get("tracks-mvt")
    return filter ? evaluate(filter, properties, "boolean") : true
  }
  const color = (id) =>
    String(
      evaluate(
        map.layers.get("tracks-mvt").paint["line-color"],
        { id },
        "color",
      ),
    )
  return { map, layer, shows, color }
}

test("neighbouring tracks differ in colour, one track always keeps its own", () => {
  const { color } = tracks()
  const day = Array.from({ length: 10 }, (_, index) => color(100 + index))
  assert.equal(new Set(day).size, 10)
  assert.equal(color(100), color(110))
})

test("a track colour picked in the settings replaces the palette", () => {
  const { map, layer } = tracks()
  layer.setColors({ trackColor: "#123456" })
  assert.equal(map.layers.get("tracks-mvt").paint["line-color"], "#123456")
})

test("hiding a source leaves the other tracks on the map", () => {
  const { layer, shows } = tracks()
  layer.setSourceFilter([7])
  assert.equal(shows({ import_id: 7 }), false)
  assert.equal(shows({ import_id: 8 }), true)
  assert.equal(shows({}), true)

  layer.setSourceFilter([LIVE_TRACKS])
  assert.equal(shows({}), false)
  assert.equal(shows({ import_id: 7 }), true)

  layer.setSourceFilter([])
  assert.equal(shows({}), true)
})

test("the saved-places layers are valid MapLibre layers", () => {
  const map = fakeMap()
  new PlacesLayer(map).add({ type: "FeatureCollection", features: [] })
  const layers = [...map.layers.values()]
  const errors = validateStyleMin({
    version: 8,
    glyphs: "https://x.test/{fontstack}/{range}.pbf",
    sources: {
      [layers[0].source]: {
        type: "geojson",
        promoteId: "id",
        data: { type: "FeatureCollection", features: [] },
      },
    },
    layers,
  })
  assert.deepEqual(
    errors.map((error) => error.message),
    [],
  )
})

test("only places with a colour from the server get a pin", () => {
  const map = fakeMap()
  new PlacesLayer(map).add({ type: "FeatureCollection", features: [] })
  const { filter } = map.layers.get("places")
  const shown = (color) =>
    evaluate(filter, { featureKind: "center", color }, "boolean")
  assert.equal(shown("#ff0000"), true)
  assert.equal(shown(null), false)
})

test("an emoji in a place name stays out of the label the map draws", () => {
  const place = (name) => ({ id: 1, name, latitude: "1", longitude: "2" })
  const label = (name) =>
    new DataLoader().placesToGeoJSON([place(name)]).features[1].properties
  assert.equal(label("🏠 Zuhause").label, "Zuhause")
  assert.equal(label("🏠 Zuhause").name, "🏠 Zuhause")
  assert.equal(label("Café 1. Straße").label, "Café 1. Straße")
  assert.equal(label(null).label, "")
})
