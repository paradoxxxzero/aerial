// EUMETView WMS — anonymous access, CORS enabled.
// Layer names and time dimensions come from GetCapabilities:
// https://view.eumetsat.int/geoserver/ows?service=WMS&version=1.3.0&request=GetCapabilities

export const WMS = 'https://view.eumetsat.int/geoserver/ows'

// Mainland France + a margin, in [west, south, east, north] / CRS:84 (lon/lat).
export const BBOX = [-5.1, 41.3, 9.9, 51.2]
// Width:height ≈ 21:20 matches the bbox's geographic aspect at mid-latitudes
// (15° lon ≈ 1155 km vs 9.9° lat ≈ 1100 km) and the native RAW_SIZE grid, so
// layers are not stretched and the raw layer aligns with the rendered ones.
export const RESOLUTIONS = [
  { id: 'standard', label: 'Standard', width: 800, height: 762 },
  { id: 'high', label: 'High', width: 1600, height: 1524 },
  { id: 'ultra', label: 'Ultra (slow)', width: 2400, height: 2286 },
]
export const DEFAULT_RESOLUTION = 'high'
export const WIDTH = 1600
export const HEIGHT = 1524
// Small preview frame shown immediately while the full-resolution frame refines.
export const PREVIEW_SIZE = { width: 800, height: 762 }
export const STEP_MS = 10 * 60 * 1000 // MTG FCI cadence

export const RAW_LAYER = 'mtg_fd:vis06_hrfi'
// ~0.5 km sampling over the France bbox, close to the HRFI source grid.
export const RAW_SIZE = { width: 2310, height: 2200 }

// `group` drives the optgroup headings in the layer selector. Order matters:
// groups appear in the order their first layer is encountered.
export const CLOUD_LAYERS = [
  { id: 'mtg_fd:rgb_cloudtype', label: 'Cloud type', note: 'Day & night', group: 'Cloud imagery' },
  { id: 'mtg_fd:rgb_truecolour', label: 'True colour', note: 'Daylight only', group: 'Cloud imagery' },
  { id: 'mtg_fd:rgb_cloudphase', label: 'Cloud phase', note: 'Day & night', group: 'Cloud imagery' },
  { id: 'mtg_fd:rgb_fog', label: 'Fog / low cloud', note: 'Day & night', group: 'Cloud imagery' },
  { id: 'mtg_fd:rgb_dust', label: 'Dust', note: 'Day & night · dust & ash plumes', group: 'Cloud imagery' },
  { id: 'mtg_fd:rgb_snow', label: 'Snow', note: 'Daylight · snow cover & fog', group: 'Cloud imagery' },
  { id: 'mtg_fd:rgb_geocolour', label: 'Geo colour', note: 'Daylight only · natural-colour style', group: 'Cloud imagery' },
  { id: 'mtg_fd:rgb_firetemperature', label: 'Fire temperature', note: 'Day & night · separates intense fires', group: 'Cloud imagery' },
  { id: 'raw_vis06', label: 'VIS0.6 HRFI · native', note: '0.5 km · daylight · processed locally', group: 'Cloud imagery' },
  { id: 'msg_rss:ir039_nrt', label: 'IR 3.9', note: 'Rapid scan · 5-min · day & night', group: 'Rapid scan · 5-min' },
  { id: 'msg_rss:rgb_microphysics_nrt', label: 'Day microphysics', note: 'Rapid scan · 5-min · convective clouds', group: 'Rapid scan · 5-min' },
  { id: 'msg_rss:rgb_natural_nrt', label: 'Natural colour', note: 'Rapid scan · 5-min · daylight only', group: 'Rapid scan · 5-min' },
  { id: 'msg_rss:rgb_naturalenhncd_nrt', label: 'Natural colour enhanced', note: 'Rapid scan · 5-min · daylight only', group: 'Rapid scan · 5-min' },
  // Hazard layers are sparse, mostly-transparent overlays: they need an alpha
  // channel, so they always render as PNG even when the JPEG toggle is on
  // (JPEG would composite the empty areas onto white and read as a blank frame).
  { id: 'mtg_fd:frp', label: 'Fire radiative power', note: 'Detected fire hotspots · overlay', group: 'Hazards', overlay: true },
  { id: 'mtg_fd:li_afa', label: 'Lightning', note: 'Accumulated flash area · 5-min · overlay', group: 'Hazards', overlay: true },
  { id: 'none', label: 'No clouds', note: '', group: 'Cloud imagery' },
]

