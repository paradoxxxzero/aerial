import { useEffect, useRef, useState } from 'react'
import {
  BBOX,
  CLOUD_GROUPS,
  CLOUD_LAYERS,
  DEFAULT_RESOLUTION,
  FRANCE_CENTER,
  MAX_ZOOM,
  MIN_ZOOM,
  MOTION_LAYER,
  PRECIP_LAYER,
  PRECIP_LEGEND,
  PRECIP_STYLE,
  PREVIEW_SIZE,
  RAW_LAYER,
  RAW_SIZE,
  RESOLUTIONS,
  STEP_MS,
  TILE_SIZE,
  fetchLayerTimes,
  fitZoom,
  formatTime,
  getMapUrl,
  getTileUrl,
  normalizeLon,
  pxPerDeg,
  tileDegrees,
  tileRangeForBBox,
  viewBBox,
} from './lib/wms.js'
import { clearImageCache, getCacheStats, loadBytes, loadImage } from './lib/imageCache.js'

const MAX_BACK = 72 // 12 hours at 10-minute steps; clamped to the layers' actual extent
const MAX_FUTURE = 6 // 1 hour ahead
const BORDERS_LAYER = 'backgrounds:ne_boundary_lines_land'

// A frame with no usable data comes back either as a flat near-white field
// (JPEG night / ingestion gap), a flat near-black opaque field (PNG night for
// optical layers), or — for layers that are not sparse overlays — essentially
// transparent. Detect all three so we can skip drawing and fall back to
// infrared instead of showing a white/black field or an empty backdrop.
let blankProbe = null
function isBlankImage(bitmap, isOverlay = false) {
  if (!bitmap || typeof OffscreenCanvas === 'undefined') return false
  if (!blankProbe) blankProbe = new OffscreenCanvas(64, 64)
  const ctx = blankProbe.getContext('2d', { willReadFrequently: true })
  ctx.clearRect(0, 0, 64, 64)
  ctx.drawImage(bitmap, 0, 0, 64, 64)
  const { data } = ctx.getImageData(0, 0, 64, 64)
  const total = 64 * 64
  let opaque = 0
  let lumSum = 0
  let lumSqSum = 0
  const lums = []
  for (let i = 0; i < data.length; i += 4) {
    if (data[i + 3] > 200) {
      opaque++
      const lum = 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2]
      lumSum += lum
      lumSqSum += lum * lum
      if (lum > 245) lums.push(lum)
    }
  }
  // Mostly-opaque near-white AND internally flat => a blank frame, not cloud.
  if (lums.length >= 0.6 * total) {
    const mean = lums.reduce((sum, v) => sum + v, 0) / lums.length
    const variance = lums.reduce((sum, v) => sum + (v - mean) * (v - mean), 0) / lums.length
    if (Math.sqrt(variance) < 8) return true
  }
  // Flat near-black opaque => night for optical layers: GWC serves opaque black
  // tiles (not transparent ones) for some layers at night, so the black sheet
  // must not be drawn over the map.
  if (opaque > 0.95 * total) {
    const mean = lumSum / opaque
    const variance = Math.max(0, lumSqSum / opaque - mean * mean)
    if (mean < 12 && Math.sqrt(variance) < 8) return true
  }
  // Essentially transparent => no imagery (night for daylight-only layers).
  // Sparse overlays (fire, lightning) are legitimately mostly transparent.
  if (!isOverlay && opaque < 0.05 * total) return true
  return false
}

function useImage(url) {
  const [state, setState] = useState({ image: null, error: null })
  const imageRef = useRef(null)
  useEffect(() => {
    let alive = true
    setState({ image: null, error: null })
    if (!url) return () => { alive = false }
    loadImage(url)
      .then((image) => {
        if (!alive) return
        // The previous bitmap is no longer drawn by any effect; release its
        // memory. Never close in the stale branch — inflight dedup can hand
        // the same bitmap to a re-run effect (StrictMode).
        if (imageRef.current && imageRef.current !== image) imageRef.current.close?.()
        imageRef.current = image
        setState({ image, error: null })
      })
      .catch((error) => alive && setState({ image: null, error: error.message }))
    return () => { alive = false }
  }, [url])
  return state
}

