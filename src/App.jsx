import { useEffect, useRef, useState } from 'react'
import {
  BBOX,
  CLOUD_GROUPS,
  CLOUD_LAYERS,
  DEFAULT_RESOLUTION,
  MOTION_LAYER,
  PRECIP_LAYER,
  PRECIP_LEGEND,
  PRECIP_STYLE,
  PREVIEW_SIZE,
  RAW_LAYER,
  RAW_SIZE,
  RESOLUTIONS,
  RGB_NATIVE_SIZE,
  STEP_MS,
  fetchLayerTimes,
  formatTime,
  getMapUrl,
  getTileUrl,
  lonLatToPixel,
  tileGridForBBox,
  tileZoomForWidth,
} from './lib/wms.js'
import { clearImageCache, getCacheStats, loadBytes, loadImage } from './lib/imageCache.js'

const MAX_BACK = 72 // 12 hours at 10-minute steps; clamped to the layers' actual extent
const MAX_FUTURE = 6 // 1 hour ahead
const MAX_ZOOM = 8

// A no-data frame (night for daylight-only layers, or an ingestion gap) comes
// back blank: transparent in PNG, flat white in JPEG. Detect the flat-white
// case so we can skip drawing it and let the dark backdrop show, instead of a
// white field standing in for night.
let blankProbe = null
function isBlankImage(bitmap) {
  if (!bitmap || typeof OffscreenCanvas === 'undefined') return false
  if (!blankProbe) blankProbe = new OffscreenCanvas(64, 64)
  const ctx = blankProbe.getContext('2d', { willReadFrequently: true })
  ctx.clearRect(0, 0, 64, 64)
  ctx.drawImage(bitmap, 0, 0, 64, 64)
  const { data } = ctx.getImageData(0, 0, 64, 64)
  const lums = []
  for (let i = 0; i < data.length; i += 4) {
    if (data[i + 3] > 200) {
      const lum = 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2]
      if (lum > 245) lums.push(lum)
    }
  }
  // Mostly-opaque near-white AND internally flat => a blank frame, not cloud.
  if (lums.length < 0.6 * 64 * 64) return false
  const mean = lums.reduce((sum, v) => sum + v, 0) / lums.length
  const variance = lums.reduce((sum, v) => sum + (v - mean) * (v - mean), 0) / lums.length
  return Math.sqrt(variance) < 8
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

