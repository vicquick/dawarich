// DirectionsManager — turn-by-turn routing on the Dawarich map via self-hosted
// Valhalla (vicquick fork, "synthesize Dawarich + Atlas"). Self-contained:
// click to set start/destination, draw the route, show distance/time + turns.

import * as maplibregl from "maplibre-gl"
import { apiHeaders } from "maps_maplibre/utils/api_headers"
import {
  cumulativeDistances,
  legEnds,
  projectOnRoute,
  remainingSeconds,
} from "maps_maplibre/utils/route_progress"

// What the voice says besides the turns, which Valhalla phrases itself.
const VOICE = {
  "de-DE": {
    label: "DE",
    start: "Navigation gestartet",
    arrived: "Sie haben Ihr Ziel erreicht",
    on: "Sprachansage an",
    ahead: (metres, turn) => `In ${metres} Metern: ${turn}`,
  },
  "en-US": {
    label: "EN",
    start: "Starting navigation",
    arrived: "You have arrived",
    on: "Voice on",
    ahead: (metres, turn) => `In ${metres} meters, ${turn}`,
  },
}

export class DirectionsManager {
  constructor(controller) {
    this.controller = controller
    this.active = false
    this.start = null
    this.end = null
    this.waypoints = [] // intermediate stops [{lat,lon,name}] (multi-stop)
    this.wpMarkers = [] // map markers for the waypoints (numbered)
    this.costing = "pedestrian" // Walk by default
    this.markers = []
    this.boundClick = this.onMapClick.bind(this)
    // --- live navigation state ---
    this.watchId = null // navigator.geolocation.watchPosition handle
    this.userMarker = null // blue "you are here" puck (also the route origin)
    this.manualStart = false // user dragged the puck → stop GPS auto-follow
    this.lastRerouteAt = -Infinity
    this.offRouteFixes = 0
    this.tracking = false
    this.arrived = false
    this.wakeLock = null
    this._request = 0 // newest route/locate request; older answers are dropped
    this.language = this.savedLanguage()
    this.transitTime = null // {at: Date, arriveBy}, null = leave now
    this._pending = false // locating or routing
    this._startWhenReady = false // Start was tapped while pending
    this._altListeners = []
    this.boundPosition = this.onPosition.bind(this)
    this.boundStyleData = () => this.restoreAfterStyleChange()
    this.boundVisibility = () => {
      if (document.visibilityState === "visible" && this.tracking)
        this.keepScreenOn()
    }
    // --- turn-by-turn guidance + 3D nav camera ---
    this.routeCoords = [] // [[lon,lat], ...] full polyline
    this.cumulative = [0] // metres from the start to each vertex
    this.legEnds = [] // metres at which each stop / the destination lies
    this.legsPassed = 0
    this.along = 0 // metres travelled along the route
    this.maneuvers = [] // [{instruction,type,begin_shape_index,...}]
    this.maneuverMarker = null // highlight at the next turn
    this.userPanned = false // user dragged the map → pause follow-cam
    this.nav3d = false
    this.flatView = false // 2D/3D toggle during nav
    this.destName = null
    this.routes = [] // [Feature, ...] best first
    this.selectedRouteIdx = 0
    this._rerouting = false
    this.voiceOn = (() => {
      try {
        return localStorage.getItem("dawarichNavVoice") !== "off"
      } catch (_e) {
        return true
      }
    })()
    this._spoken = {} // dedupe spoken cues, keyed by maneuver+phase
    this.boundPanStart = () => {
      if (!this.tracking || this.manualStart) return
      this.userPanned = true
      this.showRecenter(true)
      // Panning pauses the follow-camera so you can look ahead — but it used to
      // pause it FOREVER (until you found the Re-center button), which reads as
      // "the map stopped following me". Resume by itself once you stop touching
      // it, like Google does.
      clearTimeout(this._resumeTimer)
      this._resumeTimer = setTimeout(() => {
        if (!this.tracking || this.manualStart) return
        this.userPanned = false
        this.showRecenter(false)
        this.updateGuidance(true)
      }, DirectionsManager.RESUME_FOLLOW_MS)
    }
  }

  static OFF_ROUTE_M = 45 // further away than this = left the route
  static OFF_ROUTE_FIXES = 2 // …on this many fixes in a row (one can be a GPS jump)
  static REROUTE_INTERVAL_MS = 4000 // don't hammer Valhalla while off-route
  static ARRIVE_M = 25
  static RESUME_FOLLOW_MS = 12000 // auto-resume follow-cam after a manual pan

  get map() {
    return this.controller.map
  }

  toggle() {
    this.active ? this.disable() : this.enable()
    return this.active
  }

  enable() {
    if (!this.map) return
    this.active = true
    this.map.getCanvas().style.cursor = "crosshair"
    this.map.on("click", this.boundClick)
    this.setStatus("Click the map to set a start point.")
    this.panel()?.classList.remove("hidden")
  }

  disable() {
    this.active = false
    if (this.map) {
      this.map.getCanvas().style.cursor = ""
      this.map.off("click", this.boundClick)
    }
    // Second press of the toggle: fully clear route/markers and close the panel.
    this.clear()
    this.resetCamera()
    this.panel()?.classList.add("hidden")
  }

  clear() {
    this.stopTracking()
    this.exitNav()
    this.start = null
    this.end = null
    this.waypoints = []
    this.wpMarkers.forEach((m) => {
      m.remove()
    })
    this.wpMarkers = []
    this.markers.forEach((m) => {
      m.remove()
    })
    this.markers = []
    this.userMarker = null
    this.endMarker = null
    this.manualStart = false
    this._request++ // drop answers still on their way
    this.settle()
    this.lastRerouteAt = -Infinity
    this.offRouteFixes = 0
    this.arrived = false
    this.routeCoords = []
    this.cumulative = [0]
    this.legEnds = []
    this.legsPassed = 0
    this.along = 0
    this.maneuvers = []
    this.transitItins = null
    this.map?.off("styledata", this.boundStyleData)
    this.routes = []
    this.selectedRouteIdx = 0
    this._rerouting = false
    const rc = document.getElementById("directions-routes")
    if (rc) {
      rc.style.display = "none"
      rc.innerHTML = ""
    }
    this.removeRoute()
    this.setStatus("Click the map to set a start point.")
    this.setSummary("")
    this.setTurns([])
  }

  setCosting(value) {
    this.costing = value
    this.renderRideLinks() // show/hide Uber+Bolt as the mode changes
    if (value === "transit") {
      this.computeTransit()
      return
    }
    // Switching back to a road mode: restore the road preview UI.
    if (!this.tracking) {
      const pa = document.getElementById("directions-preview-actions")
      if (pa) pa.style.display = "flex"
    }
    if (this.start && this.end) this.computeRoute(true)
  }