function useRawImage(url, workerRef, requestIdRef) {
  const [state, setState] = useState({ image: null, error: null, pending: false })
  const imageRef = useRef(null)
  useEffect(() => {
    let alive = true
    let onMessage = null
    setState({ image: null, error: null, pending: Boolean(url) })
    if (!url) return () => { alive = false }

    loadBytes(url).then((buffer) => {
      const worker = workerRef.current
      if (!alive || !worker) return
      const id = ++requestIdRef.current
      onMessage = (event) => {
        if (event.data.id !== id) return
        worker.removeEventListener('message', onMessage)
        if (!alive) return
        if (event.data.error) {
          setState({ image: null, error: event.data.error, pending: false })
        } else {
          if (imageRef.current && imageRef.current !== event.data.bitmap) imageRef.current.close?.()
          imageRef.current = event.data.bitmap
          setState({ image: event.data.bitmap, error: null, pending: false })
        }
      }
      worker.addEventListener('message', onMessage)
      worker.postMessage({ id, buffer }, [buffer])
    }).catch((error) => {
      if (alive) setState({ image: null, error: error.message, pending: false })
    })

    return () => {
      alive = false
      // Detach even if the worker never answers, otherwise switching away
      // from the raw layer leaks one listener per switch.
      if (onMessage && workerRef.current) workerRef.current.removeEventListener('message', onMessage)
    }
  }, [url, workerRef, requestIdRef])
  return state
}
// Fetches the GWC WMTS tiles covering the current world view and keeps them in a
// Map keyed by "row:col" (col unwrapped, so the antimeridian wraps seamlessly).
// Tiles go through plain fetch() — the browser HTTP cache stores them (the server
// sends max-age=604800) — deliberately bypassing the Cache-API image cache. A tile
// that fails to load leaves a gap instead of failing the whole layer. `loading`
// and `allNoData` are derived during render so they always reflect the tiles that
// are actually present for the visible range.
function useTileLayer(layer, timeMs, view, viewport, enabled, isOverlay = false) {
  const tilesRef = useRef(new Map())
  // Previous fetch key's tiles ({ zoom, tiles }), kept on screen (scaled) while
  // the new zoom/time tiles load so the map never goes blank mid-interaction.
  const staleRef = useRef(null)
  const prevTileZoomRef = useRef(0)
  // True once the current tile set has fully loaded: only a complete set is
  // worth keeping as the stale image across further zoom changes.
  const completeRef = useRef(false)
  const [version, setVersion] = useState(0)
  const rafRef = useRef(0)
  const mountedRef = useRef(true)
  const fetchKeyRef = useRef('')

  const tileZoom = enabled && layer
    ? Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, Math.round(view.zoom)))
    : MIN_ZOOM

  function scheduleFlush() {
    if (rafRef.current) return
    rafRef.current = requestAnimationFrame(() => {
      rafRef.current = 0
      if (mountedRef.current) setVersion((value) => value + 1)
    })
  }

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      if (rafRef.current) cancelAnimationFrame(rafRef.current)
      for (const { bitmap } of tilesRef.current.values()) bitmap?.close?.()
      tilesRef.current.clear()
      if (staleRef.current) {
        for (const { bitmap } of staleRef.current.tiles.values()) bitmap?.close?.()
        staleRef.current = null
      }
    }
  }, [])

  useEffect(() => {
    if (!enabled || !layer || !viewport.width || !viewport.height) return
    const key = `${layer}|${timeMs ?? ''}|${tileZoom}`
    if (fetchKeyRef.current !== key) {
      // Layer, time or tile zoom changed: every cached tile is stale. Keep the
      // previous tiles on screen (drawn at their own geometry, scaled) until the
      // new ones are ready — unless the layer itself changed, in which case the
      // old imagery would be misleading.
      if (staleRef.current) {
        for (const { bitmap } of staleRef.current.tiles.values()) bitmap?.close?.()
        staleRef.current = null
      }
      if (fetchKeyRef.current.split('|')[0] === layer) {
        if (!staleRef.current || completeRef.current) {
          // Hand the current set over to the stale set so it stays on screen
          // (scaled) until the new zoom/time tiles are ready. A complete set
          // always replaces the stale one; a partial set is kept only when
          // there is nothing better, so the map never blanks on a zoom.
          staleRef.current = { zoom: prevTileZoomRef.current, tiles: tilesRef.current }
        } else {
          // An older stale set is still on screen: drop the partial new one.
          for (const { bitmap } of tilesRef.current.values()) bitmap?.close?.()
          tilesRef.current.clear()
        }
      } else {
        for (const { bitmap } of tilesRef.current.values()) bitmap?.close?.()
        tilesRef.current.clear()
      }
      completeRef.current = false
      tilesRef.current = new Map()
      fetchKeyRef.current = key
      scheduleFlush()
    }
    prevTileZoomRef.current = tileZoom
    const range = tileRangeForBBox(viewBBox(view, viewport), tileZoom, 1)
    // Evict tiles that fell outside the (margin-expanded) visible range.
    for (const [tileKey, { bitmap }] of tilesRef.current) {
      const [row, col] = tileKey.split(':').map(Number)
      if (row < range.row0 || row > range.row1 || col < range.col0 || col > range.col1) {
        bitmap?.close?.()
        tilesRef.current.delete(tileKey)
        scheduleFlush()
      }
    }
    // Same for the stale set, at its own zoom geometry.
    const stale = staleRef.current
    if (stale) {
      const srange = tileRangeForBBox(viewBBox(view, viewport), stale.zoom, 1)
      for (const [tileKey, { bitmap }] of stale.tiles) {
        const [row, col] = tileKey.split(':').map(Number)
        if (row < srange.row0 || row > srange.row1 || col < srange.col0 || col > srange.col1) {
          bitmap?.close?.()
          stale.tiles.delete(tileKey)
          scheduleFlush()
        }
      }
      if (!stale.tiles.size) {
        staleRef.current = null
        scheduleFlush()
      }
    }
    for (let row = range.row0; row <= range.row1; row++) {
      for (let col = range.col0; col <= range.col1; col++) {
        const tileKey = `${row}:${col}`
        if (tilesRef.current.has(tileKey)) continue
        // Wrap the column for the request; the key keeps the unwrapped column so
        // the tile is drawn at the correct position across the antimeridian.
        const urlCol = ((col % range.cols) + range.cols) % range.cols
        const url = getTileUrl(layer, timeMs ? new Date(timeMs) : null, tileZoom, row, urlCol)
        fetch(url)
          .then((response) => {
            if (!response.ok) throw new Error(`Tile ${response.status}`)
            return response.blob()
          })
          .then((blob) => createImageBitmap(blob))
          .then((bitmap) => {
            if (!mountedRef.current) {
              bitmap.close?.()
              return
            }
            tilesRef.current.set(tileKey, { bitmap, noData: isBlankImage(bitmap, isOverlay) })
            scheduleFlush()
          })
          .catch(() => {
            // Record the failure so the derived `loading` resolves instead of
            // waiting forever on a tile that will never arrive (e.g. 404 outside
            // the satellite disk). Not retried within the same layer/time/zoom.
            if (!mountedRef.current) return
            tilesRef.current.set(tileKey, { bitmap: null, noData: true })
            scheduleFlush()
          })
      }
    }
  }, [layer, timeMs, tileZoom, view.lon, view.lat, viewport.width, viewport.height, enabled])

  // Derive loading / all-no-data from the tiles actually present for the visible
  // range (no margin: the visible area is what must be ready).
  let loading = false
  let allNoData = false
  let outOfCoverage = false
  if (enabled && layer && viewport.width && viewport.height) {
    const range = tileRangeForBBox(viewBBox(view, viewport), tileZoom, 0)
    let present = 0
    let loaded = 0
    let blank = 0
    for (let row = range.row0; row <= range.row1; row++) {
      for (let col = range.col0; col <= range.col1; col++) {
        const tile = tilesRef.current.get(`${row}:${col}`)
        if (!tile) {
          loading = true
          continue
        }
        present++
        if (tile.bitmap) {
          loaded++
          if (tile.noData) blank++
        }
      }
    }
    // Only tiles that actually loaded can prove "no data": a tile that failed
    // (404 outside the satellite disk) means there is no coverage at all, and
    // falling back to infrared would not help either.
    allNoData = loaded > 0 && blank === loaded
    outOfCoverage = present > 0 && loaded === 0
  }

  // Once the new tiles are ready the stale set has served its purpose: drop it.
  // Safe to close here because the redraw effect reads the refs live (it runs
  // after this effect in the same commit).
  useEffect(() => {
    if (loading) return
    completeRef.current = true
    if (!staleRef.current) return
    for (const { bitmap } of staleRef.current.tiles.values()) bitmap?.close?.()
    staleRef.current = null
    setVersion((value) => value + 1)
  }, [loading])

  // Refs, not snapshots: the redraw effect must read the live maps at run time,
  // after every effect of the commit has had a chance to swap them.
  return { tiles: tilesRef, stale: staleRef, version, loading, allNoData, outOfCoverage }
}

// Isotropic equirectangular projection helpers. Equal pixels per degree of
// longitude and latitude, so square GWC tiles and the satellite imagery are never
// stretched. `view.lon` is kept un-wrapped while interacting; only display values
// are normalised.
function projectPoint(lon, lat, view, viewport) {
  const ppd = pxPerDeg(view.zoom)
  return {
    left: viewport.width / 2 + normalizeLon(lon - view.lon) * ppd,
    top: viewport.height / 2 + (view.lat - lat) * ppd,
  }
}

function drawImageAtBBox(ctx, image, bbox, view, viewport, dx, dy, alpha) {
  const ppd = pxPerDeg(view.zoom)
  const x0 = viewport.width / 2 + (bbox[0] - view.lon) * ppd + dx
  const y0 = viewport.height / 2 + (view.lat - bbox[3]) * ppd + dy
  const x1 = viewport.width / 2 + (bbox[2] - view.lon) * ppd + dx
  const y1 = viewport.height / 2 + (view.lat - bbox[1]) * ppd + dy
  ctx.save()
  ctx.globalAlpha = alpha
  ctx.drawImage(image, x0, y0, x1 - x0, y1 - y0)
  ctx.restore()
}