// Fetches the GWC WMTS tiles intersecting the France bbox and stitches them into
// a single canvas the size of the render target. Tiles go through plain fetch()
// (browser HTTP cache) rather than the Cache-API image cache, per the tiled mode
// contract. A tile that fails to load leaves a gap instead of failing the whole
// mosaic, so one bad frame never blanks the map.
function useTileMosaic(layer, timeMs, width, height, enabled) {
  const [state, setState] = useState({ canvas: null, loading: false, error: null })
  useEffect(() => {
    let alive = true
    if (!enabled || !layer || !timeMs) {
      setState({ canvas: null, loading: false, error: null })
      return () => { alive = false }
    }
    const zoom = tileZoomForWidth(width)
    const grid = tileGridForBBox(BBOX, zoom)
    const canvas = new OffscreenCanvas(width, height)
    const ctx = canvas.getContext('2d')
    const jobs = []
    for (let row = grid.row0; row <= grid.row1; row++) {
      for (let col = grid.col0; col <= grid.col1; col++) {
        const url = getTileUrl(layer, new Date(timeMs), zoom, row, col)
        jobs.push(
          fetch(url)
            .then((response) => {
              if (!response.ok) throw new Error(`Tile ${response.status}`)
              return response.blob()
            })
            .then((blob) => createImageBitmap(blob))
            .then((bitmap) => {
              if (!alive) {
                bitmap.close?.()
                return
              }
              // Map the tile's lon/lat corners onto the canvas and stretch the
              // 256px tile into that rectangle; tiles outside the bbox are
              // clipped by the canvas bounds.
              const lon0 = -180 + col * grid.deg
              const latNorth = 90 - row * grid.deg
              const a = lonLatToPixel(lon0, latNorth, { width, height })
              const b = lonLatToPixel(lon0 + grid.deg, latNorth - grid.deg, { width, height })
              ctx.drawImage(bitmap, a.x, a.y, b.x - a.x, b.y - a.y)
              bitmap.close?.()
            })
            .catch(() => {}),
        )
      }
    }
    setState({ canvas: null, loading: true, error: null })
    Promise.all(jobs).then(() => {
      if (alive) setState({ canvas, loading: false, error: null })
    })
    return () => { alive = false }
  }, [layer, timeMs, width, height, enabled])
  return state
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
  // Tiled mode renders the cloud layer from GWC WMTS tiles instead of one big
  // WMS frame, sidestepping the WMS rate limit. Persisted like the other prefs.
  const [tiled, setTiled] = useState(() => {
    try {
      return localStorage.getItem('aerial:tiled') === '1'
    } catch {
      return false
    }
  })
  const [cacheStats, setCacheStats] = useState(() => getCacheStats())
  const [viewport, setViewport] = useState({ width: 0, height: 0 })
  const [view, setView] = useState({ scale: 1, x: 0, y: 0 })

  const resolution = RESOLUTIONS.find((item) => item.id === resolutionId) || RESOLUTIONS[1]
  const { width, height } = resolution
  const mapSize = { width, height }
  // JPEG is ~3x smaller and faster to stream than PNG for the opaque satellite
  // background; PNG stays the default (lossless, and required for the overlays).
  const wmsFormat = format === 'jpeg' ? 'image/jpeg' : 'image/png'
  // Hazard overlays (fire, lightning) are sparse and mostly transparent, so they
  // need an alpha channel: always render them as PNG, even when JPEG is selected.
  // (JPEG would composite the empty areas onto white and read as a blank frame.)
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

  useEffect(() => {
    setView((current) => clampView(current))
  }, [viewport])

  const latest = layerTimes?.[PRECIP_LAYER]?.latest ?? null

  // Never offer a frame older than the oldest one the visible layers can serve.
  const isRaw = cloud === 'raw_vis06'
  let earliestMs = null
  if (layerTimes) {
    const candidates = []
    if (precipOn) candidates.push(PRECIP_LAYER)
    if (cloud !== 'none') candidates.push(isRaw ? RAW_LAYER : cloud)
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

  // The raw layer and the detail-rich RGB composites are fetched on their native
  // grids; render the canvas at least that large so the selector resolution never
  // downscales the detail away.
  const nativeSize = isRaw ? RAW_SIZE : RGB_NATIVE_SIZE[cloud] || null
  const canvasWidth = nativeSize ? Math.max(width, nativeSize.width) : width
  const canvasHeight = nativeSize ? Math.max(height, nativeSize.height) : height

  const frameTime = latest ? new Date(latest.getTime() - offset * STEP_MS) : null
  const displayTime = frameTime ? new Date(frameTime.getTime() + future * STEP_MS) : null
  const previousTime = frameTime ? new Date(frameTime.getTime() - STEP_MS) : null
  // The cloud layer can lag the precipitation layer's latest frame. Requesting a
  // time it doesn't serve returns a blank image — transparent in PNG (shows the
  // dark backdrop) but opaque white in JPEG. Clamp the cloud request to the
  // newest frame the cloud layer actually has.
  const cloudLayerName = isRaw ? RAW_LAYER : cloud
  const cloudLatest = layerTimes?.[cloudLayerName]?.latest ?? null
  const cloudTime = frameTime && cloudLatest && frameTime.getTime() > cloudLatest.getTime()
    ? cloudLatest
    : frameTime
  // The satellite image is the background now; borders are a thin overlay on top.
  // Fetched at canvas size so the lines stay crisp at any render resolution.
  const linesUrl = getMapUrl('backgrounds:ne_boundary_lines_land', null, { width: canvasWidth, height: canvasHeight })
  const cloudUrl = cloud !== 'none' && !isRaw && !tiled && cloudTime
    ? getMapUrl(cloud, cloudTime, { ...(RGB_NATIVE_SIZE[cloud] || mapSize), format: bgFormat, transparent: bgTransparent })
    : null
  const rawUrl = isRaw && cloudTime
    ? getMapUrl(RAW_LAYER, cloudTime, { ...RAW_SIZE, format: 'image/geotiff', transparent: false })
    : null
  // A small preview frame loads in a couple of seconds and is shown immediately;
  // the full-resolution frame (native grid / GeoTIFF) refines in the background
  // and swaps in when it arrives, so the map is never blank while waiting.
  const cloudPreviewUrl = cloud !== 'none' && cloudTime && !(tiled && !isRaw)
    ? getMapUrl(isRaw ? RAW_LAYER : cloud, cloudTime, { ...PREVIEW_SIZE, format: wmsFormat, transparent: format !== 'jpeg' })
    : null
  const precipUrl = precipOn && frameTime
    ? getMapUrl(PRECIP_LAYER, frameTime, { ...mapSize, styles: PRECIP_STYLE })
    : null
  const motionCurrentUrl = future > 0 && frameTime ? getMapUrl(MOTION_LAYER, frameTime, mapSize) : null
  const previousCloudUrl = future > 0 && previousTime ? getMapUrl(MOTION_LAYER, previousTime, mapSize) : null

  // Tiled mode swaps the single WMS cloud frame for a GWC tile mosaic. The raw
  // layer is processed locally from a GeoTIFF, so it never uses tiles.
  const tilesEnabled = tiled && !isRaw && cloud !== 'none'
  const tileMosaic = useTileMosaic(
    tilesEnabled ? cloud : null,
    cloudTime ? cloudTime.getTime() : null,
    canvasWidth,
    canvasHeight,
    tilesEnabled,
  )
  const lines = useImage(linesUrl)
  const clouds = useImage(cloudUrl)
  const raw = useRawImage(rawUrl, workerRef, rawRequestIdRef)
  const precip = useImage(precipUrl)
  const cloudPreview = useImage(cloudPreviewUrl)
  const fullCloudImage = isRaw ? raw.image : (tiled ? tileMosaic.canvas : clouds.image)
  const tilesLoading = tilesEnabled && tileMosaic.loading
  const selectedImage = fullCloudImage || cloudPreview.image
  const selectedBlank = selectedImage && cloud !== 'none' ? isBlankImage(selectedImage) : false
  // Daylight-only layers come back blank at night (or during ingestion gaps).
  // Fall back to infrared so night still shows cloud structure instead of an
  // empty backdrop. IR is night-capable, so it never triggers its own fallback.
  const irFallback = selectedBlank && cloud !== 'none' && cloud !== MOTION_LAYER
  const irUrl = irFallback && cloudTime
    ? getMapUrl(MOTION_LAYER, cloudTime, { ...mapSize, format: wmsFormat, transparent: format !== 'jpeg' })
    : null
  const irPreviewUrl = irFallback && cloudTime
    ? getMapUrl(MOTION_LAYER, cloudTime, { ...PREVIEW_SIZE, format: wmsFormat, transparent: format !== 'jpeg' })
    : null
  const ir = useImage(irUrl)
  const irPreview = useImage(irPreviewUrl)
  const cloudImage = irFallback ? (ir.image || irPreview.image) : selectedImage
  const refining = cloud !== 'none' && !irFallback && !fullCloudImage && Boolean(cloudPreview.image)
  const cloudBlank = selectedBlank && !irFallback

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

  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas) return
    const ctx = canvas.getContext('2d')
    ctx.clearRect(0, 0, canvasWidth, canvasHeight)

    const steps = future > 0 && motion ? future : 0
    // Motion offsets are in IR-frame pixels (fetched at mapSize); scale them to
    // the canvas resolution, which can be larger when the raw layer is active.
    const scaleX = canvasWidth / mapSize.width
    const scaleY = canvasHeight / mapSize.height
    const dx = steps ? motion.dx * steps * scaleX : 0
    const dy = steps ? motion.dy * steps * scaleY : 0
    const fade = steps ? Math.pow(0.92, steps) : 1

    if (cloudImage && cloud !== 'none' && !cloudBlank) {
      ctx.save()
      ctx.globalAlpha = cloudOpacity * fade
      ctx.drawImage(cloudImage, dx, dy, canvasWidth, canvasHeight)
      ctx.restore()
    }
    if (precip.image && precipOn) {
      ctx.save()
      ctx.globalAlpha = precipOpacity * fade
      ctx.drawImage(precip.image, dx, dy, canvasWidth, canvasHeight)
      ctx.restore()
    }
    if (lines.image) {
      ctx.drawImage(lines.image, 0, 0, canvasWidth, canvasHeight)
    }
  }, [lines.image, cloudImage, cloudBlank, precip.image, cloud, cloudOpacity, precipOpacity, future, motion, canvasWidth, canvasHeight])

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

  function clampView(next) {
    const scale = Math.min(MAX_ZOOM, Math.max(1, next.scale))
    return {
      scale,
      x: Math.min(0, Math.max(viewport.width * (1 - scale), next.x)),
      y: Math.min(0, Math.max(viewport.height * (1 - scale), next.y)),
    }
  }

  function zoomAt(fx, fy, factor) {
    setView((current) => {
      const scale = Math.min(MAX_ZOOM, Math.max(1, current.scale * factor))
      if (scale === current.scale) return current
      const ratio = scale / current.scale
      return clampView({
        scale,
        x: fx - (fx - current.x) * ratio,
        y: fy - (fy - current.y) * ratio,
      })
    })
  }
  zoomAtRef.current = zoomAt

  function localPoint(event) {
    const rect = frameRef.current.getBoundingClientRect()
    return { x: event.clientX - rect.left, y: event.clientY - rect.top }
  }

  function updateCursor(point) {
    if (!viewport.width || !viewport.height) return
    const u = (point.x - view.x) / (view.scale * viewport.width)
    const v = (point.y - view.y) / (view.scale * viewport.height)
    const lon = BBOX[0] + u * (BBOX[2] - BBOX[0])
    const lat = BBOX[3] - v * (BBOX[3] - BBOX[1])
    setCursor(
      lon >= BBOX[0] && lon <= BBOX[2] && lat >= BBOX[1] && lat <= BBOX[3]
        ? { lon, lat }
        : null,
    )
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
        setView((current) => current.scale === 1
          ? current
          : clampView({ ...current, x: current.x + dx, y: current.y + dy }))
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
      setView((current) => {
        const scale = Math.min(MAX_ZOOM, Math.max(1, current.scale * (distance / gesture.distance)))
        const ratio = scale / current.scale
        return clampView({
          scale,
          x: centroid.x - (gesture.centroid.x - current.x) * ratio,
          y: centroid.y - (gesture.centroid.y - current.y) * ratio,
        })
      })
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

  function screenPosition(lon, lat) {
    const u = (lon - BBOX[0]) / (BBOX[2] - BBOX[0])
    const v = (BBOX[3] - lat) / (BBOX[3] - BBOX[1])
    return {
      left: view.x + u * viewport.width * view.scale,
      top: view.y + v * viewport.height * view.scale,
    }
  }

  const ready = (cloud === 'none' || cloudImage) && (!precipOn || precip.image)
  const imageError = (isRaw ? raw.error : clouds.error) || precip.error
  const locationPoint = location ? screenPosition(location.lon, location.lat) : null
  const cursorPoint = cursor ? screenPosition(cursor.lon, cursor.lat) : null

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
            <div
              className="map-content"
              style={{ transform: `translate(${view.x}px, ${view.y}px) scale(${view.scale})` }}
            >
              <canvas ref={canvasRef} width={canvasWidth} height={canvasHeight} />
            </div>
            {!ready && !imageError && !bootError && (
              <div className="loading">
                {isRaw && raw.pending
                  ? 'Fetching and rendering native-resolution frame — first load can take ~40 s…'
                  : 'Loading satellite frames…'}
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

            <div className="zoom-tools" onPointerDown={(event) => event.stopPropagation()}>
              <button aria-label="Zoom in" onClick={() => zoomAt(viewport.width / 2, viewport.height / 2, 1.5)}>+</button>
              <span>{Math.round(view.scale * 100)}%</span>
              <button aria-label="Zoom out" onClick={() => zoomAt(viewport.width / 2, viewport.height / 2, 1 / 1.5)}>−</button>
              <button aria-label="Reset view" onClick={() => setView({ scale: 1, x: 0, y: 0 })}>Fit</button>
            </div>

            {cursorPoint && (
              <div className="cursor-mark" style={{ left: `${cursorPoint.left}px`, top: `${cursorPoint.top}px` }} />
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
              <div className="refining-badge">Stitching GWC tiles…</div>
            )}
            {refining && (
              <div className="refining-badge">Preview · refining to full resolution…</div>
            )}
            {irFallback && (
              <div className="refining-badge">No daylight imagery — infrared fallback</div>
            )}
            {cloudBlank && (
              <div className="refining-badge">No imagery for this frame — night or gap</div>
            )}
          </div>
          <div className="map-footer">
            <span>
              {cursor
                ? `${cursor.lat.toFixed(2)}°N  ${cursor.lon.toFixed(2)}°E`
                : `${BBOX[3].toFixed(1)}°N — ${BBOX[1].toFixed(1)}°N`}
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
            <p className="hint">Higher resolutions take longer on first load. Frames are cached in this browser.</p>
            <label className="field">
              <span>Rendering</span>
              <select value={tiled ? 'tiles' : 'full'} onChange={(event) => setTiled(event.target.value === 'tiles')}>
                <option value="full">Full image · one WMS frame</option>
                <option value="tiles">Tiles · GWC WMTS mosaic</option>
              </select>
            </label>
            <p className="hint">
              {tiled
                ? 'Cloud layer is stitched from GeoWebCache tiles (not rate-limited); the browser HTTP cache stores them.'
                : 'One WMS frame per layer. Switch to tiles to dodge the WMS rate limit.'}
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