// CLOUD_LAYERS grouped for rendering, preserving first-appearance order. The
// "none" option is rendered separately (it is not a real imagery layer).
export const CLOUD_GROUPS = (() => {
  const groups = []
  for (const layer of CLOUD_LAYERS) {
    if (layer.id === 'none') continue
    let group = groups.find((item) => item.name === layer.group)
    if (!group) {
      group = { name: layer.group, layers: [] }
      groups.push(group)
    }
    group.layers.push(layer)
  }
  return groups
})()

// Native pixel grid over the France bbox for the RGB composites that carry more
// detail than the selector tiers capture. Cloud Phase is documented 0.5 km;
// True Colour and Cloud Type measurably gain detail past 1600 px too. Fog is
// IR-based and saturates at the selector size, so it is deliberately absent.
export const RGB_NATIVE_SIZE = {
  'mtg_fd:rgb_cloudphase': { width: 2320, height: 2210 },
  'mtg_fd:rgb_truecolour': { width: 2320, height: 2210 },
  'mtg_fd:rgb_cloudtype': { width: 2320, height: 2210 },
}

export const PRECIP_LAYER = 'mtg_fd:h40b'
export const PRECIP_STYLE = 'mtg_fd:mtg_h40b_default'
// Precipitation intensity scale, extracted from the WMS legend graphic: the
// discrete colour blocks (start%, end%, colour) and the tick values at the
// block boundaries. Rendered as HTML so the labels stay light and legible on
// the dark UI — the server-rendered legend image uses black text.
export const PRECIP_LEGEND = {
  unit: 'mm / hr',
  stops: [
    [0, 3.8, 'rgb(204,255,204)'],
    [3.8, 7.7, 'rgb(153,229,153)'],
    [7.7, 13.6, 'rgb(102,204,102)'],
    [13.6, 19.5, 'rgb(51,178,51)'],
    [19.5, 28.9, 'rgb(51,153,204)'],
    [28.9, 38.7, 'rgb(51,102,255)'],
    [38.7, 48.1, 'rgb(0,0,255)'],
    [48.1, 57.9, 'rgb(102,0,204)'],
    [57.9, 77.1, 'rgb(153,51,204)'],
    [77.1, 96.3, 'rgb(204,0,153)'],
    [96.3, 100, 'rgb(127,0,127)'],
  ],
  ticks: [
    [0, '0'],
    [7.7, '4'],
    [19.5, '10'],
    [38.7, '20'],
    [57.9, '30'],
    [77.1, '40'],
    [96.3, '50+'],
  ],
}
export const MOTION_LAYER = 'mtg_fd:ir105_hrfi' // IR brightness temperature: clouds stand out from terrain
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



// GeoWebCache (GWC) WMTS endpoint. It serves pre-rendered 256×256 tiles on a
// global-geographic grid and — unlike the WMS GetMap endpoint — is not subject
// to the per-minute rate limit. Tiles are fetched with plain fetch() so the
// browser HTTP cache does the caching (the server sends
// `cache-control: max-age=604800`); they deliberately bypass the app's
// Cache-API image cache used for full frames.
export const GWC_WMTS = 'https://view.eumetsat.int/geoserver/gwc/service/wmts'
export const TILE_SIZE = 256

// Global-geographic grid: at zoom z the world is 2^(z+1) columns × 2^z rows of
// TILE_SIZE px, each tile spanning 180/2^z degrees in both lon and lat.
// Column = floor((lon+180)/deg), row = floor((90-lat)/deg).
export function tileDegrees(zoom) {
  return 180 / 2 ** zoom
}

// Pick the zoom whose tiles resolve at least `width` px across the bbox's
// longitude span, so the stitched mosaic is never upscaled past the tier.
export function tileZoomForWidth(width, bbox = BBOX) {
  const pxPerZoomUnit = ((bbox[2] - bbox[0]) * TILE_SIZE) / 180
  const zoom = Math.round(Math.log2(width / pxPerZoomUnit))
  return Math.min(7, Math.max(4, zoom))
}

// The inclusive row/col range of tiles intersecting a [west,south,east,north] bbox.
export function tileGridForBBox(bbox, zoom) {
  const deg = tileDegrees(zoom)
  const clamp = (value, lo, hi) => Math.min(hi, Math.max(lo, value))
  return {
    zoom,
    deg,
    col0: clamp(Math.floor((bbox[0] + 180) / deg), 0, 2 ** (zoom + 1) - 1),
    col1: clamp(Math.floor((bbox[2] + 180) / deg), 0, 2 ** (zoom + 1) - 1),
    row0: clamp(Math.floor((90 - bbox[3]) / deg), 0, 2 ** zoom - 1),
    row1: clamp(Math.floor((90 - bbox[1]) / deg), 0, 2 ** zoom - 1),
  }
}