// Tiles are composited onto an offscreen canvas at integer tile positions and
// then drawn once with the fractional view transform. Drawing each tile
// straight to the main canvas leaves hairline seams where fractional
// destination edges meet (and a source margin does not help: the spec clips
// out-of-bounds source rects proportionally instead of extending them).
const compositeCache = new Map()

function compositeTiles(ctx, tiles, tileZoom, view, viewport, dx, dy, alpha, cacheKey, skipBlank) {
  if (!tiles || !tiles.size) return
  const ppd = pxPerDeg(view.zoom)
  const deg = tileDegrees(tileZoom)
  const size = TILE_SIZE * 2 ** (view.zoom - tileZoom)
  const range = tileRangeForBBox(viewBBox(view, viewport), tileZoom, 0)
  const cols = range.col1 - range.col0 + 1
  const rows = range.row1 - range.row0 + 1
  if (cols <= 0 || rows <= 0) return
  let composite = compositeCache.get(cacheKey)
  if (!composite) {
    const canvas = document.createElement('canvas')
    composite = { canvas, ctx: canvas.getContext('2d') }
    compositeCache.set(cacheKey, composite)
  }
  const { canvas, ctx: cctx } = composite
  if (canvas.width !== cols * TILE_SIZE || canvas.height !== rows * TILE_SIZE) {
    canvas.width = cols * TILE_SIZE
    canvas.height = rows * TILE_SIZE
  }
  cctx.clearRect(0, 0, canvas.width, canvas.height)
  let drawn = 0
  for (const [tileKey, { bitmap, noData }] of tiles) {
    // Blank tiles (night, gaps) carry no imagery: drawing them would only
    // cover the stale set or the backdrop with a useless sheet. Only the cloud
    // layer skips them — borders and rain are legitimately mostly transparent.
    if (!bitmap || (skipBlank && noData)) continue
    const [row, col] = tileKey.split(':').map(Number)
    if (row < range.row0 || row > range.row1 || col < range.col0 || col > range.col1) continue
    cctx.drawImage(bitmap, (col - range.col0) * TILE_SIZE, (row - range.row0) * TILE_SIZE)
    drawn++
  }
  const x0 = viewport.width / 2 + (-180 + range.col0 * deg - view.lon) * ppd + dx
  const y0 = viewport.height / 2 + (view.lat - (90 - range.row0 * deg)) * ppd + dy
  ctx.save()
  ctx.globalAlpha = alpha
  ctx.drawImage(canvas, 0, 0, canvas.width, canvas.height, x0, y0, cols * size, rows * size)
  ctx.restore()
  return drawn > 0
}

function drawTiles(ctx, tiles, stale, loading, view, viewport, dx, dy, alpha, key, skipBlank) {
  const tileZoom = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, Math.round(view.zoom)))
  // While the new set is still loading, keep the previous one on screen alone:
  // mixing the two would double-blend overlays and ghost the borders. Once the
  // new set is complete the stale one is dropped by the hook. A stale set with
  // nothing drawable (night blanks) falls through to the partial new set.
  if (stale && stale.tiles.size && loading) {
    if (compositeTiles(ctx, stale.tiles, stale.zoom, view, viewport, dx, dy, alpha, `${key}:stale`, skipBlank)) return
  }
  compositeTiles(ctx, tiles, tileZoom, view, viewport, dx, dy, alpha, key, skipBlank)
}

