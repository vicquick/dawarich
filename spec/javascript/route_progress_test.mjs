import assert from "node:assert/strict"
import test from "node:test"
import {
  cumulativeDistances,
  legEnds,
  projectOnRoute,
  remainingSeconds,
} from "../../app/javascript/maps_maplibre/utils/route_progress.js"

// Synthetic grid near 0/0, where 0.001 degrees is about 111 m either way.
const near = (actual, expected, tolerance = 2) =>
  assert.ok(
    Math.abs(actual - expected) <= tolerance,
    `${actual} is not within ${tolerance} of ${expected}`,
  )

test("a long straight segment is on the route all the way along", () => {
  const line = [
    [0, 0],
    [0.01, 0],
  ]
  const hit = projectOnRoute(line, cumulativeDistances(line), [0.005, 0])
  near(hit.offset, 0)
  near(hit.along, 556)
})

test("distance off the route is measured to the road, not to a vertex", () => {
  const line = [
    [0, 0],
    [0.01, 0],
  ]
  const hit = projectOnRoute(line, cumulativeDistances(line), [0.005, 0.001])
  near(hit.offset, 111)
})

test("an out-and-back street keeps the direction of travel", () => {
  const line = [
    [0, 0],
    [0.01, 0],
    [0, 0],
  ]
  const cumulative = cumulativeDistances(line)
  near(projectOnRoute(line, cumulative, [0.004, 0], 400).along, 445)
  near(projectOnRoute(line, cumulative, [0.004, 0], 1700).along, 1779)
})

test("no usable line gives no position", () => {
  assert.equal(projectOnRoute([], [0], [0, 0]), null)
  assert.equal(projectOnRoute([[0, 0]], [0], [0, 0]), null)
})

test("time left shrinks inside a maneuver and ends at zero", () => {
  const cumulative = [0, 100, 300]
  const maneuvers = [
    { begin_shape_index: 0, time_s: 10 },
    { begin_shape_index: 1, time_s: 40 },
    { begin_shape_index: 2, time_s: 0 },
  ]
  assert.equal(remainingSeconds(maneuvers, cumulative, 0), 50)
  assert.equal(remainingSeconds(maneuvers, cumulative, 50), 45)
  assert.equal(remainingSeconds(maneuvers, cumulative, 200), 20)
  assert.equal(remainingSeconds(maneuvers, cumulative, 300), 0)
})

test("every stop and the destination end a leg", () => {
  const maneuvers = [
    { type: 1, begin_shape_index: 0 },
    { type: 4, begin_shape_index: 1 },
    { type: 1, begin_shape_index: 1 },
    { type: 6, begin_shape_index: 2 },
  ]
  assert.deepEqual(legEnds(maneuvers, [0, 100, 300]), [100, 300])
})
