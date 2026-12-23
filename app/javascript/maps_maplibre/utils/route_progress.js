// Where am I on the route? Pure geometry for live navigation (vicquick fork).
// Coordinates are GeoJSON order: [lon, lat]. All distances are metres.

const EARTH_RADIUS_M = 6371000
const toRad = (deg) => (deg * Math.PI) / 180

// Two lines closer together than this count as the same place, so progress
// decides between them (out-and-back streets, U-turns, loops).
const AMBIGUOUS_M = 15
const BACKTRACK_M = 30

// Valhalla maneuver types kDestination, kDestinationRight, kDestinationLeft.
const DESTINATION_TYPES = [4, 5, 6]

export function distanceM(a, b) {
  const dLat = toRad(b[1] - a[1])
  const dLon = toRad(b[0] - a[0])
  const s =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(a[1])) * Math.cos(toRad(b[1])) * Math.sin(dLon / 2) ** 2
  return 2 * EARTH_RADIUS_M * Math.asin(Math.sqrt(s))
}

// Distance from the start of the line to each vertex.
export function cumulativeDistances(coords) {
  const out = [0]
  for (let i = 1; i < coords.length; i++) {
    out.push(out[i - 1] + distanceM(coords[i - 1], coords[i]))
  }
  return out
}

// Snap a position to the line's SEGMENTS. Vertices can be hundreds of metres
// apart on a straight road, so the nearest vertex says little about how far
// off the route someone is.
//
// Returns { index, along, offset }: segment start vertex, metres travelled
// along the route, metres away from it. null without a usable line.
export function projectOnRoute(coords, cumulative, position, lastAlong = 0) {
  if (!coords || coords.length < 2) return null

  const kx = toRad(1) * EARTH_RADIUS_M * Math.cos(toRad(position[1]))
  const ky = toRad(1) * EARTH_RADIUS_M
  const hits = []
  let nearest = Infinity

  for (let i = 0; i < coords.length - 1; i++) {
    const ax = (coords[i][0] - position[0]) * kx
    const ay = (coords[i][1] - position[1]) * ky
    const dx = (coords[i + 1][0] - coords[i][0]) * kx
    const dy = (coords[i + 1][1] - coords[i][1]) * ky
    const len2 = dx * dx + dy * dy
    const t = len2 ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / len2)) : 0
    const offset = Math.hypot(ax + t * dx, ay + t * dy)
    nearest = Math.min(nearest, offset)
    hits.push({
      index: i,
      along: cumulative[i] + t * (cumulative[i + 1] - cumulative[i]),
      offset,
    })
  }

  const close = hits.filter((h) => h.offset <= nearest + AMBIGUOUS_M)
  const ahead = close.filter((h) => h.along >= lastAlong - BACKTRACK_M)
  if (!ahead.length)
    return close.reduce((a, b) => (b.offset < a.offset ? b : a))

  // Take the first stretch of road that fits, then its closest point.
  let best = ahead[0]
  let previous = ahead[0]
  for (const hit of ahead.slice(1)) {
    if (hit.index !== previous.index + 1) break
    if (hit.offset < best.offset) best = hit
    previous = hit
  }
  return best
}

// Seconds left, from the engine's own per-maneuver times.
export function remainingSeconds(maneuvers, cumulative, along) {
  const last = cumulative.length - 1
  const at = (m) => cumulative[Math.min(m?.begin_shape_index ?? last, last)]
  return maneuvers.reduce((sum, m, i) => {
    const from = at(m)
    const to =
      i + 1 < maneuvers.length ? at(maneuvers[i + 1]) : cumulative[last]
    if (along <= from) return sum + (m.time_s || 0)
    if (along >= to) return sum
    return sum + ((m.time_s || 0) * (to - along)) / (to - from)
  }, 0)
}

// Metres along the route at which each leg ends: every stop, then the
// destination.
export function legEnds(maneuvers, cumulative) {
  const last = cumulative.length - 1
  return maneuvers
    .filter((m) => DESTINATION_TYPES.includes(m.type))
    .map((m) => cumulative[Math.min(m.begin_shape_index ?? last, last)])
}
