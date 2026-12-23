import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import test from "node:test"

async function load(path, stubs = "") {
  const source = await readFile(
    new URL(`../../app/javascript/controllers/${path}`, import.meta.url),
    "utf8",
  )
  const code = `${stubs}\n${source.replace(/^import[\s\S]*?from "[^"]+"\n/gm, "")}`
  return import(
    `data:text/javascript;base64,${Buffer.from(code).toString("base64")}`
  )
}

const { MapDataManager } = await load(
  "maps/maplibre/map_data_manager.js",
  `const Toast = { error() {} }, UpgradeBanner = {}, translate = (k) => k
   const isGatedPlan = () => false
   const flightWindows = () => [], maskLines = (g) => g, maskPoints = (g) => g
   const trimOutlierCoords = (c) => c
   const performanceMonitor = { mark() {}, measure: () => 0 }`,
)
const { default: MapControls } = await load(
  "map_controls_controller.js",
  "class Controller {}",
)
const { default: TimelineFeed } = await load(
  "timeline_feed_controller.js",
  "class Controller {}",
)

console.log = () => {}

// Answers when the test says so; every day has one point feature named after it.
function dayLoader() {
  const answers = {}
  const drawn = []
  const fitted = []
  const manager = new MapDataManager({
    showProgress() {},
    hideProgress() {},
    updateLoadingCounts() {},
    dataLoader: {
      fetchMapData: (day, _end, { onLayerData }) =>
        new Promise((resolve) => {
          answers[day] = () => {
            onLayerData("points", day)
            resolve({ visits: [], pointsGeoJSON: day })
          }
        }),
    },
    layerManager: { updatePointTileRange() {}, getLayer: () => null },
    filterManager: { setAllVisits() {} },
  })
  manager._setupLayers = async () => {}
  manager._updateLayerBySource = (_source, day) => drawn.push(day)
  manager._fitToFirstAvailable = ([day]) => fitted.push(day)
  return { manager, answers, drawn, fitted }
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 5))

test("a slow earlier day never replaces the day now selected", async () => {
  const { manager, answers, drawn, fitted } = dayLoader()
  const loads = [manager.loadMapData("mon", "mon")]
  await settle()
  loads.push(manager.loadMapData("tue", "tue"))
  await settle()
  answers.tue()
  answers.mon()
  await Promise.all(loads)
  assert.deepEqual(drawn, ["tue"])
  assert.deepEqual(fitted, ["tue"])
  assert.equal(manager.lastLoadedData.pointsGeoJSON, "tue")
})

test("a basemap switch while a day loads still frames that day", async () => {
  const { manager, answers, fitted } = dayLoader()
  const first = manager.loadMapData("mon", "mon")
  await settle()
  const stale = answers.mon
  const second = manager.loadMapData("mon", "mon", { fitBounds: false })
  await settle()
  stale()
  answers.mon()
  await Promise.all([first, second])
  assert.deepEqual(fitted, ["mon"])

  const third = manager.loadMapData("mon", "mon", { fitBounds: false })
  await settle()
  answers.mon()
  await third
  assert.equal(fitted.length, 1, "nothing left to frame")
})

test("the day arrows work from a date=today link", () => {
  globalThis.window = { location: { search: "?panel=timeline&date=today" } }
  const controls = new MapControls()
  controls.today = () => "2026-03-01"
  const days = []
  controls.navigateToDay = (day) => days.push(day)
  controls.prevDay()
  controls.nextDay()
  assert.deepEqual(days, ["2026-02-28", "2026-03-02"])
})

test("going back shows the earlier day without adding to the history", () => {
  const events = []
  let pushed = 0
  globalThis.document = {
    dispatchEvent: (event) => events.push(event.detail.date),
  }
  globalThis.window = {
    location: { search: "?date=2026-03-01" },
    history: { pushState: () => pushed++ },
  }
  const feed = new TimelineFeed()
  feed.applySelectedDayUI = () => {}
  feed.alignRangeInputsToDay = () => {}
  feed.navigateToDay("2026-03-02")
  feed.showDayFromHistory({ state: {} })
  feed.showDayFromHistory({ state: { turbo: {} } })
  assert.deepEqual(events, ["2026-03-02", "2026-03-01"])
  assert.equal(pushed, 1)
})
