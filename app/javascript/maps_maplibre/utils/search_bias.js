// Place search near what the map shows (vicquick fork). Without a position the
// geocoder ranks the whole country, so a chain or "Hauptbahnhof" comes back
// hundreds of kilometres away.

// Below this zoom the map centre says nothing about where the user is looking.
const MIN_ZOOM = 6

// Extra query parameters for /api/v1/locations/suggestions, "" for no bias.
// Two decimals (about 1 km) are enough to rank by and keep results cacheable.
export function searchBiasParams(map) {
  if (!map || map.getZoom() < MIN_ZOOM) return ""
  const { lat, lng } = map.getCenter().wrap()
  return `&lat=${lat.toFixed(2)}&lon=${lng.toFixed(2)}`
}
