// EUMETView WMS — anonymous access, CORS enabled.
// Layer names and time dimensions come from GetCapabilities:
// https://view.eumetsat.int/geoserver/ows?service=WMS&version=1.3.0&request=GetCapabilities

export const WMS = 'https://view.eumetsat.int/geoserver/ows'

// Mainland France + a margin, in [west, south, east, north] / CRS:84 (lon/lat).
export const BBOX = [-5.1, 41.3, 9.9, 51.2]
export const RESOLUTIONS = [
  { id: 'standard', label: 'Standard', width: 800, height: 850 },
  { id: 'high', label: 'High', width: 1600, height: 1700 },
  { id: 'ultra', label: 'Ultra (slow)', width: 2400, height: 2550 },
]
export const DEFAULT_RESOLUTION = 'high'
export const WIDTH = 1600
export const HEIGHT = 1700
export const STEP_MS = 10 * 60 * 1000 // MTG FCI cadence

export const RAW_LAYER = 'mtg_fd:vis06_hrfi'
// ~0.5 km sampling over the France bbox, close to the HRFI source grid.
export const RAW_SIZE = { width: 2310, height: 2200 }

export const CLOUD_LAYERS = [
  { id: 'mtg_fd:rgb_cloudtype', label: 'Cloud type', note: 'Day & night' },
  { id: 'mtg_fd:rgb_truecolour', label: 'True colour', note: 'Daylight only' },
  { id: 'mtg_fd:rgb_cloudphase', label: 'Cloud phase', note: 'Day & night' },
  { id: 'mtg_fd:rgb_fog', label: 'Fog / low cloud', note: 'Day & night' },
  { id: 'raw_vis06', label: 'VIS0.6 HRFI · native', note: '0.5 km · daylight · processed locally' },
  { id: 'none', label: 'No clouds', note: '' },
]

export const PRECIP_LAYER = 'mtg_fd:h40b'
export const PRECIP_STYLE = 'mtg_fd:mtg_h40b_default'
export const BASE_LAYERS = [
  'backgrounds:ne_background',
  'backgrounds:ne_boundary_lines_land',
]

export function getMapUrl(layers, time, extra = {}) {
  const params = new URLSearchParams({
    service: 'WMS',
    version: '1.3.0',
    request: 'GetMap',
    layers,
    styles: extra.styles || '',
    crs: 'CRS:84',
    bbox: BBOX.join(','),
    width: String(extra.width || WIDTH),
    height: String(extra.height || HEIGHT),
    format: extra.format || 'image/png',
    transparent: extra.transparent === undefined ? 'true' : String(extra.transparent),
  })
  if (time) params.set('time', time.toISOString())
  return `${WMS}?${params.toString()}`
}

export function getLegendUrl(layer, style) {
  const params = new URLSearchParams({
    service: 'WMS',
    version: '1.3.0',
    request: 'GetLegendGraphic',
    format: 'image/png',
    layer,
    style,
    width: '640',
    height: '80',
  })
  return `${WMS}?${params.toString()}`
}

// The layer's `default` time is the most recently ingested frame.
// Omitting `time` in GetMap uses it, but we need the value to build a timeline.
const LATEST_KEY = 'aerial:latest-time'
const LATEST_TTL = 5 * 60 * 1000
let capabilitiesPromise

export function fetchLatestTime(layer = PRECIP_LAYER) {
  if (!capabilitiesPromise) capabilitiesPromise = readLatestTime(layer)
  return capabilitiesPromise
}

function cachedLatestTime(layer) {
  try {
    const value = JSON.parse(localStorage.getItem(LATEST_KEY))
    if (value?.layer === layer && Date.now() - value.fetchedAt < LATEST_TTL) {
      return new Date(value.iso)
    }
  } catch {
    // ignore malformed storage
  }
  return null
}

async function readLatestTime(layer) {
  const cached = cachedLatestTime(layer)
  if (cached) return cached

  const url = `${WMS}?service=WMS&version=1.3.0&request=GetCapabilities`
  const response = await fetch(url)
  if (!response.ok) throw new Error(`Capabilities request failed: ${response.status}`)

  const doc = new DOMParser().parseFromString(await response.text(), 'text/xml')
  const layers = [...doc.getElementsByTagName('Layer')]
  const match = layers.find((node) => {
    const name = [...node.children].find((c) => c.tagName === 'Name')
    return name && name.textContent?.trim() === layer
  })
  const dimension = match && [...match.children].find(
    (c) => c.tagName === 'Dimension' && c.getAttribute('name') === 'time',
  )
  const value = dimension?.getAttribute('default') || dimension?.textContent?.split('/')[1]
  if (!value) throw new Error(`No time dimension found for ${layer}`)
  const time = new Date(value)
  if (Number.isNaN(time.getTime())) throw new Error(`Unparseable time: ${value}`)
  try {
    localStorage.setItem(LATEST_KEY, JSON.stringify({
      layer, iso: time.toISOString(), fetchedAt: Date.now(),
    }))
  } catch {
    // storage disabled — one capabilities request per reload is acceptable
  }
  return time
}

export function lonLatToPixel(lon, lat, size = { width: WIDTH, height: HEIGHT }) {
  return {
    x: ((lon - BBOX[0]) / (BBOX[2] - BBOX[0])) * size.width,
    y: ((BBOX[3] - lat) / (BBOX[3] - BBOX[1])) * size.height,
  }
}

export function pixelToLonLat(x, y, size = { width: WIDTH, height: HEIGHT }) {
  return {
    lon: BBOX[0] + (x / size.width) * (BBOX[2] - BBOX[0]),
    lat: BBOX[3] - (y / size.height) * (BBOX[3] - BBOX[1]),
  }
}

export function formatTime(date) {
  if (!date) return '—'
  return new Intl.DateTimeFormat('en-GB', {
    day: '2-digit',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
    timeZone: 'UTC',
  }).format(date) + ' UTC'
}
