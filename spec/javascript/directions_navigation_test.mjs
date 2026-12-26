import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import test from "node:test"

const read = (path) =>
  readFile(new URL(`../../app/javascript/${path}`, import.meta.url), "utf8")
const asModule = (code) =>
  `data:text/javascript;base64,${Buffer.from(code).toString("base64")}`

const progressUrl = asModule(
  await read("maps_maplibre/utils/route_progress.js"),
)
const maplibreUrl = asModule(`
  export class Marker {
    setLngLat() { return this }
    addTo() { return this }
    on() { return this }
    setDraggable(value) { this.draggable = value; return this }
    remove() {}
  }
  export class LngLatBounds { extend() { return this } }
`)
const source = (await read("controllers/maps/maplibre/directions_manager.js"))
  .replace('"maplibre-gl"', JSON.stringify(maplibreUrl))
  .replace('"maps_maplibre/utils/route_progress"', JSON.stringify(progressUrl))
const { DirectionsManager } = await import(asModule(source))

const settle = () => new Promise((resolve) => setTimeout(resolve, 5))

class FakeMap {
  sources = new Map()
  layers = new Map()
  listeners = new Map()
  padding = { top: 0, bottom: 0, left: 0, right: 0 }
  on(type, ...rest) {
    this.listeners.set(rest.at(-1), type)
  }
  off(_type, ...rest) {
    this.listeners.delete(rest.at(-1))
  }
  addSource(id, value) {
    this.sources.set(id, value)
  }
  addLayer(layer) {
    this.layers.set(layer.id, layer)
  }
  getSource(id) {
    return this.sources.get(id)
  }
  getLayer(id) {
    return this.layers.get(id)
  }
  removeSource(id) {
    this.sources.delete(id)
  }
  removeLayer(id) {
    this.layers.delete(id)
  }
  getStyle() {
    return { layers: [...this.layers.values()] }
  }
  getCanvas() {
    return { style: {} }
  }
  getZoom() {
    return 12
  }
  getBearing() {
    return 0
  }
  setPitch() {}
  setBearing() {}
  setPadding(value) {
    this.padding = value
  }
  easeTo(options) {
    if (options.padding) this.padding = options.padding
  }
  fitBounds() {
    this.paddingWhenFitted = this.padding
  }
  replaceStyle() {
    this.sources.clear()
    this.layers.clear()
    for (const [fn, type] of [...this.listeners]) {
      if (type === "styledata") fn()
    }
  }
}

// East along the equator, then two turns. 0.001 degrees is about 111 m.
const route = (km = 3.3) => ({
  type: "Feature",
  geometry: {
    type: "LineString",
    coordinates: [
      [0, 0],
      [0.01, 0],
      [0.01, 0.01],
      [0.02, 0.01],
    ],
  },
  properties: {
    distance_km: km,
    duration_s: 300,
    maneuvers: [
      { type: 1, begin_shape_index: 0, time_s: 100, instruction: "Go" },
      { type: 15, begin_shape_index: 1, time_s: 100, instruction: "First" },
      { type: 10, begin_shape_index: 2, time_s: 100, instruction: "Second" },
      { type: 4, begin_shape_index: 3, time_s: 0, instruction: "Arrive" },
    ],
  },
})

function setup({ routes = [route()], location = [0, 0] } = {}) {
  const elements = new Map()
  const element = () => ({
    style: {},
    dataset: {},
    classList: { add() {}, remove() {} },
    append() {},
    appendChild() {},
    insertBefore() {},
    addEventListener() {},
    setAttribute() {},
    querySelectorAll: () => [],
  })
  globalThis.document = {
    visibilityState: "visible",
    head: element(),
    createElement: element,
    getElementById: (id) => {
      if (!elements.has(id)) elements.set(id, element())
      return elements.get(id)
    },
    querySelector: () => null,
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent() {},
  }
  const world = { said: [], requests: [], locks: 0, elements, location }
  globalThis.window = {
    speechSynthesis: { speak: (u) => world.said.push(u.text), cancel() {} },
  }
  globalThis.SpeechSynthesisUtterance = class {
    constructor(text) {
      this.text = text
    }
  }
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: {
      geolocation: {
        getCurrentPosition: (ok, fail) =>
          world.location
            ? ok({
                coords: {
                  longitude: world.location[0],
                  latitude: world.location[1],
                },
              })
            : fail({ code: 1 }),
        watchPosition: (ok) => {
          world.fix = (lon, lat, accuracy = 5) =>
            ok({ coords: { longitude: lon, latitude: lat, accuracy } })
          return 1
        },
        clearWatch() {},
      },
      wakeLock: {
        request: async () => {
          world.locks++
          return { release: () => world.locks-- }
        },
      },
    },
  })
  globalThis.fetch = async (_url, options) => {
    world.requests.push(JSON.parse(options.body))
    return { ok: true, status: 200, json: async () => ({ routes }) }
  }
  world.map = new FakeMap()
  world.manager = new DirectionsManager({ map: world.map, apiKeyValue: "k" })
  world.text = (id) => elements.get(id)?.textContent
  return world
}

