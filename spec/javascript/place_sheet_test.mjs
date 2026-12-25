import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import test from "node:test"

const read = (path) =>
  readFile(new URL(`../../app/javascript/${path}`, import.meta.url), "utf8")
const asModule = (code) =>
  `data:text/javascript;base64,${Buffer.from(code).toString("base64")}`

const biasUrl = asModule(await read("maps_maplibre/utils/search_bias.js"))
const { searchBiasParams } = await import(biasUrl)
const source = (await read("controllers/place_sheet_controller.js"))
  .replace(
    '"@hotwired/stimulus"',
    JSON.stringify(asModule("export class Controller {}")),
  )
  .replace('"maps_maplibre/utils/search_bias"', JSON.stringify(biasUrl))
  .replace(
    '"maps_maplibre/utils/sheet_drag"',
    JSON.stringify(asModule("export const attachSheetDrag = () => {}")),
  )
const { default: PlaceSheet } = await import(asModule(source))

const mapAt = (lat, lng, zoom) => ({
  getZoom: () => zoom,
  getCenter: () => ({ wrap: () => ({ lat, lng }) }),
})

test("search is ranked around the map centre, rounded to about 1 km", () => {
  assert.equal(
    searchBiasParams(mapAt(52.520008, 13.404954, 12)),
    "&lat=52.52&lon=13.40",
  )
})

test("no bias without a map or when zoomed out to whole countries", () => {
  assert.equal(searchBiasParams(undefined), "")
  assert.equal(searchBiasParams(mapAt(52.52, 13.4, 4)), "")
})

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

// Fixed waits fail on a busy machine; wait for the list to show the answer.
async function shows(sheet, pattern) {
  const end = Date.now() + 5000
  while (!pattern.test(sheet.endpointResultsTarget.innerHTML)) {
    assert.ok(Date.now() < end, `list never showed ${pattern}`)
    await wait(10)
  }
}

function picker() {
  const sheet = new PlaceSheet()
  const picked = []
  Object.assign(sheet, {
    apiKeyValue: "test",
    _editing: "end",
    hasEndpointPickerTarget: true,
    endpointPickerTarget: { hidden: false },
    element: { style: {} },
    endpointInputTarget: { value: "" },
    endpointResultsTarget: {
      innerHTML: "",
      querySelector: () => null,
      querySelectorAll: () => [],
    },
    esc: (text) => text,
    glyph: () => "",
  })
  globalThis.window = {
    dawarichMap: mapAt(52.52, 13.41, 12),
    dawarichDirections: { setEnd: (_lat, _lon, name) => picked.push(name) },
  }
  const type = (text) => {
    sheet.endpointInputTarget.value = text
    sheet.endpointSearch()
  }
  const enter = () =>
    sheet.endpointKeydown({ key: "Enter", preventDefault() {} })
  return { sheet, picked, type, enter }
}

// Answers each geocoder query after its own delay with a hit named after it.
function fakeGeocoder(delays) {
  const urls = []
  globalThis.fetch = async (url) => {
    urls.push(url)
    if (url.startsWith("/api/v1/places")) return { ok: true, json: () => [] }
    const q = new URL(url, "http://test").searchParams.get("q")
    await wait(delays[q] ?? 0)
    const hit = { name: q, coordinates: [52.5, 13.4] }
    return {
      ok: true,
      json: () => ({ suggestions: q === "nothing" ? [] : [hit] }),
    }
  }
  return urls
}

test("a slow answer to an older query does not replace the newer one", async () => {
  const urls = fakeGeocoder({ slow: 350 })
  const { sheet, type } = picker()
  type("slow")
  await wait(230)
  type("fast")
  await wait(450)
  assert.match(sheet.endpointResultsTarget.innerHTML, /fast/)
  assert.doesNotMatch(sheet.endpointResultsTarget.innerHTML, /slow/)
  assert.ok(urls.some((url) => url.includes("&lat=52.52&lon=13.41")))
})

test("Enter never picks a hit from the previous query", async () => {
  fakeGeocoder({})
  const { sheet, picked, type, enter } = picker()
  type("first")
  await shows(sheet, /first/)
  type("second")
  enter()
  assert.deepEqual(picked, [])
  await shows(sheet, /second/)
  enter()
  assert.deepEqual(picked, ["second"])
})

test("the picker says when it is searching and when nothing matches", async () => {
  fakeGeocoder({})
  const { sheet, type } = picker()
  type("nothing")
  assert.match(sheet.endpointResultsTarget.innerHTML, /Searching/)
  await shows(sheet, /No matches/)
})

test("the sheet makes room for the map once navigation runs", () => {
  const { sheet } = picker()
  sheet.element.style.height = "48vh"
  sheet.directionsTarget = { parentElement: { scrollTop: 120 } }
  window.dawarichDirections.startNav = () => {}
  sheet.startNav()
  assert.equal(sheet.element.style.height, "48vh", "still loading")
  sheet.navStarted()
  assert.equal(sheet.element.style.height, "34vh")
  assert.equal(sheet.directionsTarget.parentElement.scrollTop, 0)
})
