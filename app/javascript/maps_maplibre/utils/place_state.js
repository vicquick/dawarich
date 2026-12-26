// vicquick fork: one "state" per place, so the map can rank its pins. Home and
// Work win over lists (a starred Home still reads as Home). The names are the
// user's tag names; MapLibre expressions cannot read the tags themselves.
const STATE_BY_TAG = {
  Home: "home",
  Work: "work",
  Favourite: "favourite",
  Starred: "starred",
  "Want to go": "want_to_go",
}

export function placeState(tags) {
  if (!Array.isArray(tags)) return "saved"
  const names = new Set(tags.map((tag) => tag?.name))
  const match = Object.entries(STATE_BY_TAG).find(([name]) => names.has(name))
  return match ? match[1] : "saved"
}