export function getTileUrl(layer, time, zoom, row, col) {
  const params = new URLSearchParams({
    service: 'WMTS',
    version: '1.0.0',
    request: 'GetTile',
    layer,
    style: '',
    tilematrixset: 'EPSG:4326',
    tilematrix: `EPSG:4326:${zoom}`,
    tilerow: String(row),
    tilecol: String(col),
    format: 'image/png',
  })
  if (time) params.set('time', time instanceof Date ? time.toISOString() : String(time))
  return `${GWC_WMTS}?${params.toString()}`
}

// Each layer's `default` time is the most recently ingested frame and its
// Dimension extent ("start/end/period") says how far back frames exist. We
// need both to build a timeline that never offers a frame the server cannot
// serve, and to notice when a newer frame has been ingested.
const LAYER_TIMES_KEY = 'aerial:layer-times'
const LATEST_TTL = 5 * 60 * 1000
let capabilitiesPromise = null

// Every layer the timeline can request, so we can clamp to the shared window.
const TRACKED_LAYERS = [
  PRECIP_LAYER,
  MOTION_LAYER,
  RAW_LAYER,
  ...CLOUD_LAYERS.map((layer) => layer.id).filter((id) => id !== 'none' && id !== 'raw_vis06'),
]

function parseTime(value) {
  if (!value) return null
  const time = new Date(value)
  return Number.isNaN(time.getTime()) ? null : time
}

function cachedLayerTimes() {
  try {
    const value = JSON.parse(localStorage.getItem(LAYER_TIMES_KEY))
    if (!value?.fetchedAt || Date.now() - value.fetchedAt >= LATEST_TTL || !value.times) return null
    const times = {}
    for (const [name, entry] of Object.entries(value.times)) {
      const latest = parseTime(entry.latest)
      const earliest = parseTime(entry.earliest)
      if (latest && earliest) times[name] = { latest, earliest }
    }
    return Object.keys(times).length ? times : null
  } catch {
    // ignore malformed storage
  }
  return null
}

async function readLayerTimes() {
  const url = `${WMS}?service=WMS&version=1.3.0&request=GetCapabilities`
  const response = await fetch(url)
  if (!response.ok) throw new Error(`Capabilities request failed: ${response.status}`)

  const doc = new DOMParser().parseFromString(await response.text(), 'text/xml')
  const layerNodes = [...doc.getElementsByTagName('Layer')]
  const times = {}
  for (const name of TRACKED_LAYERS) {
    const node = layerNodes.find((candidate) => {
      const nameNode = [...candidate.children].find((c) => c.tagName === 'Name')
      return nameNode && nameNode.textContent?.trim() === name
    })
    if (!node) continue
    const dimension = [...node.children].find(
      (c) => c.tagName === 'Dimension' && c.getAttribute('name') === 'time',
    )
    if (!dimension) continue
    const [startText, endText] = (dimension.textContent || '').trim().split('/')
    const latest = parseTime(dimension.getAttribute('default') || endText)
    const earliest = parseTime(startText)
    if (latest) times[name] = { latest, earliest: earliest || latest }
  }
  if (!times[PRECIP_LAYER]) throw new Error(`No time dimension found for ${PRECIP_LAYER}`)

  try {
    localStorage.setItem(LAYER_TIMES_KEY, JSON.stringify({
      fetchedAt: Date.now(),
      times: Object.fromEntries(
        Object.entries(times).map(([name, entry]) => [name, {
          latest: entry.latest.toISOString(),
          earliest: entry.earliest.toISOString(),
        }]),
      ),
    }))
  } catch {
    // storage disabled — one capabilities request per reload is acceptable
  }
  return times
}

// Returns { [layer]: { latest: Date, earliest: Date } }. `force` bypasses the
// short-lived localStorage cache so a periodic refresh always hits the network.
export function fetchLayerTimes({ force = false } = {}) {
  if (!force) {
    const cached = cachedLayerTimes()
    if (cached) return Promise.resolve(cached)
    if (capabilitiesPromise) return capabilitiesPromise
  }
  const promise = readLayerTimes()
  capabilitiesPromise = promise
  // A failed fetch must not poison later retries.
  promise.catch(() => {
    if (capabilitiesPromise === promise) capabilitiesPromise = null
  })
  return promise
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
