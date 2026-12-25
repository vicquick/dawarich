import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import test from "node:test"

const asModule = (code) =>
  `data:text/javascript;base64,${Buffer.from(code).toString("base64")}`
const stub = asModule(
  "export class Controller {}; export const searchBiasParams = () => ''; export default {}",
)
const source = (
  await readFile(
    new URL(
      "../../app/javascript/controllers/map_search_controller.js",
      import.meta.url,
    ),
    "utf8",
  )
).replace(/(from\s+)"[^"]+"/g, `$1${JSON.stringify(stub)}`)
const { default: MapSearch } = await import(asModule(source))

function searchWith({ nearby, geocoder }) {
  const search = new MapSearch()
  const shown = { list: null, empty: null }
  Object.defineProperty(search, "map", {
    value: { getCenter: () => ({ lat: 1, lng: 2 }) },
  })
  Object.assign(search, {
    chipsTarget: { hidden: false },
    hideQuick() {},
    hideArea() {},
    renderLoading() {},
    clearPins() {},
    viewBbox: () => null,
    searchGeocoder: async () => geocoder,
    renderList: (list) => {
      shown.list = list.map((r) => r.name)
    },
    renderEmpty: (message) => {
      shown.empty = message
    },
  })
  globalThis.fetch = async () => nearby
  return { search, shown }
}

const down = { ok: false, status: 502 }
const nothing = { ok: true, json: async () => ({ results: [] }) }

test("a place name is still found while the nearby service is down", async () => {
  const { search, shown } = searchWith({
    nearby: down,
    geocoder: [{ name: "Museum Island" }],
  })
  await search.contentSearch("Museum")
  assert.deepEqual(shown, { list: ["Museum Island"], empty: null })
})

test("an outage is not reported as an empty neighbourhood", async () => {
  const { search, shown } = searchWith({ nearby: down, geocoder: [] })
  await search.contentSearch("coffee")
  assert.equal(shown.empty, "Nearby unavailable")
})

test("a working service without matches says so", async () => {
  const { search, shown } = searchWith({ nearby: nothing, geocoder: [] })
  await search.contentSearch("coffee")
  assert.equal(shown.empty, "No places matching “coffee” nearby")
})
