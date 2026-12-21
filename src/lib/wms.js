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
  // CRS:84 is lon/lat axis order, so the bbox is [west, south, east, north].
  // Callers can pass a custom bbox (the current world view) instead of France.
  const bbox = extra.bbox || BBOX
  const params = new URLSearchParams({
    service: 'WMS',
    version: '1.3.0',
    request: 'GetMap',
    layers,
    styles: extra.styles || '',
    crs: 'CRS:84',
    bbox: bbox.join(','),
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

// View zoom bounds. The grid serves tiles from z=0 (whole world in 2 tiles) up
// past z=12; z=8 already resolves ~360 px/deg, far beyond the ~1-2 km FCI
// sampling, so we stop there.
export const MIN_ZOOM = 0
export const MAX_ZOOM = 8

// Isotropic equirectangular projection: equal pixels per degree of longitude and
// latitude at every zoom, so square tiles and the satellite imagery are never
// stretched. px/deg = 2^z * TILE_SIZE / 180.
export function pxPerDeg(zoom) {
  return (2 ** zoom * TILE_SIZE) / 180
}

// World size in px at a zoom: 360° of longitude × 180° of latitude.
export function worldSize(zoom) {
  const ppd = pxPerDeg(zoom)
  return { width: 360 * ppd, height: 180 * ppd }
}

// Wrap a longitude into [-180, 180).
export function normalizeLon(lon) {
  return ((((lon + 180) % 360) + 360) % 360) - 180
}

// Geographic centre of the France bbox — the default view target.
export const FRANCE_CENTER = {
  lon: (BBOX[0] + BBOX[2]) / 2,
  lat: (BBOX[1] + BBOX[3]) / 2,
}

// The zoom at which `bbox` just fits a viewport of the given pixel size.
export function fitZoom(bbox, viewport) {
  if (!viewport || !viewport.width || !viewport.height) return MIN_ZOOM
  const ppd = Math.min(
    viewport.width / (bbox[2] - bbox[0]),
    viewport.height / (bbox[3] - bbox[1]),
  )
  const zoom = Math.log2((ppd * 180) / TILE_SIZE)
  return Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, zoom))
}

// The lon/lat window currently visible, as [west, south, east, north]. Latitude is
// clamped to the globe; longitude is left un-wrapped so callers can see across the
// antimeridian (tiles wrap, the projection does not need to).
export function viewBBox(view, viewport) {
  const ppd = pxPerDeg(view.zoom)
  const halfW = viewport.width / 2 / ppd
  const halfH = viewport.height / 2 / ppd
  const clampLat = (value) => Math.min(90, Math.max(-90, value))
  return [
    view.lon - halfW,
    clampLat(view.lat - halfH),
    view.lon + halfW,
    clampLat(view.lat + halfH),
  ]
}

// The inclusive row/col range of tiles intersecting a [west,south,east,north] bbox
// at a zoom. Columns are NOT wrapped (they may run past the grid edges); rows are
// clamped to the globe. `margin` grows the range by that many tiles on each side so
// small pans do not need an immediate refetch.
export function tileRangeForBBox(bbox, zoom, margin = 0) {
  const deg = tileDegrees(zoom)
  const cols = 2 ** (zoom + 1)
  const rows = 2 ** zoom
  const clampRow = (value) => Math.min(rows - 1, Math.max(0, value))
  return {
    deg,
    cols,
    rows,
    col0: Math.floor((bbox[0] + 180) / deg) - margin,
    col1: Math.floor((bbox[2] + 180) / deg) + margin,
    row0: clampRow(Math.floor((90 - bbox[3]) / deg) - margin),
    row1: clampRow(Math.floor((90 - bbox[1]) / deg) + margin),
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

// GWC's multidimensional DescribeDomains reports the time range a layer actually
// serves. Unlike the WMS GetCapabilities `default` — which lags ingestion by
// ~30 min — this tracks the tile cache and stays much closer to the present,
// though for some layers it can still trail the true latest frame by one step.
async function fetchGwcDomain(layer) {
  try {
    const url = `${GWC_WMTS}?service=WMTS&version=1.0.0&request=DescribeDomains&layer=${encodeURIComponent(layer)}`
    const response = await fetch(url)
    if (!response.ok) return null
    const text = await response.text()
    const blocks = text.match(/<DimensionDomain>[\s\S]*?<\/DimensionDomain>/g) || []
    for (const block of blocks) {
      if (!/Identifier>\s*time\s*</.test(block)) continue
      const domain = block.match(/<Domain>([\s\S]*?)<\/Domain>/)
      if (!domain) continue
      const stamps = domain[1].match(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z/g) || []
      if (!stamps.length) continue
      return { earliest: parseTime(stamps[0]), latest: parseTime(stamps[stamps.length - 1]) }
    }
    return null
  } catch {
    return null
  }
}

// Fetches the time domain for every tracked layer in parallel; GWC is not
// rate-limited, so the fan-out is cheap. Layers that fail are simply omitted.
async function fetchGwcLatestTimes(layers) {
  const results = await Promise.all(layers.map((layer) => fetchGwcDomain(layer)))
  const times = {}
  results.forEach((entry, index) => {
    if (entry?.latest) times[layers[index]] = entry
  })
  return times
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

  // The WMS `default` lags ingestion by ~30 min; GWC's DescribeDomains tracks the
  // tile cache and is much fresher. Take the newer latest per layer, but keep the
  // WMS extent for `earliest` — GWC only knows about tiles it has cached, so its
  // start can be far more recent than the archive the WMS can actually serve.
  const gwcTimes = await fetchGwcLatestTimes(TRACKED_LAYERS)
  for (const name of TRACKED_LAYERS) {
    const gwc = gwcTimes[name]
    if (!gwc?.latest) continue
    const current = times[name]
    const latest = !current?.latest || gwc.latest > current.latest ? gwc.latest : current.latest
    times[name] = { latest, earliest: current?.earliest || gwc.earliest || latest }
  }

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