  // Public-transport routing via OTP2 (all-Germany GTFS).
  async computeTransit() {
    this.showTransitTime(true)
    if (!this.start || !this.end) return
    this.settle()
    const request = ++this._request
    this.setStatus("Finding public transport…")
    this.routes = []
    this.removeRoute()
    // Transit has no turn-by-turn Start / ride hand-off / driving alternates.
    ;["directions-preview-actions", "directions-routes"].forEach((id) => {
      const e = document.getElementById(id)
      if (e) e.style.display = "none"
    })
    try {
      const res = await fetch(`/api/v1/transit`, {
        method: "POST",
        headers: apiHeaders(),
        body: JSON.stringify({
          from: this.start,
          to: this.end,
          ...(this.transitTime && {
            time: this.transitTime.at.toISOString(),
            arrive_by: this.transitTime.arriveBy,
          }),
        }),
      })
      if (request !== this._request) return
      if (res.status === 503 || res.status === 404) {
        this.setStatus("Public transport — not available yet")
        return
      }
      if (!res.ok) {
        this.setStatus("No transit route")
        return
      }
      const data = await res.json()
      if (request !== this._request) return
      this.renderTransit(data)
    } catch (_e) {
      if (request !== this._request) return
      this.setStatus("Public transport unavailable")
    }
  }

  showTransitTime(show) {
    const row = document.getElementById("directions-when")
    if (row) row.style.display = show ? "flex" : "none"
  }

  // at: Date to leave or arrive, null = leave now.
  setTransitTime(at, arriveBy = false) {
    this.transitTime = at ? { at, arriveBy } : null
    if (this.costing === "transit") this.computeTransit()
  }

  renderTransit(data) {
    this.transitItins = data.itineraries || []
    if (!this.transitItins.length) {
      this.setStatus("No transit route found")
      this.setTurns([])
      return
    }
    this.setStatus("")
    this.setSummary(this.transitSummary(this.transitItins[0]))
    this.selTransit = 0
    this.renderItinList()
    this.selectTransit(0)
  }

  transitSummary(it) {
    const dur = Math.round((it.duration_s ?? 0) / 60)
    const chg = it.transfers ? ` · ${it.transfers} chg` : ""
    return `${this.fmtClock(it.start_time)}–${this.fmtClock(it.end_time)} · ${dur} min${chg}`
  }

  renderItinList() {
    const el = document.getElementById("directions-turns")
    if (!el) return
    el.innerHTML = ""
    this.transitItins.forEach((it, i) => {
      const li = document.createElement("li")
      li.style.cssText = `padding:10px 6px;border-bottom:1px solid rgba(128,128,128,.15);cursor:pointer;border-radius:8px;${i === this.selTransit ? "background:rgba(26,115,232,.10)" : ""}`
      const dur = Math.round((it.duration_s ?? 0) / 60)
      const chips = it.legs
        .map((l) =>
          l.mode === "WALK"
            ? `<span style="opacity:.6">🚶${l.duration_s ? Math.round(l.duration_s / 60) : ""}</span>`
            : `<span style="background:${this.modeColor(l)};color:#fff;border-radius:5px;padding:1px 6px;font-size:.72rem;font-weight:700">${this.modeIcon(l.mode)} ${this.esc(l.line || "")}</span>`,
        )
        .join(' <span style="opacity:.35">›</span> ')
      li.innerHTML = `<div style="font-weight:700;font-size:.9rem">${this.fmtClock(it.start_time)}–${this.fmtClock(it.end_time)} · ${dur} min${it.transfers ? ` · ${it.transfers} chg` : ""}</div>
        <div style="margin-top:5px;display:flex;flex-wrap:wrap;gap:5px;align-items:center">${chips}</div>`
      li.addEventListener("click", () => this.selectTransit(i))
      el.appendChild(li)
    })
  }

  selectTransit(i) {
    if (!this.transitItins || !this.transitItins[i]) return
    this.selTransit = i
    this.setSummary(this.transitSummary(this.transitItins[i]))
    this.renderItinList()
    this.drawTransit(this.transitItins[i])
  }

  // Draw an itinerary: transit legs solid + coloured, walk legs dashed grey.
  drawTransit(it, fit = true) {
    this.removeRoute()
    const feats = (it.legs || [])
      .filter((l) => l.geometry && l.geometry.length > 1)
      .map((l) => ({
        type: "Feature",
        properties: {
          walk: l.mode === "WALK",
          color: l.mode === "WALK" ? "#9aa0a6" : this.modeColor(l),
        },
        geometry: { type: "LineString", coordinates: l.geometry },
      }))
    if (!feats.length) return
    if (fit && this.map.setPitch) {
      this.map.setPitch(0)
      this.map.setBearing(0)
    }
    this.watchStyle()
    this.map.addSource("directions-route", {
      type: "geojson",
      data: { type: "FeatureCollection", features: feats },
    })
    // transit legs (solid, coloured) — reuse the -line id so removeRoute cleans it
    this.map.addLayer({
      id: "directions-route-line",
      type: "line",
      source: "directions-route",
      filter: ["!", ["get", "walk"]],
      layout: { "line-cap": "round", "line-join": "round" },
      paint: { "line-color": ["get", "color"], "line-width": 5 },
    })
    // walk legs (dashed grey) — reuse the -casing id
    this.map.addLayer({
      id: "directions-route-casing",
      type: "line",
      source: "directions-route",
      filter: ["get", "walk"],
      layout: { "line-cap": "round", "line-join": "round" },
      paint: {
        "line-color": "#9aa0a6",
        "line-width": 4,
        "line-dasharray": [1, 1.6],
      },
    })
    if (fit) this.fitRoute(feats.flatMap((f) => f.geometry.coordinates))
  }

