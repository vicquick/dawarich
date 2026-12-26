import assert from "node:assert/strict"
import test from "node:test"

globalThis.window ??= { location: { search: "", href: "https://x.test/map" } }
const { MapDataManager } = await import(
  "controllers/maps/maplibre/map_data_manager"
)
const { default: MapControls } = await import(
  "controllers/map_controls_controller"
)
const { default: TimelineFeed } = await import(
  "controllers/timeline_feed_controller"
)

console.log = () => {}

// Answers when the test says so; every day has one visit list named after it.
function dayLoader() {
  const answers = {}
  const drawn = []
  const fitted = []
  const manager = new MapDataManager({
    loadingBadge: {
      show() {},
      update() {},
      hide() {},
      dismissIfIncomplete() {},
    },
    dataLoader: {
      fetchMapData: (day, _end, { onLayerData }) =>
        new Promise((resolve) => {
          answers[day] = () => {
            onLayerData("visits", day)
            resolve({ visits: [], visitsGeoJSON: day })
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
  assert.equal(manager.lastLoadedData.visitsGeoJSON, "tue")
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

// A map page whose Timeline records the periods it is asked to show.
function mapPage() {
  const periods = []
  const timeline = { navigateToPeriod: (...period) => periods.push(period) }
  globalThis.window = { location: { href: "https://x.test/map", search: "" } }
  globalThis.document = { querySelector: () => ({}) }
  const controls = new MapControls()
  controls.application = {
    getControllerForElementAndIdentifier: () => timeline,
  }
  const click = (link, keys = {}) => {
    const event = {
      ...keys,
      currentTarget: { dataset: {}, closest: () => null, ...link },
      preventDefault: () => {
        event.prevented = true
      },
    }
    return event
  }
  return { controls, periods, click }
}

test("an arrow opens its day without a page load, a new tab stays a link", () => {
  const { controls, periods, click } = mapPage()
  const href =
    "/map?start_at=2026-03-02T00:00:00%2B01:00&end_at=2026-03-02T23:59:59%2B01:00"

  const newTab = click({ href }, { ctrlKey: true })
  controls.step(newTab)
  assert.equal(newTab.prevented, undefined)
  assert.deepEqual(periods, [])

  const event = click({ href })
  controls.step(event)
  assert.equal(event.prevented, true)
  assert.deepEqual(periods, [["2026-03-02T00:00:00", "2026-03-02T23:59:59"]])
})

test("a preset counts from today even on a page opened days ago", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date(2026, 2, 10, 9) })
  const { controls, periods, click } = mapPage()
  controls.preset(click({}))
  controls.preset(click({ dataset: { days: "6" } }))
  controls.preset(click({ dataset: { months: "1" } }))
  assert.deepEqual(periods, [
    ["2026-03-10T00:00:00", "2026-03-10T23:59:59"],
    ["2026-03-04T00:00:00", "2026-03-10T23:59:59"],
    ["2026-02-10T00:00:00", "2026-03-10T23:59:59"],
  ])
})

test("going back shows the earlier day or period without adding to the history", () => {
  const events = []
  let pushed = 0
  globalThis.document = {
    querySelector: () => null,
    dispatchEvent: ({ detail }) => events.push(detail.date || detail.startAt),
  }
  globalThis.window = {
    location: { search: "?date=2026-03-01" },
    history: { pushState: () => pushed++ },
  }
  const feed = new TimelineFeed()
  feed.applySelectedDayUI = () => {}
  feed.showRange = () => true
  feed.navigateToDay("2026-03-02")
  feed.showFromHistory({ state: {} })
  feed.showFromHistory({ state: { turbo: {} } })
  window.location.search =
    "?start_at=2026-02-01T00:00:00&end_at=2026-02-28T23:59:59"
  feed.showFromHistory({ state: {} })
  assert.deepEqual(events, ["2026-03-02", "2026-03-01", "2026-02-01T00:00:00"])
  assert.equal(pushed, 1)
})
