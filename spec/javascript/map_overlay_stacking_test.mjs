import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import postcss from "postcss"

// The period pill of this fork sits under the search bar. Messages placed at
// the same height end up behind it, unreadable and hard to dismiss.
const parse = (name) =>
  postcss.parse(
    readFileSync(
      new URL(`../../app/assets/stylesheets/${name}`, import.meta.url),
      "utf8",
    ),
  )

function declarations(sheet, selector, property) {
  const found = []
  sheet.walkRules((rule) => {
    if (!rule.selectors.includes(selector)) return
    rule.walkDecls(property, (decl) => found.push(decl.value))
  })
  return found
}

// "calc(max(0.75rem, env(safe-area-inset-top)) + 3.5rem)" without a notch.
function pixels(value) {
  if (/^\d+px$/.test(value)) return Number.parseInt(value, 10)
  const rems = [...value.matchAll(/([\d.]+)rem/g)].map((m) => Number(m[1]))
  return rems.reduce((sum, rem) => sum + rem, 0) * 16
}

const map = parse("maps_maplibre.css")
const period = parse("maps_maplibre_timeline_feed.css")

test("map messages start below the period pill on every screen", () => {
  const [pillTop] = declarations(period, ".map-date-float", "top").map(pixels)
  const [pillHeight] = declarations(
    period,
    ".map-date-float .map-period__button",
    "height",
  ).map(pixels)
  const messageTops = declarations(map, ".map-toast-stack", "top").map(pixels)

  assert.ok(messageTops.length > 0)
  for (const top of messageTops) assert.ok(top > pillTop + pillHeight, `${top}`)
})

test("the loading badge keeps to the bottom edge, so it is never stretched", () => {
  assert.equal(declarations(map, ".map-progress-badge", "bottom").length, 1)
  assert.deepEqual(declarations(map, ".map-progress-badge", "top"), [])
})

test("the Layers button sits right on top of the credits chip", () => {
  const view = readFileSync(
    new URL(
      "../../app/views/map/maplibre/_layers_control.html.erb",
      import.meta.url,
    ),
    "utf8",
  )
  const sheet = postcss.parse(view.match(/<style>([\s\S]*)<\/style>/)[1])

  assert.equal(
    declarations(sheet, ".layers-control", "bottom")[0],
    "calc(2rem + 20px)",
  )
  assert.equal(declarations(sheet, ".layers-control", "right")[0], "10px")
})