  esc(s) {
    return String(s).replace(
      /[&<>"']/g,
      (c) =>
        ({
          "&": "&amp;",
          "<": "&lt;",
          ">": "&gt;",
          '"': "&quot;",
          "'": "&#39;",
        })[c],
    )
  }

  fmtClock(ms) {
    if (!ms) return "--:--"
    try {
      return new Date(ms).toLocaleTimeString([], {
        hour: "2-digit",
        minute: "2-digit",
      })
    } catch (_) {
      return "--:--"
    }
  }

  modeColor(l) {
    if (l.color) return l.color
    return (
      {
        RAIL: "#8e24aa",
        SUBWAY: "#3949ab",
        TRAM: "#00897b",
        BUS: "#fb8c00",
        FERRY: "#039be5",
        COACH: "#6d4c41",
        FUNICULAR: "#00897b",
        CABLE_CAR: "#00897b",
      }[l.mode] || "#1a73e8"
    )
  }

  modeIcon(mode) {
    return (
      {
        RAIL: "🚆",
        SUBWAY: "Ⓤ",
        TRAM: "🚊",
        BUS: "🚌",
        FERRY: "⛴",
        COACH: "🚌",
        FUNICULAR: "🚞",
        CABLE_CAR: "🚠",
      }[mode] || "🚆"
    )
  }

  onMapClick(e) {
    if (!this.active) return
    const pt = { lat: e.lngLat.lat, lon: e.lngLat.lng }
    if (!this.start) {
      this.start = pt
      this.addMarker(e.lngLat, "#22c55e", "A")
      this.setStatus("Now click a destination.")
    } else if (!this.end) {
      this.end = pt
      this.addMarker(e.lngLat, "#ef4444", "B")
      this.computeRoute(true)
    } else {
      // third click restarts
      this.clear()
      this.start = pt
      this.addMarker(e.lngLat, "#22c55e", "A")
      this.setStatus("Now click a destination.")
    }
  }

  addMarker(lngLat, color, label) {
    const el = document.createElement("div")
    el.style.cssText = `background:${color};color:#fff;width:22px;height:22px;border-radius:50%;display:flex;align-items:center;justify-content:center;font:bold 12px sans-serif;box-shadow:0 1px 4px rgba(0,0,0,.4)`
    el.textContent = label
    const marker = new maplibregl.Marker({ element: el })
      .setLngLat(lngLat)
      .addTo(this.map)
    this.markers.push(marker)
    return marker
  }

  // --- editable endpoints (Google-Maps trip planner) ---
  setEnd(lat, lon, name) {
    if (!this.map) return
    this.end = { lat: Number(lat), lon: Number(lon) }
    this.destName = name || this.destName
    if (this.endMarker) this.endMarker.setLngLat([this.end.lon, this.end.lat])
    else
      this.endMarker = this.addMarker(
        [this.end.lon, this.end.lat],
        "#ef4444",
        "B",
      )
    this.computeRoute(true)
    this.renderRideLinks()
    this._emitStops()
  }

  setStart(lat, lon, name) {
    if (!this.map) return
    this.start = { lat: Number(lat), lon: Number(lon) }
    this.startName = name
    this.manualStart = true // a chosen start shouldn't be overwritten by GPS
    if (this.userMarker)
      this.userMarker.setLngLat([this.start.lon, this.start.lat])
    else this.addUserMarker([this.start.lon, this.start.lat])
    this.computeRoute(true)
    this._emitStops()
  }

  async useMyLocation() {
    if (!this.map) return
    const request = ++this._request
    this._pending = true
    this.setStatus("Locating you…")
    const here = await this.currentLocation()
    if (request !== this._request) return
    if (!here) {
      this.settle()
      this.setStatus(DirectionsManager.NO_LOCATION)
      return
    }
    this.manualStart = false
    this.startName = null
    this.start = here
    if (this.userMarker) this.userMarker.setLngLat([here.lon, here.lat])
    else this.addUserMarker([here.lon, here.lat])
    this.computeRoute(true)
    this._emitStops()
  }

  swapEndpoints() {
    if (!this.start || !this.end) return
    const s = this.start
    this.start = this.end
    this.end = s
    const sn = this.startName
    this.startName = this.destName
    this.destName = sn
    this.manualStart = true
    if (this.userMarker)
      this.userMarker.setLngLat([this.start.lon, this.start.lat])
    if (this.endMarker) this.endMarker.setLngLat([this.end.lon, this.end.lat])
    this.computeRoute(true)
    this.renderRideLinks()
    this._emitStops()
  }

  // --- multi-stop waypoints ---
  // Ordered [start, ...waypoints, end] with only valid points — what we route.
  orderedStops() {
    return [this.start, ...this.waypoints, this.end].filter(
      (p) => p && p.lat != null && p.lon != null,
    )
  }

  addStop(lat, lon, name) {
    this.waypoints.push({
      lat: Number(lat),
      lon: Number(lon),
      name: name || "Stop",
    })
    this._syncWpMarkers()
    this._emitStops()
    if (this.orderedStops().length >= 2) this.computeRoute(true)
  }

  setStop(i, lat, lon, name) {
    if (!this.waypoints[i]) return
    this.waypoints[i] = {
      lat: Number(lat),
      lon: Number(lon),
      name: name || "Stop",
    }
    this._syncWpMarkers()
    this._emitStops()
    this.computeRoute(true)
  }

  removeStop(i) {
    if (!this.waypoints[i]) return
    this.waypoints.splice(i, 1)
    this._syncWpMarkers()
    this._emitStops()
    if (this.orderedStops().length >= 2) this.computeRoute(true)
  }

  moveStop(from, to) {
    if (
      from === to ||
      !this.waypoints[from] ||
      to < 0 ||
      to >= this.waypoints.length
    )
      return
    const [x] = this.waypoints.splice(from, 1)
    this.waypoints.splice(to, 0, x)
    this._syncWpMarkers()
    this._emitStops()
    this.computeRoute(true)
  }

  _syncWpMarkers() {
    this.wpMarkers.forEach((m) => {
      m.remove()
    })
    this.wpMarkers = []
    if (!this.map) return
    this.waypoints.forEach((w, i) => {
      if (w.lat == null) return
      const el = document.createElement("div")
      el.style.cssText =
        "background:#f59e0b;color:#fff;width:20px;height:20px;border-radius:50%;display:flex;align-items:center;justify-content:center;font:bold 11px sans-serif;box-shadow:0 1px 4px rgba(0,0,0,.4)"
      el.textContent = String(i + 1)
      this.wpMarkers.push(
        new maplibregl.Marker({ element: el })
          .setLngLat([w.lon, w.lat])
          .addTo(this.map),
      )
    })
  }

  // Compact snapshot of the current route for a shareable link.
  routeShareData() {
    const stops = this.orderedStops()
    if (stops.length < 2) return null
    const names = [
      this.startName,
      ...this.waypoints.map((w) => w.name),
      this.destName,
    ]
    return {
      c: this.costing,
      s: stops.map((p, i) => [
        Number(p.lat.toFixed(5)),
        Number(p.lon.toFixed(5)),
        names[i] || "",
      ]),
    }
  }

  // Rebuild a route from a shared snapshot (start, waypoints, end + mode).
  restoreRoute(data) {
    if (!this.map || !data || !Array.isArray(data.s) || data.s.length < 2)
      return
    this.active = true
    this.clear()
    this.costing = data.c || "pedestrian"
    const s = data.s
    const first = s[0]
    const last = s[s.length - 1]
    this.startName = first[2] || null
    this.manualStart = true
    this.start = { lat: Number(first[0]), lon: Number(first[1]) }
    this.addUserMarker([this.start.lon, this.start.lat])
    this.destName = last[2] || "Destination"
    this.end = { lat: Number(last[0]), lon: Number(last[1]) }
    this.endMarker = this.addMarker(
      [this.end.lon, this.end.lat],
      "#ef4444",
      "B",
    )
    this.waypoints = s.slice(1, -1).map((p) => ({
      lat: Number(p[0]),
      lon: Number(p[1]),
      name: p[2] || "Stop",
    }))
    this._syncWpMarkers()
    this.showState("preview")
    this.computeRoute(true)
    this.renderRideLinks()
    this._emitStops()
  }

  // Tell the trip planner (place_sheet) to re-render the stop rows.
  _emitStops() {
    document.dispatchEvent(
      new CustomEvent("directions:stops", {
        detail: {
          start: this.start
            ? { name: this.startName, isMe: !this.manualStart }
            : { name: "Choose a starting point", isMe: false },
          waypoints: this.waypoints.map((w) => ({ name: w.name })),
          end: { name: this.destName },
        },
      }),
    )
  }

  // Programmatic "directions to here" — destination = given coords, start =
  // the user's current location (falls back to map center if unavailable).
  // The start marker stays draggable so it can be corrected.
  // Route PREVIEW — 2D overview from current location to the place, with ETA +
  // mode chips + ride hand-off. No live tracking until the user taps Start.
  async preview(lat, lon, name) {
    if (!this.map) return
    this.active = true
    this.clear()
    this.costing = "pedestrian" // each new place opens in Walk
    this.transitTime = null
    this.showTransitTime(false)
    this.destName = name || "Destination"
    this.startName = null
    this.end = { lat: Number(lat), lon: Number(lon) }
    this.endMarker = this.addMarker(
      [this.end.lon, this.end.lat],
      "#ef4444",
      "B",
    )
    this.setSummary("")
    this.setTurns([])
    this.showState("preview")
    this.setStatus("Locating you…")
    const request = ++this._request
    this._pending = true
    const here = await this.currentLocation()
    // Closed, or another place/start picked while the GPS was still searching.
    if (request !== this._request) return
    if (!here) {
      this.settle()
      this.setStatus(DirectionsManager.NO_LOCATION)
      this._emitStops()
      return
    }
    this.start = here
    this.addUserMarker([here.lon, here.lat])
    this.computeRoute(true) // tracking off → 2D whole-route fit
    this.renderRideLinks()
    this._emitStops()
  }

  // Back-compat: older callers may still invoke routeTo.
  routeTo(lat, lon) {
    return this.preview(lat, lon)
  }

  // Locating/routing is over. Tells whether Start was tapped in the meantime.
  settle() {
    const start = this._startWhenReady
    this._pending = false
    this._startWhenReady = false
    return start
  }

  // Preview → live 3D turn-by-turn navigation.
  startNav() {
    if (this._pending) {
      // Also after a mode change: never drive the previous mode's route.
      this._startWhenReady = true
      this.setStatus("Starting as soon as the route is ready…")
      return
    }
    if (this.end && !this.start) {
      // No position earlier: look again instead of ignoring the tap.
      this._startWhenReady = true
      this.useMyLocation()
      return
    }
    if (!this.end || !this.start || !this.routeCoords.length) return
    this.flatView = false
    this._spoken = {}
    this.arrived = false
    this.along = 0
    this.offRouteFixes = 0
    // Navigating always follows the device, even when the preview was planned
    // from a hand-picked start. Too far from it → the first fixes reroute.
    this.manualStart = false
    this.startName = null
    this.userMarker?.setDraggable(false)
    const t = document.getElementById("directions-2d-toggle")
    if (t) t.textContent = "⊞ 2D"
    this.ensureVoiceButton()
    this.enterNav()
    this.startTracking()
    this.showState("nav")
    if (this.voiceOn) this.speak(VOICE[this.language].start, true)
    // Keep the route on screen (it may be a chosen alternative) and drive it.
    const choices = document.getElementById("directions-routes")
    if (choices) choices.style.display = "none"
    this.updateGuidance(true)
    this._emitStops()
    document.dispatchEvent(new CustomEvent("directions:started"))
  }

  // End navigation → back to the 2D route preview (keeps the route on screen).
  stopNav() {
    try {
      window.speechSynthesis?.cancel()
    } catch (_e) {
      /* noop */
    }
    this.stopTracking()
    this.exitNav()
    this.arrived = false
    this.setStatus("")
    this.userMarker?.setDraggable(true)
    this.renderProgress() // drops the "Live" badge
    this.showState("preview")
    this.flatView = false
    // Instant flatten (setPitch is reliable where fitBounds' pitch option is not),
    // then frame the whole route flat.
    if (this.map) {
      this.map.setPitch(0)
      this.map.setBearing(0)
    }
    if (this.routeCoords.length) this.fitRoute(this.routeCoords)
    this.updateGuidance(false)
  }

  // Flip the nav camera between 3D (tilted) and flat 2D.
  toggleDimension() {
    this.flatView = !this.flatView
    const btn = document.getElementById("directions-2d-toggle")
    if (btn) btn.textContent = this.flatView ? "⊟ 3D" : "⊞ 2D"
    if (!this.map) return
    if (this.tracking && !this.userPanned) this.updateGuidance(true)
    else this.map.easeTo({ pitch: this.flatView ? 0 : 58, duration: 400 })
  }

  // Show/hide the preview vs nav control groups. These are flex rows with inline
  // display, so toggle style.display (the [hidden] attribute would lose to it).
  showState(state) {
    const nav = state === "nav"
    const set = (id, show) => {
      const el = document.getElementById(id)
      if (el) el.style.display = show ? "flex" : "none"
    }
    set("directions-preview-header", !nav)
    set("directions-preview-actions", !nav)
    this.updateLanguageButton()
    set("directions-nav-controls", nav)
    const trip = document.getElementById("directions-trip")
    if (trip) trip.style.display = nav ? "none" : "block"
    if (nav) {
      const rc = document.getElementById("directions-routes")
      if (rc) rc.style.display = "none"
    }
    if (!nav) set("directions-nav-banner", false)
  }

  // Build ride-hailing hand-off links (opens the provider app with the route
  // preset). Pure deep links — no API, no data leaves beyond the two coords.
  // Only providers that actually operate at the pickup are shown (server checks
  // the country); both stay hidden until confirmed available.
  async renderRideLinks() {
    const uber = document.getElementById("ride-uber")
    const bolt = document.getElementById("ride-bolt")
    if (uber) uber.style.display = "none"
    if (bolt) bolt.style.display = "none"
    // Ride-hailing only makes sense when driving — hide for walk/bike/transit.
    if (this.costing !== "auto") return
    if (!this.start || !this.end) return
    const s = this.start,
      e = this.end
    const name = encodeURIComponent(this.destName || "Destination")
    if (uber)
      uber.href = `https://m.uber.com/ul/?action=setPickup&pickup[latitude]=${s.lat}&pickup[longitude]=${s.lon}&dropoff[latitude]=${e.lat}&dropoff[longitude]=${e.lon}&dropoff[nickname]=${name}`
    // Bolt app scheme (mobile, app installed). Best-effort — no public web fallback.
    if (bolt)
      bolt.href = `bolt://action/rideHailing?pickup_lat=${s.lat}&pickup_lng=${s.lon}&destination_lat=${e.lat}&destination_lng=${e.lon}`
    try {
      const res = await fetch(
        `/api/v1/ride_providers?lat=${s.lat}&lon=${s.lon}`,
      )
      if (!res.ok) return
      const avail = (await res.json()).providers || []
      if (uber && avail.includes("uber")) uber.style.display = ""
      if (bolt && avail.includes("bolt")) bolt.style.display = ""
    } catch (_) {
      /* leave hidden on error — only show where confirmed available */
    }
  }

  // Enter navigation view: tilt to 3D, extrude buildings, watch for the user
  // panning away (so we can offer a re-center button instead of fighting them).
  enterNav() {
    this.userPanned = false
    this.add3DBuildings()
    this.map?.on("dragstart", this.boundPanStart)
    this.keepScreenOn()
    document.addEventListener("visibilitychange", this.boundVisibility)
  }

  exitNav() {
    this.map?.off("dragstart", this.boundPanStart)
    document.removeEventListener("visibilitychange", this.boundVisibility)
    this.releaseScreen()
    this.remove3DBuildings()
    if (this.maneuverMarker) {
      this.maneuverMarker.remove()
      this.maneuverMarker = null
    }
    this.showRecenter(false)
    const bn = this.navBanner()
    if (bn) bn.style.display = "none"
    this.userPanned = false
  }

  // Extrude the basemap's "buildings" layer for a 3D city feel under nav.
  add3DBuildings() {
    if (!this.map || this.nav3d) return
    try {
      if (!this.map.getSource("protomaps")) return
      if (this.map.getLayer("directions-buildings-3d")) return
      const before = this.map.getLayer("buildings") ? "buildings" : undefined
      this.map.addLayer(
        {
          id: "directions-buildings-3d",
          type: "fill-extrusion",
          source: "protomaps",
          "source-layer": "buildings",
          minzoom: 14,
          paint: {
            "fill-extrusion-color": "#7c8597",
            "fill-extrusion-height": [
              "coalesce",
              ["get", "height"],
              ["get", "render_height"],
              6,
            ],
            "fill-extrusion-base": [
              "coalesce",
              ["get", "min_height"],
              ["get", "render_min_height"],
              0,
            ],
            "fill-extrusion-opacity": 0.55,
          },
        },
        before,
      )
      this.nav3d = true
    } catch (_e) {
      /* basemap lacks building heights — pitch alone still reads as 3D */
    }
  }

  remove3DBuildings() {
    try {
      if (this.map?.getLayer("directions-buildings-3d"))
        this.map.removeLayer("directions-buildings-3d")
    } catch (_) {}
    this.nav3d = false
  }

  // Phones dim and lock mid-drive otherwise. The browser drops the lock when
  // the page is hidden, so boundVisibility asks again on return.
  async keepScreenOn() {
    try {
      const lock = await navigator.wakeLock?.request("screen")
      if (!lock) return
      if (!this.tracking) {
        lock.release()
        return
      }
      this.releaseScreen()
      this.wakeLock = lock
    } catch (_) {
      /* battery saver or unsupported: navigation works without it */
    }
  }

  releaseScreen() {
    try {
      this.wakeLock?.release()
    } catch (_) {
      /* already gone */
    }
    this.wakeLock = null
  }

  recenter() {
    this.userPanned = false
    this.showRecenter(false)
    this.updateGuidance(true)
  }

  static NO_LOCATION =
    "Location unavailable. Tap the start field to choose a starting point."

  // The device position, or null when it can't be had. Never a stand-in: a
  // route from the map centre labelled "Your location" is worse than none.
  // Indoors an exact fix often takes longer than anyone waits, so settle for
  // the coarse network position then; tracking sharpens it once under way.
  async currentLocation() {
    if (!navigator.geolocation) return null
    const ask = (options) =>
      new Promise((resolve) => {
        navigator.geolocation.getCurrentPosition(
          ({ coords }) =>
            resolve({ lat: coords.latitude, lon: coords.longitude }),
          (error) => resolve({ denied: error?.code === 1 }),
          options,
        )
      })
    let fix = await ask({
      enableHighAccuracy: true,
      timeout: 6000,
      maximumAge: 30000,
    })
    if (fix.lat == null && !fix.denied) {
      fix = await ask({
        enableHighAccuracy: false,
        timeout: 6000,
        maximumAge: 120000,
      })
    }
    return fix.lat == null ? null : fix
  }

  // Live "you are here" puck — Google-style blue dot. Doubles as the route
  // origin and follows the device as it moves (see startTracking). Draggable so
  // the user can override the origin; dragging stops the GPS auto-follow.
  addUserMarker(lngLat) {
    this.ensurePuckStyle()
    const el = document.createElement("div")
    el.className = "dw-loc-puck"
    el.innerHTML = `<span class="dw-loc-pulse"></span><span class="dw-loc-dot"></span>`
    el.style.cursor = "grab"
    const marker = new maplibregl.Marker({ element: el, draggable: true })
      .setLngLat(lngLat)
      .addTo(this.map)
    marker.on("dragstart", () => {
      this.manualStart = true
    })
    marker.on("dragend", () => {
      const ll = marker.getLngLat()
      this.start = { lat: ll.lat, lon: ll.lng }
      if (this.end) this.computeRoute(true)
    })
    this.markers.push(marker)
    this.userMarker = marker
  }

  // Inject the puck CSS once (pulsing halo + solid dot).
  ensurePuckStyle() {
    if (document.getElementById("dw-loc-puck-style")) return
    const s = document.createElement("style")
    s.id = "dw-loc-puck-style"
    s.textContent = `
      .dw-loc-puck{position:relative;width:22px;height:22px}
      .dw-loc-dot{position:absolute;inset:4px;border-radius:50%;background:#1a73e8;
        border:2.5px solid #fff;box-shadow:0 1px 4px rgba(0,0,0,.4)}
      .dw-loc-pulse{position:absolute;inset:0;border-radius:50%;background:rgba(26,115,232,.30);
        animation:dwLocPulse 1.8s ease-out infinite}
      @keyframes dwLocPulse{0%{transform:scale(.6);opacity:.8}100%{transform:scale(2.2);opacity:0}}`
    document.head.appendChild(s)
  }

  // Begin following the device location while directions are open.
  startTracking() {
    if (this.tracking || !navigator.geolocation) return
    this.tracking = true
    try {
      this.watchId = navigator.geolocation.watchPosition(
        this.boundPosition,
        () => {
          if (this.tracking) this.setStatus("Waiting for GPS…")
        },
        { enableHighAccuracy: true, maximumAge: 5000, timeout: 15000 },
      )
    } catch (_) {
      this.tracking = false
    }
  }

  stopTracking() {
    if (this.watchId != null && navigator.geolocation) {
      try {
        navigator.geolocation.clearWatch(this.watchId)
      } catch (_) {}
    }
    this.watchId = null
    this.tracking = false
    if (this._resumeTimer) {
      clearTimeout(this._resumeTimer)
      this._resumeTimer = null
    }
  }

  // New GPS fix: move the puck, advance along the route, reroute if we left it.
  // The route itself is only refetched when off-route: refetching it while
  // driving renumbered the maneuvers, which silenced the voice after one turn.
  onPosition(pos) {
    if (!this.tracking || this.manualStart || !this.active) return
    const here = { lat: pos.coords.latitude, lon: pos.coords.longitude }
    this.start = here
    if (this.userMarker) this.userMarker.setLngLat([here.lon, here.lat])

    const hit = projectOnRoute(
      this.routeCoords,
      this.cumulative,
      [here.lon, here.lat],
      this.along,
    )
    if (!hit) return
    const limit = Math.max(
      DirectionsManager.OFF_ROUTE_M,
      (pos.coords.accuracy || 0) * 1.5,
    )
    if (hit.offset > limit) {
      this.offRouteFixes++
      this.updateGuidance(true)
      this.reroute()
      return
    }

    this.offRouteFixes = 0
    this.along = hit.along
    if (!this._rerouting) this.setStatus("")
    this.passStops()
    this.renderProgress()
    if (this.remainingM() <= DirectionsManager.ARRIVE_M) this.arrive()
    else this.updateGuidance(true)
  }

  reroute() {
    const now = performance.now()
    if (
      this._rerouting ||
      this.offRouteFixes < DirectionsManager.OFF_ROUTE_FIXES
    )
      return
    if (now - this.lastRerouteAt < DirectionsManager.REROUTE_INTERVAL_MS) return
    this._rerouting = true
    this.lastRerouteAt = now
    this.computeRoute(false, "Rerouting…").finally(() => {
      this._rerouting = false
    })
  }

  // Tick off stops we have driven past, so a reroute doesn't lead back to them.
  passStops() {
    while (
      this.waypoints.length &&
      this.legsPassed < this.legEnds.length - 1 &&
      this.along >= this.legEnds[this.legsPassed] - DirectionsManager.ARRIVE_M
    ) {
      this.legsPassed++
      this.waypoints.shift()
      this._syncWpMarkers()
      this._emitStops()
    }
  }

  arrive() {
    this.arrived = true
    this.stopTracking()
    this.releaseScreen()
    this.showRecenter(false)
    if (this.maneuverMarker) {
      this.maneuverMarker.remove()
      this.maneuverMarker = null
    }
    const set = (id, text) => {
      const el = document.getElementById(id)
      if (el) el.textContent = text
    }
    set("directions-nav-arrow", "📍")
    set("directions-nav-dist", VOICE[this.language].arrived)
    set("directions-nav-instr", this.destName || "")
    const banner = this.navBanner()
    if (banner) banner.style.display = "flex"
    this.renderProgress()
    this.speak(VOICE[this.language].arrived)
  }

  remainingM() {
    return Math.max(0, this.cumulative[this.cumulative.length - 1] - this.along)
  }

  // fit=true frames the whole route (initial open / mode change). Reroutes
  // pass fit=false so the camera doesn't jerk while you move.
  async computeRoute(fit = false, status = "Routing…") {
    if (!this.start || !this.end) return
    if (this.costing === "transit") return this.computeTransit()
    this.showTransitTime(false)
    const request = ++this._request
    this._pending = true
    this.setStatus(
      this._startWhenReady ? "Starting as soon as the route is ready…" : status,
    )
    try {
      const res = await fetch(`/api/v1/directions`, {
        method: "POST",
        headers: apiHeaders(),
        body: JSON.stringify({
          locations: this.orderedStops(),
          costing: this.costing,
          language: this.language,
        }),
      })
      if (!res.ok) {
        const err = await res.json().catch(() => ({}))
        if (request !== this._request) return
        this.settle()
        this.setStatus(`No route: ${err.error || res.status}`)
        return
      }
      const data = await res.json()
      if (request !== this._request) return // a newer request owns the screen
      // New shape: {routes:[Feature,...]}; tolerate a bare Feature (back-compat).
      this.routes = Array.isArray(data.routes)
        ? data.routes
        : data.type === "Feature"
          ? [data]
          : []
      if (!this.routes.length) {
        this.settle()
        this.setStatus("No route found")
        return
      }
      this.selectedRouteIdx = 0
      // Render steps are isolated: a hiccup in one (a stale layer/source after
      // a basemap swap, say) used to abort the whole method — which left the
      // error text on screen AND skipped updateGuidance, so the follow-camera
      // silently stopped for the rest of the drive. Never again.
      const step = (name, fn) => {
        try {
          fn()
        } catch (e) {
          console.error(`[Directions] ${name} failed:`, e)
        }
      }
      step("applySelectedRoute", () => this.applySelectedRoute())
      step("drawRoutes", () => this.drawRoutes())
      step("renderRouteChoices", () => this.renderRouteChoices())
      this.setStatus("")
      // Camera: nav follow-cam when tracking live; whole-route fit otherwise.
      step("camera", () => {
        if (fit && this.tracking) this.updateGuidance(true)
        else if (fit) {
          this.fitRoute(this.routeCoords)
          this.updateGuidance(false)
        } else this.updateGuidance(false)
      })
      if (this.settle()) this.startNav()
    } catch (e) {
      if (request !== this._request) return
      this.settle()
      this.setStatus(`Routing failed: ${e.message}`)
    }
  }

  // Read coords/maneuvers/summary/turns from the currently selected route.
  applySelectedRoute() {
    const f = this.routes[this.selectedRouteIdx]
    if (!f) return
    const p = f.properties || {}
    this.routeCoords = f.geometry?.coordinates || []
    this.maneuvers = p.maneuvers || []
    this.cumulative = cumulativeDistances(this.routeCoords)
    this.legEnds = legEnds(this.maneuvers, this.cumulative)
    this.legsPassed = 0
    this.along = 0
    this.offRouteFixes = 0
    this._spoken = {} // cues are keyed by maneuver number, which starts over
    this.renderProgress()
    this.setTurns(this.maneuvers)
  }

  // "12.3 km · 18 min · arrive 14:32": the whole route in the preview, what is
  // left of it while driving.
  renderProgress() {
    const p = this.routes[this.selectedRouteIdx]?.properties
    if (!p) return
    if (this.arrived) {
      this.setSummary("")
      return
    }
    const driving = this.tracking && !this.manualStart
    const km = driving ? this.remainingM() / 1000 : (p.distance_km ?? 0)
    const seconds = driving
      ? remainingSeconds(this.maneuvers, this.cumulative, this.along)
      : (p.duration_s ?? 0)
    const live = driving ? `  <span style="color:#16a34a">● Live</span>` : ""
    this.setSummary(
      `${km.toFixed(1)} km · ${Math.round(seconds / 60)} min${this.arrivalClock(seconds)}${live}`,
      true,
    )
  }

  // "· arrive 14:32" — the live ETA Google shows. Only for a known duration.
  arrivalClock(durationS) {
    if (!durationS) return ""
    const t = new Date(Date.now() + durationS * 1000)
    const hh = String(t.getHours()).padStart(2, "0")
    const mm = String(t.getMinutes()).padStart(2, "0")
    return ` · <span style="color:#6b7280;font-weight:600">arrive ${hh}:${mm}</span>`
  }

  // Download the selected route as a GPX track (opens in Komoot/OsmAnd/Garmin).
  exportGpx() {
    const coords = this.routeCoords
    if (!coords || coords.length < 2) return
    const name = this.destName || "Route"
    const pts = coords
      .map(
        ([lon, lat]) =>
          `<trkpt lat="${Number(lat).toFixed(6)}" lon="${Number(lon).toFixed(6)}"></trkpt>`,
      )
      .join("")
    const gpx = `<?xml version="1.0" encoding="UTF-8"?>
<gpx version="1.1" creator="Dawarich" xmlns="http://www.topografix.com/GPX/1/1"><trk><name>${this.esc(name)}</name><trkseg>${pts}</trkseg></trk></gpx>`
    const blob = new Blob([gpx], { type: "application/gpx+xml" })
    const a = document.createElement("a")
    a.href = URL.createObjectURL(blob)
    a.download = `${name.replace(/[^\w.-]+/g, "_").slice(0, 50) || "route"}.gpx`
    document.body.appendChild(a)
    a.click()
    setTimeout(() => {
      URL.revokeObjectURL(a.href)
      a.remove()
    }, 1000)
  }

  // Pick an alternative route (from the preview chooser) without refetching.
  selectRoute(i) {
    if (i < 0 || i >= this.routes.length) return
    this.selectedRouteIdx = i
    this.applySelectedRoute()
    this.drawRoutes()
    this.renderRouteChoices()
    this.updateGuidance(false)
    if (!this.tracking && this.routeCoords.length)
      this.fitRoute(this.routeCoords)
  }

  // Render the route chooser chips (only when there's more than one option).
  renderRouteChoices() {
    const el = document.getElementById("directions-routes")
    if (!el) return
    // Chooser is a preview-only affordance — not shown during active nav.
    if (this.routes.length < 2 || this.tracking) {
      el.style.display = "none"
      el.innerHTML = ""
      return
    }
    el.style.display = "flex"
    el.innerHTML = ""
    this.routes.forEach((f, i) => {
      const p = f.properties || {}
      const km = (p.distance_km ?? 0).toFixed(1)
      const mins = Math.round((p.duration_s ?? 0) / 60)
      const on = i === this.selectedRouteIdx
      const btn = document.createElement("button")
      btn.type = "button"
      btn.textContent = `${i === 0 ? "Best" : `Alt ${i}`} · ${km} km · ${mins} min`
      btn.style.cssText = `border:1px solid ${on ? "#1a73e8" : "rgba(128,128,128,.4)"};color:${on ? "#fff" : "inherit"};background:${on ? "#1a73e8" : "transparent"};border-radius:999px;padding:5px 11px;font-size:.78rem;font-weight:600;cursor:pointer`
      btn.addEventListener("click", () => this.selectRoute(i))
      el.appendChild(btn)
    })
  }

  // Draw all routes: alternatives in grey underneath, selected in blue on top.
  drawRoutes() {
    this.removeRoute()
    this.watchStyle()
    this.routes.forEach((f, i) => {
      if (i === this.selectedRouteIdx) return
      const id = `directions-alt-${i}`
      this.map.addSource(id, { type: "geojson", data: f })
      this.map.addLayer({
        id,
        type: "line",
        source: id,
        layout: { "line-cap": "round", "line-join": "round" },
        paint: {
          "line-color": "#9aa0a6",
          "line-width": 5,
          "line-opacity": 0.85,
        },
      })
      const listen = (type, fn) => {
        this.map.on(type, id, fn)
        this._altListeners.push([type, id, fn])
      }
      listen("click", () => this.selectRoute(i))
      listen("mouseenter", () => {
        this.map.getCanvas().style.cursor = "pointer"
      })
      listen("mouseleave", () => {
        this.map.getCanvas().style.cursor = ""
      })
    })
    const sel = this.routes[this.selectedRouteIdx]
    if (!sel) return
    this.map.addSource("directions-route", { type: "geojson", data: sel })
    this.map.addLayer({
      id: "directions-route-casing",
      type: "line",
      source: "directions-route",
      layout: { "line-cap": "round", "line-join": "round" },
      paint: { "line-color": "#1d4ed8", "line-width": 8, "line-opacity": 0.4 },
    })
    this.map.addLayer({
      id: "directions-route-line",
      type: "line",
      source: "directions-route",
      layout: { "line-cap": "round", "line-join": "round" },
      paint: { "line-color": "#3b82f6", "line-width": 4 },
    })
  }

  // A basemap switch replaces the whole style and takes the route with it.
  // styledata fires for every kind of switch (style.load does not when MapLibre
  // diffs the new style in).
  watchStyle() {
    this.map.off("styledata", this.boundStyleData)
    this.map.on("styledata", this.boundStyleData)
  }

  restoreAfterStyleChange() {
    if (this.map.getSource("directions-route")) return
    try {
      if (this.routes.length) this.drawRoutes()
      else if (this.transitItins?.length)
        this.drawTransit(this.transitItins[this.selTransit], false)
      if (this.tracking) {
        this.nav3d = false
        this.add3DBuildings()
      }
    } catch (_) {
      /* new style not ready yet: the next styledata tries again */
    }
  }

  removeRoute() {
    this._altListeners.forEach(([type, id, fn]) => {
      this.map?.off(type, id, fn)
    })
    this._altListeners = []
    ;["directions-route-line", "directions-route-casing"].forEach((id) => {
      if (this.map?.getLayer(id)) this.map.removeLayer(id)
    })
    if (this.map?.getSource("directions-route"))
      this.map.removeSource("directions-route")
    // Remove any alternate layers/sources from a previous draw.
    const style = this.map?.getStyle?.()
    if (style?.layers) {
      style.layers
        .filter((l) => l.id.startsWith("directions-alt-"))
        .forEach((l) => {
          if (this.map.getLayer(l.id)) this.map.removeLayer(l.id)
          if (this.map.getSource(l.id)) this.map.removeSource(l.id)
        })
    }
  }

  fitRoute(coords) {
    if (!coords || coords.length < 2) return
    const b = coords.reduce(
      (acc, c) => acc.extend(c),
      new maplibregl.LngLatBounds(coords[0], coords[0]),
    )
    // Reserve the area the place sheet covers so the route fits in the VISIBLE
    // part of the map (above the sheet), not hidden behind it.
    const sheet = document.querySelector('[data-controller~="place-sheet"]')
    const bottom =
      sheet && getComputedStyle(sheet).transform !== "none"
        ? sheet.offsetHeight + 24
        : 60
    // Callers flatten the camera (setPitch 0) first; fitBounds preserves pitch,
    // so the overview comes out flat north-up.
    // fitBounds ADDS its padding to the map's own, and navigation leaves a big one.
    this.map.setPadding({ top: 0, bottom: 0, left: 0, right: 0 })
    this.map.fitBounds(b, {
      padding: { top: 80, left: 40, right: 40, bottom },
      duration: 600,
    })
  }

  // --- UI hooks (panel rendered by _directions_panel.html.erb) ---
  panel() {
    return document.getElementById("directions-panel")
  }
  setStatus(t) {
    const el = document.getElementById("directions-status")
    if (el) el.textContent = t
  }
  setSummary(t, html = false) {
    const el = document.getElementById("directions-summary")
    if (el) el[html ? "innerHTML" : "textContent"] = t
  }
  setTurns(list) {
    const el = document.getElementById("directions-turns")
    if (!el) return
    el.innerHTML = ""
    list.forEach((m, i) => {
      if (!m.instruction) return
      const li = document.createElement("li")
      li.className = "text-sm py-1 border-b border-base-300"
      li.dataset.mi = i
      const dist = m.length_km ? ` (${m.length_km.toFixed(1)} km)` : ""
      li.textContent = m.instruction + dist
      el.appendChild(li)
    })
  }

  // --- live guidance: next manoeuvre banner, highlight, follow-camera ---
  navBanner() {
    return document.getElementById("directions-nav-banner")
  }
  showRecenter(on) {
    const b = document.getElementById("directions-recenter")
    if (b) b.hidden = !on
  }

  // Compute progress along the route from the current origin and refresh the
  // next-manoeuvre banner + on-map highlight; optionally move the nav camera.
  updateGuidance(moveCamera) {
    if (!this.routeCoords.length || !this.maneuvers.length || !this.start) {
      const bn = this.navBanner()
      if (bn) bn.style.display = "none"
      return
    }
    const here = [this.start.lon, this.start.lat]
    const last = this.routeCoords.length - 1
    const at = (m) =>
      this.cumulative[Math.min(m.begin_shape_index ?? last, last)]
    // Next manoeuvre = first one whose turn point is ahead of us on the line.
    let next = this.maneuvers.find((m) => at(m) > this.along)
    if (!next) next = this.maneuvers[this.maneuvers.length - 1]
    const turnCoord =
      this.routeCoords[Math.min(next.begin_shape_index ?? last, last)]
    const dist = Math.max(0, at(next) - this.along)

    // Spoken guidance (once per maneuver, at ~far then imminent distance).
    if (this.tracking && this.voiceOn && !this.offRouteFixes)
      this.voiceCue(this.maneuvers.indexOf(next), next, dist)

    // Banner
    const banner = this.navBanner()
    if (banner && this.tracking) {
      banner.style.display = "flex"
      const arrow = document.getElementById("directions-nav-arrow")
      const dEl = document.getElementById("directions-nav-dist")
      const iEl = document.getElementById("directions-nav-instr")
      if (arrow) arrow.textContent = this.arrowFor(next)
      if (dEl) dEl.textContent = this.fmtDist(dist)
      if (iEl) iEl.textContent = next.instruction || ""
    }
    // Bold the active step in the list
    const list = document.getElementById("directions-turns")
    if (list) {
      const activeMi = String(this.maneuvers.indexOf(next))
      list.querySelectorAll("li").forEach((li) => {
        const on = li.dataset.mi === activeMi
        li.style.fontWeight = on ? "700" : ""
        li.style.color = on ? "#1a73e8" : ""
      })
    }
    // On-map highlight at the next turn
    this.highlightManeuver(turnCoord)

    // Follow-camera (3D, facing travel) unless the user panned away.
    if (moveCamera && this.tracking && !this.manualStart && !this.userPanned) {
      this.navCamera(here, this.roadBearing())
    }
  }

  highlightManeuver(coord) {
    if (!coord) return
    if (!this.maneuverMarker) {
      const el = document.createElement("div")
      el.style.cssText =
        "width:18px;height:18px;border-radius:50%;background:#fbbc04;border:3px solid #fff;box-shadow:0 1px 5px rgba(0,0,0,.5)"
      this.maneuverMarker = new maplibregl.Marker({ element: el })
        .setLngLat(coord)
        .addTo(this.map)
    } else {
      this.maneuverMarker.setLngLat(coord)
    }
  }

  // --- voice guidance (Web Speech, on-device, no network) ---
  // Announce each maneuver once at ~far range ("In 200 meters, turn left") and
  // once when imminent ("Turn left"). Deduped per maneuver via this._spoken.
  voiceCue(mi, man, dist) {
    if (mi < 0 || !man?.instruction) return
    if (dist <= 55 && !this._spoken[`${mi}:now`]) {
      this._spoken[`${mi}:now`] = 1
      this.speak(man.instruction)
    } else if (dist > 55 && dist <= 380 && !this._spoken[`${mi}:far`]) {
      this._spoken[`${mi}:far`] = 1
      const step = dist >= 150 ? 50 : 10
      this.speak(
        VOICE[this.language].ahead(
          Math.round(dist / step) * step,
          man.instruction,
        ),
      )
    }
  }

  speak(text, force = false) {
    if (!text || (!force && !this.voiceOn)) return
    try {
      const s = window.speechSynthesis
      if (!s) return
      const u = new SpeechSynthesisUtterance(text)
      u.rate = 1.05
      u.lang = this.language
      s.speak(u)
    } catch (_e) {
      /* noop */
    }
  }

  savedLanguage() {
    try {
      const saved = localStorage.getItem("dawarichNavLanguage")
      if (VOICE[saved]) return saved
    } catch (_e) {
      /* private mode */
    }
    return "de-DE"
  }

  // Turns come phrased from the routing engine, so the route is asked for again.
  toggleLanguage() {
    this.language = this.language === "de-DE" ? "en-US" : "de-DE"
    try {
      localStorage.setItem("dawarichNavLanguage", this.language)
    } catch (_e) {
      /* private mode */
    }
    this.updateLanguageButton()
    this.computeRoute(false)
  }

  updateLanguageButton() {
    const b = document.getElementById("directions-language")
    if (b) b.textContent = `🗣 ${VOICE[this.language].label}`
  }

  toggleVoice() {
    this.voiceOn = !this.voiceOn
    try {
      localStorage.setItem("dawarichNavVoice", this.voiceOn ? "on" : "off")
    } catch (_e) {
      /* noop */
    }
    if (!this.voiceOn) {
      try {
        window.speechSynthesis?.cancel()
      } catch (_e) {
        /* noop */
      }
    }
    this.updateVoiceButton()
    if (this.voiceOn) this.speak(VOICE[this.language].on, true)
  }

  // Inject a 🔊/🔇 toggle at the front of the nav controls row (once).
  ensureVoiceButton() {
    if (document.getElementById("directions-voice-btn")) {
      this.updateVoiceButton()
      return
    }
    const controls = document.getElementById("directions-nav-controls")
    if (!controls) return
    const b = document.createElement("button")
    b.id = "directions-voice-btn"
    b.type = "button"
    b.className = "btn btn-outline btn-sm"
    b.addEventListener("click", () => this.toggleVoice())
    controls.insertBefore(b, controls.firstChild)
    this.updateVoiceButton()
  }

  updateVoiceButton() {
    const b = document.getElementById("directions-voice-btn")
    if (!b) return
    b.textContent = this.voiceOn ? "🔊" : "🔇"
    b.setAttribute(
      "aria-label",
      this.voiceOn ? "Mute voice guidance" : "Unmute voice guidance",
    )
    b.setAttribute("aria-pressed", this.voiceOn ? "true" : "false")
  }

  // Tilted camera centred on the user, facing the direction of travel, with the
  // sheet area reserved so the puck sits in the visible map above it.
  navCamera(center, bearing) {
    if (!this.map) return
    const sheet = document.querySelector('[data-controller~="place-sheet"]')
    const bottom =
      sheet && getComputedStyle(sheet).transform !== "none"
        ? sheet.offsetHeight + 40
        : 80
    this.map.easeTo({
      center,
      bearing: this.flatView
        ? 0
        : Number.isFinite(bearing)
          ? bearing
          : this.map.getBearing(),
      pitch: this.flatView ? 0 : 58,
      zoom: Math.max(this.map.getZoom(), 16.5),
      padding: { top: 140, bottom, left: 0, right: 0 },
      duration: 900,
    })
  }

  resetCamera() {
    try {
      this.map?.easeTo({
        pitch: 0,
        bearing: 0,
        padding: { top: 0, bottom: 0, left: 0, right: 0 },
        duration: 500,
      })
    } catch (_) {}
  }

  // Direction of the road we are on. Looks at least 10 m ahead, because tiny
  // segments in a bend would swing the camera around.
  roadBearing() {
    const from = this.cumulative.findLastIndex((d) => d <= this.along)
    let to = from + 1
    while (
      to < this.cumulative.length - 1 &&
      this.cumulative[to] < this.along + 10
    )
      to++
    if (from < 0 || !this.routeCoords[to]) return NaN
    return this.bearingDeg(this.routeCoords[from], this.routeCoords[to])
  }

  // Initial bearing (degrees) from a→b, both [lon,lat].
  bearingDeg(a, b) {
    const toRad = (x) => (x * Math.PI) / 180,
      toDeg = (x) => (x * 180) / Math.PI
    const φ1 = toRad(a[1]),
      φ2 = toRad(b[1]),
      Δλ = toRad(b[0] - a[0])
    const y = Math.sin(Δλ) * Math.cos(φ2)
    const x =
      Math.cos(φ1) * Math.sin(φ2) - Math.sin(φ1) * Math.cos(φ2) * Math.cos(Δλ)
    return (toDeg(Math.atan2(y, x)) + 360) % 360
  }

  fmtDist(m) {
    if (m < 1000) return `${Math.max(0, Math.round(m / 10) * 10)} m`
    return `${(m / 1000).toFixed(1)} km`
  }

  // Arrow glyph for the manoeuvre (from instruction text — robust across types).
  arrowFor(m) {
    const t = (m?.instruction || "").toLowerCase()
    if (/roundabout|rotary/.test(t)) return "⟳"
    if (/destination|arrive|arrived/.test(t)) return "📍"
    if (/sharp left/.test(t)) return "↰"
    if (/sharp right/.test(t)) return "↱"
    if (/left/.test(t)) return "←"
    if (/right/.test(t)) return "→"
    if (/u-turn|uturn|make a u/.test(t)) return "⤺"
    return "↑"
  }
}