async function preview(world) {
  await world.manager.preview(0.01, 0.02, "Goal")
  await settle()
}

test("every turn is announced, not only the first", async () => {
  const world = setup()
  await preview(world)
  world.manager.startNav()
  for (let x = 0; x <= 0.01; x += 0.0002) world.fix(x, 0)
  for (let y = 0; y <= 0.01; y += 0.0002) world.fix(0.01, y)
  assert.ok(world.said.includes("First"))
  assert.ok(world.said.includes("Second"))
  assert.equal(new Set(world.said).size, world.said.length, "nothing twice")
})

test("staying on the route never asks for it again", async () => {
  const world = setup()
  await preview(world)
  world.manager.startNav()
  for (let x = 0; x <= 0.01; x += 0.0002) world.fix(x, 0)
  await settle()
  assert.equal(world.requests.length, 1)
})

test("leaving the route reroutes; one GPS jump does not", async () => {
  const world = setup()
  await preview(world)
  world.manager.startNav()
  world.fix(0.004, 0.003)
  world.fix(0.004, 0)
  await settle()
  assert.equal(world.requests.length, 1)
  world.fix(0.004, 0.003)
  world.fix(0.004, 0.003)
  await settle()
  assert.equal(world.requests.length, 2)
  assert.equal(world.requests[1].locations[0].lat, 0.003)
})

test("a chosen alternative is the route that gets driven", async () => {
  const world = setup({ routes: [route(3.3), route(4.4)] })
  await preview(world)
  world.manager.selectRoute(1)
  world.manager.startNav()
  await settle()
  assert.equal(world.manager.selectedRouteIdx, 1)
  assert.equal(world.requests.length, 1)
})

test("navigation follows the device after a hand-picked start", async () => {
  const world = setup()
  await preview(world)
  world.manager.setStart(0, 0.001, "Elsewhere")
  await settle()
  world.manager.startNav()
  world.fix(0.004, 0)
  assert.equal(world.manager.start.lon, 0.004)
})

test("a reroute does not lead back to a stop already passed", async () => {
  const stopped = route()
  stopped.properties.maneuvers[1].type = 4
  const world = setup({ routes: [stopped] })
  await preview(world)
  world.manager.addStop(0, 0.01, "Stop")
  await settle()
  world.manager.startNav()
  world.fix(0.005, 0)
  assert.equal(world.manager.waypoints.length, 1)
  world.fix(0.01, 0.0005)
  assert.equal(world.manager.waypoints.length, 0)
  world.fix(0.015, 0.005)
  world.fix(0.015, 0.005)
  await settle()
  assert.equal(world.requests.at(-1).locations.length, 2)
})

test("reaching the destination ends guidance and frees the screen", async () => {
  const world = setup()
  await preview(world)
  world.manager.startNav()
  await settle()
  assert.equal(world.locks, 1)
  world.fix(0.0199, 0.01)
  assert.equal(world.text("directions-nav-dist"), "Sie haben Ihr Ziel erreicht")
  assert.equal(world.manager.tracking, false)
  assert.equal(world.locks, 0)
})

test("a basemap switch keeps the route on the map", async () => {
  const world = setup()
  await preview(world)
  world.map.replaceStyle()
  assert.ok(world.map.getLayer("directions-route-line"))
  world.manager.disable()
  world.map.replaceStyle()
  assert.equal(world.map.getLayer("directions-route-line"), undefined)
})