export default function App() {
  const canvasRef = useRef(null)
  const frameRef = useRef(null)
  const workerRef = useRef(null)
  const motionWorkerRef = useRef(null)
  const rawRequestIdRef = useRef(0)
  const motionRequestIdRef = useRef(0)
  const pointersRef = useRef(new Map())
  const gestureRef = useRef(null)
  const lastTapRef = useRef({ time: 0, x: 0, y: 0 })
  const tapGuardRef = useRef({ multi: false, moved: false, distance: 0 })
  const zoomAtRef = useRef(() => {})
  const viewRef = useRef(null)
  const viewportRef = useRef({ width: 0, height: 0 })
  const userMovedRef = useRef(false)
  const [layerTimes, setLayerTimes] = useState(null)
  const [retryCount, setRetryCount] = useState(0)
  const [bootError, setBootError] = useState('')
  const [offset, setOffset] = useState(0)
  const [future, setFuture] = useState(0)
  const [playing, setPlaying] = useState(false)
  const [cloud, setCloud] = useState(() => {
    const hour = new Date().getUTCHours()
    return hour >= 7 && hour <= 17 ? 'mtg_fd:rgb_truecolour' : 'mtg_fd:rgb_cloudtype'
  })
  const [precipOn, setPrecipOn] = useState(true)
  const [cloudOpacity, setCloudOpacity] = useState(0.85)
  const [precipOpacity, setPrecipOpacity] = useState(0.7)
  const [location, setLocation] = useState(null)
  const [crosshair, setCrosshair] = useState(false)
  const [geoError, setGeoError] = useState('')
  const [cursor, setCursor] = useState(null)
  const [motion, setMotion] = useState(null)
  const [resolutionId, setResolutionId] = useState(() => {
    try {
      return localStorage.getItem('aerial:resolution') || DEFAULT_RESOLUTION
    } catch {
      return DEFAULT_RESOLUTION
    }
  })
  const [format, setFormat] = useState(() => {
    try {
      return localStorage.getItem('aerial:image-format') === 'jpeg' ? 'jpeg' : 'png'
    } catch {
      return 'png'
    }
  })
  // Tiled mode renders cloud, precipitation and borders from GWC WMTS tiles on a
  // real slippy-map world view instead of one big WMS frame. Persisted like the
  // other prefs.
  const [tiled, setTiled] = useState(() => {
    try {
      return localStorage.getItem('aerial:tiled') === '1'
    } catch {
      return false
    }
  })
  const [cacheStats, setCacheStats] = useState(() => getCacheStats())
  const [viewport, setViewport] = useState({ width: 0, height: 0 })
  // World view: centre lon/lat (lon kept un-wrapped while panning) + zoom.
  const [view, setView] = useState({ lon: FRANCE_CENTER.lon, lat: FRANCE_CENTER.lat, zoom: 5 })
  // Geographic window the WMS frames in full mode were fetched for. Panning does
  // not change it (no request per pan); the "Load frame" button re-snapshots it.
  const [frameBBox, setFrameBBox] = useState(null)
  // Latched infrared fallback for tile mode (set when every cloud tile is empty).
  const [tileIrFallback, setTileIrFallback] = useState(false)

  viewRef.current = view
  viewportRef.current = viewport

  const resolution = RESOLUTIONS.find((item) => item.id === resolutionId) || RESOLUTIONS[1]
  const { width, height } = resolution
  const mapSize = { width, height }
  // JPEG is ~3x smaller and faster to stream than PNG for the opaque satellite
  // background; PNG stays the default (lossless, and required for the overlays).
  const wmsFormat = format === 'jpeg' ? 'image/jpeg' : 'image/png'
  // Hazard overlays (fire, lightning) are sparse and mostly transparent, so they
  // need an alpha channel: always render them as PNG, even when JPEG is selected.
  const cloudDef = CLOUD_LAYERS.find((layer) => layer.id === cloud)
  const bgFormat = cloudDef?.overlay ? 'image/png' : wmsFormat
  const bgTransparent = cloudDef?.overlay ? true : format !== 'jpeg'

  useEffect(() => {
    let alive = true
    setBootError('')
    fetchLayerTimes()
      .then((times) => alive && setLayerTimes(times))
      .catch((error) => alive && setBootError(error.message))
    return () => { alive = false }
  }, [retryCount])

  // Keep "now" honest: re-check capabilities every 5 minutes so a newly
  // ingested frame extends the timeline without a reload.
  useEffect(() => {
    const id = setInterval(() => {
      fetchLayerTimes({ force: true })
        .then(setLayerTimes)
        .catch(() => {}) // transient failure — keep the previous values
    }, 5 * 60 * 1000)
    return () => clearInterval(id)
  }, [])

  useEffect(() => {
    try {
      localStorage.setItem('aerial:resolution', resolutionId)
    } catch {
      // ignore
    }
  }, [resolutionId])

  useEffect(() => {
    try {
      localStorage.setItem('aerial:image-format', format)
    } catch {
      // ignore
    }
  }, [format])

  useEffect(() => {
    try {
      localStorage.setItem('aerial:tiled', tiled ? '1' : '0')
    } catch {
      // ignore
    }
  }, [tiled])

  useEffect(() => {
    const worker = new Worker(new URL('./lib/geotiff.worker.js', import.meta.url), { type: 'module' })
    workerRef.current = worker
    return () => {
      worker.terminate()
      workerRef.current = null
    }
  }, [])

  useEffect(() => {
    const worker = new Worker(new URL('./lib/motion.worker.js', import.meta.url), { type: 'module' })
    motionWorkerRef.current = worker
    return () => {
      worker.terminate()
      motionWorkerRef.current = null
    }
  }, [])

  useEffect(() => {
    const element = frameRef.current
    if (!element) return undefined
    const observer = new ResizeObserver(([entry]) => {
      const { width: w, height: h } = entry.contentRect
      setViewport({ width: w, height: h })
    })
    observer.observe(element)
    return () => observer.disconnect()
  }, [])

  useEffect(() => {
    const element = frameRef.current
    if (!element) return undefined
    const onWheel = (event) => {
      event.preventDefault()
      const rect = element.getBoundingClientRect()
      zoomAtRef.current(event.clientX - rect.left, event.clientY - rect.top, Math.exp(-event.deltaY * 0.0015))
    }
    element.addEventListener('wheel', onWheel, { passive: false })
    return () => element.removeEventListener('wheel', onWheel)
  }, [])

  // Centre on France at the zoom that fits it. The first ResizeObserver fires can
  // catch an intermediate layout, so keep re-fitting until the user pans or zooms.
  useEffect(() => {
    if (userMovedRef.current || !viewport.width || !viewport.height) return
    const fit = { lon: FRANCE_CENTER.lon, lat: FRANCE_CENTER.lat, zoom: fitZoom(BBOX, viewport) }
    viewRef.current = fit
    setView(fit)
    setFrameBBox((current) => current ?? viewBBox(fit, viewport))
  }, [viewport])

  // Never offer a frame older than the oldest one the visible layers can serve.
  const isRaw = cloud === 'raw_vis06'
  const cloudLayerName = isRaw ? RAW_LAYER : cloud

  // Anchor "now" to the freshest frame the *visible* layers can show. Precip
  // (h40b) is a derived product that routinely lags the cloud imagery by a step
  // or two, so anchoring to it alone drags the whole timeline into the past.
  let latest = null
  if (layerTimes) {
    const anchors = []
    if (cloud !== 'none' && layerTimes[cloudLayerName]?.latest) anchors.push(layerTimes[cloudLayerName].latest)
    if (precipOn && layerTimes[PRECIP_LAYER]?.latest) anchors.push(layerTimes[PRECIP_LAYER].latest)
    latest = anchors.length
      ? new Date(Math.max(...anchors.map((entry) => entry.getTime())))
      : layerTimes[PRECIP_LAYER]?.latest ?? null
  }

  let earliestMs = null
  if (layerTimes) {
    const candidates = []
    if (precipOn) candidates.push(PRECIP_LAYER)
    if (cloud !== 'none') candidates.push(cloudLayerName)
    if (future > 0) candidates.push(MOTION_LAYER)
    let earliest = Infinity
    for (const name of candidates) {
      const entry = layerTimes[name]
      if (entry?.earliest) earliest = Math.min(earliest, entry.earliest.getTime())
    }
    if (Number.isFinite(earliest)) earliestMs = earliest
  }
  const maxBack = latest && earliestMs !== null
    ? Math.max(0, Math.min(MAX_BACK, Math.floor((latest.getTime() - earliestMs) / STEP_MS)))
    : MAX_BACK

  useEffect(() => {
    setOffset((value) => Math.min(value, maxBack))
  }, [maxBack])

  const frameTime = latest ? new Date(latest.getTime() - offset * STEP_MS) : null
  const displayTime = frameTime ? new Date(frameTime.getTime() + future * STEP_MS) : null
  const previousTime = frameTime ? new Date(frameTime.getTime() - STEP_MS) : null
  // A cloud layer can lag the timeline anchor (e.g. when precip is fresher).
  // Requesting a time it doesn't serve returns a blank image, so clamp the
  // cloud request down to the newest frame that layer actually has.
  const cloudLatest = layerTimes?.[cloudLayerName]?.latest ?? null
  const cloudTime = frameTime && cloudLatest && frameTime.getTime() > cloudLatest.getTime()
    ? cloudLatest
    : frameTime
  // Precip (h40b) is a derived product that often lags a fresh cloud anchor. The
  // WMS nearest-match search throws once a request falls outside the layer's
  // servable range, so clamp precip down to the newest frame it actually has.
  const precipLatest = layerTimes?.[PRECIP_LAYER]?.latest ?? null
  const precipTime = frameTime && precipLatest && frameTime.getTime() > precipLatest.getTime()
    ? precipLatest
    : frameTime

  // WMS fetch geometry: the frame covers frameBBox at the viewport's aspect so it
  // is never stretched when drawn through the isotropic projection.
  const frameLonSpan = frameBBox ? Math.max(1e-6, frameBBox[2] - frameBBox[0]) : BBOX[2] - BBOX[0]
  const frameLatSpan = frameBBox ? Math.max(1e-6, frameBBox[3] - frameBBox[1]) : BBOX[3] - BBOX[1]
  const fetchWidth = width
  const fetchHeight = Math.max(1, Math.round((width * frameLatSpan) / frameLonSpan))
  const previewWidth = Math.min(width, PREVIEW_SIZE.width)
  const previewHeight = Math.max(1, Math.round((previewWidth * frameLatSpan) / frameLonSpan))
  // CRS:84 wants lon/lat; clamp to the globe for the request (the FCI data sits
  // well inside, so this only matters if the user loads a view across the edge).
  const wmsBBox = frameBBox
    ? [
        Math.max(-180, Math.min(180, frameBBox[0])),
        Math.max(-90, Math.min(90, frameBBox[1])),
        Math.max(-180, Math.min(180, frameBBox[2])),
        Math.max(-90, Math.min(90, frameBBox[3])),
      ]
    : null

  const linesUrl = !tiled && wmsBBox
    ? getMapUrl(BORDERS_LAYER, null, { bbox: wmsBBox, width: fetchWidth, height: fetchHeight })
    : null
  const cloudUrl = !tiled && !isRaw && wmsBBox && cloud !== 'none' && cloudTime
    ? getMapUrl(cloud, cloudTime, {
        bbox: wmsBBox,
        width: fetchWidth,
        height: fetchHeight,
        format: bgFormat,
        transparent: bgTransparent,
      })
    : null
  const rawUrl = isRaw && cloudTime
    ? getMapUrl(RAW_LAYER, cloudTime, { ...RAW_SIZE, format: 'image/geotiff', transparent: false })
    : null
  // A small preview frame loads in a couple of seconds and is shown immediately;
  // the full-resolution frame refines in the background and swaps in when it
  // arrives, so the map is never blank while waiting.
  const cloudPreviewUrl = !tiled && wmsBBox && cloud !== 'none' && cloudTime
    ? getMapUrl(isRaw ? RAW_LAYER : cloud, cloudTime, {
        bbox: wmsBBox,
        width: previewWidth,
        height: previewHeight,
        format: wmsFormat,
        transparent: format !== 'jpeg',
      })
    : null
  const precipUrl = !tiled && precipOn && precipTime && wmsBBox
    ? getMapUrl(PRECIP_LAYER, precipTime, { bbox: wmsBBox, width: fetchWidth, height: fetchHeight, styles: PRECIP_STYLE })
    : null
  // Motion frames stay on the France bbox (a fixed reference) so panning never
  // triggers extra WMS requests; the pixel offset is converted to degrees below.
  const motionCurrentUrl = future > 0 && frameTime ? getMapUrl(MOTION_LAYER, frameTime, mapSize) : null
  const previousCloudUrl = future > 0 && previousTime ? getMapUrl(MOTION_LAYER, previousTime, mapSize) : null

  // Tile mode: cloud (or IR fallback), precipitation and borders all become tiles.
  // The raw layer is processed locally from a GeoTIFF, so it never uses tiles.
  const tilesCloudLayer = tiled && !isRaw && cloud !== 'none'
    ? (tileIrFallback ? MOTION_LAYER : cloud)
    : null
  const cloudTiles = useTileLayer(
    tilesCloudLayer,
    cloudTime ? cloudTime.getTime() : null,
    view,
    viewport,
    Boolean(tilesCloudLayer),
    Boolean(cloudDef?.overlay),
  )
  const precipTiles = useTileLayer(
    tiled && precipOn ? PRECIP_LAYER : null,
    precipTime ? precipTime.getTime() : null,
    view,
    viewport,
    tiled && precipOn,
    false,
  )
  const linesTiles = useTileLayer(
    tiled ? BORDERS_LAYER : null,
    null,
    view,
    viewport,
    tiled,
    false,
  )

  const lines = useImage(linesUrl)
  const clouds = useImage(cloudUrl)
  const raw = useRawImage(rawUrl, workerRef, rawRequestIdRef)
  const precip = useImage(precipUrl)
  const cloudPreview = useImage(cloudPreviewUrl)

  // Full-mode cloud image and blank detection.
  const fullCloudImage = isRaw ? raw.image : clouds.image
  const selectedImage = fullCloudImage || cloudPreview.image
  const selectedBlank = !tiled && selectedImage && cloud !== 'none'
    ? isBlankImage(selectedImage, cloudDef?.overlay)
    : false
  const fullModeIrFallback = !tiled && selectedBlank && cloud !== 'none' && cloud !== MOTION_LAYER
  const irFallback = tiled ? tileIrFallback : fullModeIrFallback
  const irUrl = !tiled && fullModeIrFallback && cloudTime && wmsBBox
    ? getMapUrl(MOTION_LAYER, cloudTime, {
        bbox: wmsBBox,
        width: fetchWidth,
        height: fetchHeight,
        format: wmsFormat,
        transparent: format !== 'jpeg',
      })
    : null
  const irPreviewUrl = !tiled && fullModeIrFallback && cloudTime && wmsBBox
    ? getMapUrl(MOTION_LAYER, cloudTime, {
        bbox: wmsBBox,
        width: previewWidth,
        height: previewHeight,
        format: wmsFormat,
        transparent: format !== 'jpeg',
      })
    : null
  const ir = useImage(irUrl)
  const irPreview = useImage(irPreviewUrl)
  const cloudImage = !tiled && irFallback ? (ir.image || irPreview.image) : selectedImage
  const refining = !tiled && cloud !== 'none' && !irFallback && !fullCloudImage && Boolean(cloudPreview.image)
  const cloudBlank = !tiled && selectedBlank && !fullModeIrFallback

  // Reset the latched tile fallback when the layer or time changes, then re-latch
  // it once the new cloud tiles have all loaded and are all empty.
  useEffect(() => {
    setTileIrFallback(false)
  }, [cloud, cloudTime?.getTime()])
  useEffect(() => {
    if (!tiled || isRaw || cloud === 'none' || cloud === MOTION_LAYER || cloudDef?.overlay) return
    if (tileIrFallback) return
    if (!cloudTiles.loading && cloudTiles.allNoData) setTileIrFallback(true)
  }, [tiled, isRaw, cloud, cloudDef?.overlay, tileIrFallback, cloudTiles.loading, cloudTiles.allNoData])

  useEffect(() => {
    setCacheStats(getCacheStats())
  }, [lines.image, clouds.image, raw.image, precip.image, cloudPreview.image, ir.image, irPreview.image])

  // Motion estimation runs in a worker: the SAD search is ~5M operations and
  // must not freeze the UI while the "predict" slider is being used.
  useEffect(() => {
    if (future === 0 || !previousCloudUrl || !motionCurrentUrl) {
      setMotion(null)
      return undefined
    }
    const worker = motionWorkerRef.current
    if (!worker) return undefined
    let alive = true
    let onMessage = null
    setMotion(null)
    Promise.all([loadBytes(previousCloudUrl), loadBytes(motionCurrentUrl)])
      .then(([previousBuffer, currentBuffer]) => {
        if (!alive) return
        const id = ++motionRequestIdRef.current
        onMessage = (event) => {
          if (event.data.id !== id) return
          worker.removeEventListener('message', onMessage)
          if (!alive) return
          setMotion(event.data.error
            ? null
            : { dx: event.data.dx, dy: event.data.dy, cost: event.data.cost })
        }
        worker.addEventListener('message', onMessage)
        worker.postMessage({ id, previousBuffer, currentBuffer }, [previousBuffer, currentBuffer])
      })
      .catch(() => { if (alive) setMotion(null) })
    return () => {
      alive = false
      if (onMessage && motionWorkerRef.current) motionWorkerRef.current.removeEventListener('message', onMessage)
    }
  }, [future, previousCloudUrl, motionCurrentUrl])

  // Draw the world: cloud, precipitation and borders through the isotropic
  // projection. Tile mode paints GWC tiles; full mode paints the WMS/raw frames
  // at their geographic bbox. The motion offset is a geographic shift (degrees)
  // scaled to the current zoom, so extrapolation works at any pan/zoom.
  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas || !viewport.width || !viewport.height) return
    const dpr = Math.min(window.devicePixelRatio || 1, 2)
    const cw = Math.round(viewport.width * dpr)
    const ch = Math.round(viewport.height * dpr)
    if (canvas.width !== cw) canvas.width = cw
    if (canvas.height !== ch) canvas.height = ch
    const ctx = canvas.getContext('2d')
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
    ctx.clearRect(0, 0, viewport.width, viewport.height)

    const ppd = pxPerDeg(view.zoom)
    const steps = future > 0 && motion ? future : 0
    // Motion offsets are in France-bbox IR-frame pixels; convert to degrees, then
    // to screen pixels at the current zoom.
    const dxDeg = steps ? (motion.dx * steps * (BBOX[2] - BBOX[0])) / width : 0
    const dyDeg = steps ? (motion.dy * steps * (BBOX[3] - BBOX[1])) / height : 0
    const shiftX = dxDeg * ppd
    const shiftY = dyDeg * ppd
    const fade = steps ? Math.pow(0.92, steps) : 1

    if (isRaw) {
      if (raw.image) drawImageAtBBox(ctx, raw.image, BBOX, view, viewport, shiftX, shiftY, cloudOpacity * fade)
    } else if (tiled && cloud !== 'none') {
      drawTiles(ctx, cloudTiles.tiles.current, cloudTiles.stale.current, cloudTiles.loading, view, viewport, shiftX, shiftY, cloudOpacity * fade, 'cloud', true)
    } else if (cloud !== 'none' && !cloudBlank && cloudImage) {
      const bbox = isRaw ? BBOX : frameBBox
      if (bbox) drawImageAtBBox(ctx, cloudImage, bbox, view, viewport, shiftX, shiftY, cloudOpacity * fade)
    }
    if (precipOn) {
      if (tiled) {
        drawTiles(ctx, precipTiles.tiles.current, precipTiles.stale.current, precipTiles.loading, view, viewport, shiftX, shiftY, precipOpacity * fade, 'precip', false)
      } else if (precip.image && frameBBox) {
        drawImageAtBBox(ctx, precip.image, frameBBox, view, viewport, shiftX, shiftY, precipOpacity * fade)
      }
    }
    if (tiled) {
      drawTiles(ctx, linesTiles.tiles.current, linesTiles.stale.current, linesTiles.loading, view, viewport, 0, 0, 1, 'lines', false)
    } else if (lines.image && frameBBox) {
      drawImageAtBBox(ctx, lines.image, frameBBox, view, viewport, 0, 0, 1)
    }
  }, [
    cloudTiles.version, precipTiles.version, linesTiles.version,
    cloudTiles.tiles, precipTiles.tiles, linesTiles.tiles,
    lines.image, cloudImage, cloudBlank, precip.image, raw.image,
    view.lon, view.lat, view.zoom, viewport.width, viewport.height,
    cloud, cloudOpacity, precipOpacity, precipOn, future, motion, tiled, isRaw, frameBBox, width, height,
  ])

  useEffect(() => {
    if (!playing) return undefined
    const id = setInterval(() => setOffset((value) => (value >= maxBack ? 0 : value + 1)), 800)
    return () => clearInterval(id)
  }, [playing, maxBack])

  useEffect(() => {
    const onKey = (event) => {
      if (event.target instanceof HTMLInputElement || event.target instanceof HTMLSelectElement) return
      if (event.key === 'ArrowLeft') setOffset((value) => Math.min(maxBack, value + 1))
      if (event.key === 'ArrowRight') setOffset((value) => Math.max(0, value - 1))
      if (event.code === 'Space') {
        event.preventDefault()
        setPlaying((value) => !value)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [maxBack])

  function locate() {
    if (!navigator.geolocation) {
      setGeoError('Geolocation is not available in this browser')
      return
    }
    setGeoError('')
    navigator.geolocation.getCurrentPosition(
      (position) => {
        setLocation({ lat: position.coords.latitude, lon: position.coords.longitude })
        setCrosshair(true)
      },
      (error) => setGeoError(error.message),
      { timeout: 10000 },
    )
  }

  // Latitude is clamped to the globe; longitude is left free so the world wraps
  // horizontally (tiles wrap via modulo, the projection stays continuous).
  function clampView(next) {
    const zoom = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, next.zoom))
    const lat = Math.min(90, Math.max(-90, next.lat))
    return { lon: next.lon, lat, zoom }
  }

  // Zoom about a screen point, keeping the world under that point fixed.
  function zoomAt(fx, fy, factor) {
    userMovedRef.current = true
    setView((current) => {
      const vp = viewportRef.current
      if (!vp.width || !vp.height) return current
      const newZoom = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, current.zoom + Math.log2(factor)))
      if (newZoom === current.zoom) return current
      const ppd0 = pxPerDeg(current.zoom)
      const ppd1 = pxPerDeg(newZoom)
      const lonC = current.lon + (fx - vp.width / 2) / ppd0
      const latC = current.lat - (fy - vp.height / 2) / ppd0
      return clampView({
        lon: lonC - (fx - vp.width / 2) / ppd1,
        lat: latC + (fy - vp.height / 2) / ppd1,
        zoom: newZoom,
      })
    })
  }
  zoomAtRef.current = zoomAt

  function resetView() {
    const vp = viewportRef.current
    const fit = {
      lon: FRANCE_CENTER.lon,
      lat: FRANCE_CENTER.lat,
      zoom: vp.width && vp.height ? fitZoom(BBOX, vp) : 5,
    }
    viewRef.current = fit
    setView(fit)
  }

  // Re-snapshot the WMS frame window to the current view (the "Load frame" button).
  function loadFrame() {
    const vp = viewportRef.current
    if (!vp.width || !vp.height) return
    setFrameBBox(viewBBox(viewRef.current, vp))
  }

  function localPoint(event) {
    const rect = frameRef.current.getBoundingClientRect()
    return { x: event.clientX - rect.left, y: event.clientY - rect.top }
  }

  function updateCursor(point) {
    const vp = viewportRef.current
    if (!vp.width || !vp.height) return
    const ppd = pxPerDeg(viewRef.current.zoom)
    const lon = viewRef.current.lon + (point.x - vp.width / 2) / ppd
    const lat = viewRef.current.lat - (point.y - vp.height / 2) / ppd
    setCursor({ x: point.x, y: point.y, lon: normalizeLon(lon), lat: Math.min(90, Math.max(-90, lat)) })
  }

  function onPointerDown(event) {
    if (event.button && event.button !== 0) return
    try {
      event.currentTarget.setPointerCapture(event.pointerId)
    } catch {
      // synthetic or already-released pointers are fine to ignore
    }
    if (pointersRef.current.size === 0) {
      tapGuardRef.current = { multi: false, moved: false, distance: 0 }
    }
    pointersRef.current.set(event.pointerId, localPoint(event))
    // A second finger means this is a multi-touch sequence, even if the
    // fingers never move (a stationary two-finger tap must not count as a tap).
    if (pointersRef.current.size >= 2) tapGuardRef.current.multi = true
    gestureRef.current = null
  }

  function onPointerMove(event) {
    const point = localPoint(event)
    const pointers = pointersRef.current
    if (!pointers.has(event.pointerId)) {
      if (event.pointerType === 'mouse') updateCursor(point)
      return
    }

    const previous = pointers.get(event.pointerId)
    pointers.set(event.pointerId, point)
    const guard = tapGuardRef.current

    if (pointers.size === 1) {
      const dx = point.x - previous.x
      const dy = point.y - previous.y
      guard.distance += Math.hypot(dx, dy)
      if (guard.distance > 12) guard.moved = true
      if (dx || dy) {
        userMovedRef.current = true
        const ppd = pxPerDeg(viewRef.current.zoom)
        setView((current) => clampView({
          ...current,
          lon: current.lon - dx / ppd,
          lat: current.lat + dy / ppd,
        }))
      }
      if (event.pointerType === 'mouse') updateCursor(point)
      return
    }

    guard.multi = true
    const [a, b] = [...pointers.values()].slice(0, 2)
    const centroid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }
    const distance = Math.hypot(a.x - b.x, a.y - b.y)
    const gesture = gestureRef.current
    if (gesture && gesture.distance > 0) {
      zoomAt(centroid.x, centroid.y, distance / gesture.distance)
    }
    gestureRef.current = { centroid, distance }
  }

  function onPointerUp(event) {
    const point = localPoint(event)
    pointersRef.current.delete(event.pointerId)
    gestureRef.current = null
    if (event.pointerType === 'touch' && pointersRef.current.size === 0) {
      const guard = tapGuardRef.current
      // A pinch or a drag just happened — the final finger lift is not a tap.
      if (guard.multi || guard.moved) {
        lastTapRef.current = { time: 0, x: 0, y: 0 }
        return
      }
      const now = Date.now()
      const last = lastTapRef.current
      if (now - last.time < 320 && Math.hypot(point.x - last.x, point.y - last.y) < 24) {
        zoomAt(point.x, point.y, 2)
        lastTapRef.current = { time: 0, x: 0, y: 0 }
      } else {
        lastTapRef.current = { time: now, x: point.x, y: point.y }
      }
    }
  }

  const locationPoint = location ? projectPoint(location.lon, location.lat, view, viewport) : null

  // The loaded WMS frame no longer covers the current view (the user panned away).
  const frameStale = !tiled && frameBBox && viewport.width > 0 && (() => {
    const cur = viewBBox(view, viewport)
    const tolX = (frameBBox[2] - frameBBox[0]) * 0.02
    const tolY = (frameBBox[3] - frameBBox[1]) * 0.02
    return cur[0] < frameBBox[0] - tolX || cur[1] < frameBBox[1] - tolY
      || cur[2] > frameBBox[2] + tolX || cur[3] > frameBBox[3] + tolY
  })()

  const tilesLoading = tiled && (cloudTiles.loading || (precipOn && precipTiles.loading) || linesTiles.loading)
  // In tile mode the previous zoom's imagery stays on screen while new tiles
  // load, so the loading overlay would only hide it: show it when nothing has
  // been painted yet (first load, layer switch).
  const tilesPainted = Boolean(cloudTiles.stale.current) || cloudTiles.tiles.current.size > 0
  const ready = tiled
    ? !tilesLoading
    : (cloud === 'none' || Boolean(cloudImage)) && (!precipOn || Boolean(precip.image))
  const imageError = (isRaw ? raw.error : clouds.error) || precip.error

  return (
    <div className="app">
      <header className="topbar">
        <div className="brand">
          <span className="brand-mark" aria-hidden="true">◎</span>
          <div>
            <h1>AERIAL</h1>
            <p>Clouds &amp; precipitation over France</p>
          </div>
        </div>
        <div className="status">
          <span className="pulse" aria-hidden="true" />
          <div>
            <strong>{formatTime(displayTime)}</strong>
            <span>
              {future > 0
                ? `local extrapolation +${future * 10} min`
                : offset === 0 ? 'latest MTG / FCI frame' : `archive −${offset * 10} min`}
            </span>
          </div>
        </div>
      </header>

      <main className="layout">
        <section className="map-panel">
          <div
            ref={frameRef}
            className="map-frame"
            onPointerDown={onPointerDown}
            onPointerMove={onPointerMove}
            onPointerUp={onPointerUp}
            onPointerCancel={onPointerUp}
            onPointerLeave={() => setCursor(null)}
            onDoubleClick={(event) => {
              const point = localPoint(event)
              zoomAt(point.x, point.y, 2)
            }}
          >
            <canvas ref={canvasRef} className="map-canvas" />
            {!ready && !imageError && !bootError && (!tiled || !tilesPainted) && (
              <div className="loading">
                {isRaw && raw.pending
                  ? 'Fetching and rendering native-resolution frame — first load can take ~40 s…'
                  : tiled ? 'Loading satellite tiles…' : 'Loading satellite frames…'}
              </div>
            )}
            {(imageError || bootError) && (
              <div className="loading error">
                <span>{bootError || imageError}</span>
                {bootError && (
                  <button onClick={() => setRetryCount((value) => value + 1)}>Retry</button>
                )}
              </div>
            )}

            {!tiled && (
              <div className="load-tools" onPointerDown={(event) => event.stopPropagation()}>
                <button className={frameStale ? 'stale' : ''} onClick={loadFrame} disabled={!frameBBox}>
                  {frameStale ? 'Load frame here' : 'Load frame'}
                </button>
              </div>
            )}

            <div className="zoom-tools" onPointerDown={(event) => event.stopPropagation()}>
              <button aria-label="Zoom in" onClick={() => zoomAt(viewport.width / 2, viewport.height / 2, 1.5)}>+</button>
              <span>z{view.zoom.toFixed(1)}</span>
              <button aria-label="Zoom out" onClick={() => zoomAt(viewport.width / 2, viewport.height / 2, 1 / 1.5)}>−</button>
              <button aria-label="Reset view" onClick={resetView}>Fit</button>
            </div>

            {cursor && (
              <div className="cursor-mark" style={{ left: `${cursor.x}px`, top: `${cursor.y}px` }} />
            )}
            {crosshair && locationPoint && (
              <div className="location-mark" style={{ left: `${locationPoint.left}px`, top: `${locationPoint.top}px` }}>
                <span className="ring" />
                <span className="label">YOU</span>
              </div>
            )}
            {future > 0 && motion && (
              <div className="nowcast-badge">
                Extrapolated · advection {motion.dx >= 0 ? 'E' : 'W'}{Math.abs(motion.dx)} /{' '}
                {motion.dy >= 0 ? 'S' : 'N'}{Math.abs(motion.dy)} px per frame
              </div>
            )}
            {tilesLoading && (
              <div className="refining-badge">Loading GWC tiles…</div>
            )}
            {refining && (
              <div className="refining-badge">Preview · refining to full resolution…</div>
            )}
            {irFallback && (
              <div className="refining-badge">No daylight imagery — infrared fallback</div>
            )}
            {tiled && cloudTiles.outOfCoverage && !cloudTiles.loading && (
              <div className="refining-badge">Outside satellite coverage</div>
            )}
            {cloudBlank && (
              <div className="refining-badge">No imagery for this frame — night or gap</div>
            )}
          </div>
          <div className="map-footer">
            <span>
              {cursor
                ? `${Math.abs(cursor.lat).toFixed(2)}°${cursor.lat >= 0 ? 'N' : 'S'}  ${Math.abs(cursor.lon).toFixed(2)}°${cursor.lon >= 0 ? 'E' : 'W'}`
                : `${Math.abs(view.lat).toFixed(1)}°${view.lat >= 0 ? 'N' : 'S'}  ${Math.abs(normalizeLon(view.lon)).toFixed(1)}°${normalizeLon(view.lon) >= 0 ? 'E' : 'W'}`}
            </span>
            <span className="gesture-hint">scroll / pinch to zoom · drag or two fingers to pan · double tap to zoom</span>
            <span>© EUMETSAT {new Date().getUTCFullYear()} · EUMETView WMS</span>
          </div>
        </section>

        <aside className="controls">
          <div className="control-block">
            <h2>Layers</h2>
            <label className="field">
              <span>Image resolution</span>
              <select value={resolutionId} onChange={(event) => setResolutionId(event.target.value)}>
                {RESOLUTIONS.map((item) => (
                  <option key={item.id} value={item.id}>
                    {item.label} · {item.width}×{item.height}
                  </option>
                ))}
              </select>
            </label>
            <p className="hint">
              {tiled
                ? 'Tile mode renders from GeoWebCache tiles at the current zoom; the resolution tier only affects full-image mode.'
                : 'Higher resolutions take longer on first load. Frames are cached in this browser.'}
            </p>
            <label className="field">
              <span>Rendering</span>
              <select value={tiled ? 'tiles' : 'full'} onChange={(event) => setTiled(event.target.value === 'tiles')}>
                <option value="full">Full image · one WMS frame</option>
                <option value="tiles">Tiles · world tile map</option>
              </select>
            </label>
            <p className="hint">
              {tiled
                ? 'A real tile map: pan and zoom the whole planet. Cloud, rain and borders are GeoWebCache tiles (not rate-limited).'
                : 'One WMS frame per layer for the current view. Pan freely, then press “Load frame” to fetch the new window.'}
            </p>
            <label className="field">
              <span>Cloud imagery</span>
              <select value={cloud} onChange={(event) => setCloud(event.target.value)}>
                {CLOUD_GROUPS.map((group) => (
                  <optgroup key={group.name} label={group.name}>
                    {group.layers.map((layer) => (
                      <option key={layer.id} value={layer.id}>{layer.label}</option>
                    ))}
                  </optgroup>
                ))}
                <option value="none">No clouds</option>
              </select>
            </label>
            <p className="hint">{CLOUD_LAYERS.find((layer) => layer.id === cloud)?.note}</p>
            <label className="field">
              <span>Image format</span>
              <select value={format} onChange={(event) => setFormat(event.target.value)}>
                <option value="png">PNG · lossless</option>
                <option value="jpeg">JPEG · faster, lossy</option>
              </select>
            </label>
            <p className="hint">JPEG shrinks the satellite background download; overlays and borders stay PNG.</p>
            <label className="check">
              <input type="checkbox" checked={precipOn} onChange={(event) => setPrecipOn(event.target.checked)} />
              <span>Precipitation overlay</span>
            </label>
            <label className="slider">
              <span>Cloud opacity <b>{Math.round(cloudOpacity * 100)}%</b></span>
              <input type="range" min="0" max="1" step="0.05" value={cloudOpacity}
                onChange={(event) => setCloudOpacity(Number(event.target.value))} />
            </label>
            <label className="slider">
              <span>Rain opacity <b>{Math.round(precipOpacity * 100)}%</b></span>
              <input type="range" min="0" max="1" step="0.05" value={precipOpacity}
                onChange={(event) => setPrecipOpacity(Number(event.target.value))} />
            </label>
            {precipOn && (
              <div className="legend" role="img" aria-label="Precipitation intensity legend, millimetres per hour">
                <div className="legend-caption">
                  <span>Rainfall intensity</span>
                  <span className="legend-unit">{PRECIP_LEGEND.unit}</span>
                </div>
                <div
                  className="legend-bar"
                  style={{
                    background: `linear-gradient(to right, ${PRECIP_LEGEND.stops
                      .map(([from, to, color]) => `${color} ${from}% ${to}%`)
                      .join(', ')})`,
                  }}
                />
                <div className="legend-ticks">
                  {PRECIP_LEGEND.ticks.map(([pos, label]) => (
                    <span key={label} style={{ left: `${pos}%` }}>{label}</span>
                  ))}
                </div>
              </div>
            )}
          </div>

          <div className="control-block">
            <h2>Timeline</h2>
            <div className="time-row">
              <strong>{formatTime(frameTime)}</strong>
              <span>{offset === 0 ? 'NOW' : `−${offset * 10} min`}</span>
            </div>
            <input className="timeline" type="range" min="0" max={maxBack} value={offset}
              onChange={(event) => { setOffset(Number(event.target.value)); setPlaying(false) }} />
            <div className="button-row">
              <button onClick={() => setOffset((value) => Math.min(maxBack, value + 6))}>−1 h</button>
              <button onClick={() => setOffset((value) => Math.max(0, value - 1))}>◀</button>
              <button className="primary" onClick={() => setPlaying((value) => !value)}>
                {playing ? 'Pause' : 'Play'}
              </button>
              <button onClick={() => setOffset((value) => Math.min(maxBack, value + 1))}>▶</button>
              <button onClick={() => { setOffset(0); setFuture(0); setPlaying(false) }}>Now</button>
            </div>
            <p className="hint">← / → step · space plays</p>
          </div>

          <div className="control-block">
            <h2>Local nowcast</h2>
            <label className="slider">
              <span>Predict <b>+{future * 10} min</b></span>
              <input type="range" min="0" max={MAX_FUTURE} value={future}
                onChange={(event) => setFuture(Number(event.target.value))} />
            </label>
            <p className="hint">
              {future > 0 && !motion
                ? 'Estimating cloud motion from the previous frame…'
                : 'Mean cloud advection estimated in your browser from the two most recent frames. Not a forecast product.'}
            </p>
          </div>

          <div className="control-block">
            <h2>Position</h2>
            <div className="button-row">
              <button className="primary" onClick={locate}>Use my location</button>
              <button onClick={() => setCrosshair((value) => !value)}>
                {crosshair ? 'Hide crosshair' : 'Show crosshair'}
              </button>
            </div>
            {location && (
              <p className="hint">{location.lat.toFixed(3)}°N {location.lon.toFixed(3)}°E</p>
            )}
            {geoError && <p className="hint warning">{geoError}</p>}
          </div>

          <div className="control-block">
            <h2>Browser cache</h2>
            <p className="hint">
              {cacheStats.entries} frames · {(cacheStats.bytes / (1024 * 1024)).toFixed(1)} MB stored locally
            </p>
            <div className="button-row">
              <button onClick={async () => {
                await clearImageCache()
                window.location.reload()
              }}>Clear cache &amp; reload</button>
            </div>
          </div>
        </aside>
      </main>
    </div>
  )
}