test("without a location no route is invented", async () => {
  const world = setup({ location: null })
  await preview(world)
  assert.equal(world.requests.length, 0)
  assert.match(world.text("directions-status"), /Location unavailable/)
})

test("without an exact fix in time the coarse position is used", async () => {
  const world = setup()
  navigator.geolocation.getCurrentPosition = (ok, fail, options) =>
    options.enableHighAccuracy
      ? fail({ code: 3 })
      : ok({ coords: { longitude: 0, latitude: 0 } })
  await preview(world)
  assert.equal(world.requests.length, 1)
  assert.equal(world.manager.routes.length, 1)
})

test("a refused location is not asked for twice", async () => {
  const world = setup()
  let asked = 0
  navigator.geolocation.getCurrentPosition = (_ok, fail) => {
    asked++
    fail({ code: 1 })
  }
  await preview(world)
  assert.equal(asked, 1)
})

test("Start without a position looks again and then drives", async () => {
  const world = setup({ location: null })
  await preview(world)
  world.location = [0, 0]
  world.manager.startNav()
  await settle()
  assert.equal(world.manager.tracking, true)
})

test("a slow answer never replaces a newer one", async () => {
  const world = setup()
  await preview(world)
  const answers = []
  globalThis.fetch = (url) =>
    new Promise((resolve) => {
      if (url.includes("/directions")) answers.push(resolve)
    })
  const answer = (km) => ({
    ok: true,
    status: 200,
    json: async () => ({ routes: [route(km)] }),
  })
  world.manager.setCosting("auto")
  world.manager.setCosting("bicycle")
  answers[1](answer(2))
  answers[0](answer(1))
  await settle()
  assert.equal(world.manager.routes[0].properties.distance_km, 2)
})

test("ending navigation frames the route without leftover padding", async () => {
  const world = setup()
  await preview(world)
  world.manager.startNav()
  world.fix(0.001, 0)
  world.manager.stopNav()
  assert.equal(world.map.paddingWhenFitted.bottom, 0)
})

test("Start tapped while the route loads begins as soon as it is there", async () => {
  const world = setup()
  const loading = world.manager.preview(0.01, 0.02, "Goal")
  world.manager.startNav()
  assert.equal(world.manager.tracking, false)
  assert.match(world.text("directions-status"), /Starting/)
  await loading
  await settle()
  assert.equal(world.manager.tracking, true)
})

test("Start after a mode change waits for that mode's route", async () => {
  const world = setup()
  await preview(world)
  world.manager.setCosting("auto")
  world.manager.startNav()
  assert.equal(world.manager.tracking, false)
  await settle()
  assert.equal(world.manager.tracking, true)
})

test("a failed route forgets the tapped Start", async () => {
  const world = setup({ routes: [] })
  const loading = world.manager.preview(0.01, 0.02, "Goal")
  world.manager.startNav()
  await loading
  await settle()
  globalThis.fetch = async () => ({
    ok: true,
    status: 200,
    json: async () => ({ routes: [route()] }),
  })
  world.manager.setCosting("auto")
  await settle()
  assert.equal(world.manager.routes.length, 1)
  assert.equal(world.manager.tracking, false)
})

test("directions and voice are German, and switch to English", async () => {
  const world = setup()
  await preview(world)
  assert.equal(world.requests.at(-1).language, "de-DE")
  world.manager.toggleLanguage()
  await settle()
  assert.equal(world.requests.at(-1).language, "en-US")
  world.manager.startNav()
  assert.ok(world.said.includes("Starting navigation"))
})

test("transit leaves now unless a time is picked", async () => {
  const world = setup()
  await preview(world)
  world.manager.setCosting("transit")
  await settle()
  assert.equal("time" in world.requests.at(-1), false)
  assert.equal(world.elements.get("directions-when").style.display, "flex")

  world.manager.setTransitTime(new Date("2026-12-24T08:00:00Z"), true)
  await settle()
  assert.equal(world.requests.at(-1).time, "2026-12-24T08:00:00.000Z")
  assert.equal(world.requests.at(-1).arrive_by, true)

  world.manager.setCosting("auto")
  await settle()
  assert.equal(world.elements.get("directions-when").style.display, "none")
})
