import { useEffect, useRef, useState } from 'react'
import {
  BBOX,
  CLOUD_LAYERS,
  DEFAULT_RESOLUTION,
  PRECIP_LAYER,
  PRECIP_STYLE,
  RAW_LAYER,
  RAW_SIZE,
  RESOLUTIONS,
  STEP_MS,
  fetchLatestTime,
  formatTime,
  getLegendUrl,
  getMapUrl,
  lonLatToPixel,
  pixelToLonLat,
} from './lib/wms.js'
import { clearImageCache, getCacheStats, loadBytes, loadImage } from './lib/imageCache.js'
import { estimateMotion } from './lib/nowcast.js'

const MAX_BACK = 72 // 12 hours at 10-minute steps
const MAX_FUTURE = 6 // 1 hour ahead
const MOTION_LAYER = 'mtg_fd:ir105_hrfi' // IR brightness temperature: clouds stand out from terrain

function useImage(url) {
  const [state, setState] = useState({ image: null, error: null })
  useEffect(() => {
    let alive = true
    setState({ image: null, error: null })
    if (!url) return () => { alive = false }
    loadImage(url)
      .then((image) => alive && setState({ image, error: null }))
      .catch((error) => alive && setState({ image: null, error: error.message }))
    return () => { alive = false }
  }, [url])
  return state
}

function useRawImage(url, workerRef, requestIdRef) {
  const [state, setState] = useState({ image: null, error: null, pending: false })
  useEffect(() => {
    let alive = true
    setState({ image: null, error: null, pending: Boolean(url) })
    if (!url) return () => { alive = false }

    loadBytes(url).then((buffer) => {
      const worker = workerRef.current
      if (!alive || !worker) return
      const id = ++requestIdRef.current
      const onMessage = (event) => {
        if (event.data.id !== id) return
        worker.removeEventListener('message', onMessage)
        if (!alive) return
        if (event.data.error) {
          setState({ image: null, error: event.data.error, pending: false })
        } else {
          setState({ image: event.data.bitmap, error: null, pending: false })
        }
      }
      worker.addEventListener('message', onMessage)
      worker.postMessage({ id, buffer }, [buffer])
    }).catch((error) => {
      if (alive) setState({ image: null, error: error.message, pending: false })
    })

    return () => { alive = false }
  }, [url, workerRef, requestIdRef])
  return state
}

export default function App() {
  const canvasRef = useRef(null)
  const workerRef = useRef(null)
  const rawRequestIdRef = useRef(0)
  const [latest, setLatest] = useState(null)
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
  const [cacheStats, setCacheStats] = useState(() => getCacheStats())

  const resolution = RESOLUTIONS.find((item) => item.id === resolutionId) || RESOLUTIONS[1]
  const { width, height } = resolution
  const mapSize = { width, height }

  useEffect(() => {
    fetchLatestTime()
      .then(setLatest)
      .catch((error) => setBootError(error.message))
  }, [])

  useEffect(() => {
    try {
      localStorage.setItem('aerial:resolution', resolutionId)
    } catch {
      // ignore
    }
  }, [resolutionId])

  useEffect(() => {
    const worker = new Worker(new URL('./lib/geotiff.worker.js', import.meta.url), { type: 'module' })
    workerRef.current = worker
    return () => {
      worker.terminate()
      workerRef.current = null
    }
  }, [])

  const frameTime = latest ? new Date(latest.getTime() - offset * STEP_MS) : null
  const displayTime = frameTime ? new Date(frameTime.getTime() + future * STEP_MS) : null
  const previousTime = frameTime ? new Date(frameTime.getTime() - STEP_MS) : null

  const isRaw = cloud === 'raw_vis06'
  const baseUrl = getMapUrl('backgrounds:ne_background,backgrounds:ne_boundary_lines_land', null, mapSize)
  const cloudUrl = cloud !== 'none' && !isRaw && frameTime ? getMapUrl(cloud, frameTime, mapSize) : null
  const rawUrl = isRaw && frameTime
    ? getMapUrl(RAW_LAYER, frameTime, { ...RAW_SIZE, format: 'image/geotiff', transparent: false })
    : null
  const precipUrl = precipOn && frameTime
    ? getMapUrl(PRECIP_LAYER, frameTime, { ...mapSize, styles: PRECIP_STYLE })
    : null
  const motionCurrentUrl = future > 0 && frameTime ? getMapUrl(MOTION_LAYER, frameTime, mapSize) : null
  const previousCloudUrl = future > 0 && previousTime ? getMapUrl(MOTION_LAYER, previousTime, mapSize) : null
  const legendUrl = getLegendUrl(PRECIP_LAYER, PRECIP_STYLE)

  const base = useImage(baseUrl)
  const clouds = useImage(cloudUrl)
  const raw = useRawImage(rawUrl, workerRef, rawRequestIdRef)
  const precip = useImage(precipUrl)
  const previous = useImage(previousCloudUrl)
  const motionCurrent = useImage(motionCurrentUrl)
  const legend = useImage(precipOn ? legendUrl : null)
  const cloudImage = isRaw ? raw.image : clouds.image

  useEffect(() => {
    setCacheStats(getCacheStats())
  }, [base.image, clouds.image, raw.image, precip.image])

  useEffect(() => {
    if (future === 0 || !previous.image || !motionCurrent.image) {
      setMotion(null)
      return
    }
    setMotion(estimateMotion(previous.image, motionCurrent.image))
  }, [future, previous.image, motionCurrent.image])

  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas) return
    const ctx = canvas.getContext('2d')
    ctx.clearRect(0, 0, width, height)
    if (base.image) ctx.drawImage(base.image, 0, 0, width, height)

    const steps = future > 0 && motion ? future : 0
    const dx = steps ? motion.dx * steps : 0
    const dy = steps ? motion.dy * steps : 0
    const fade = steps ? Math.pow(0.92, steps) : 1

    if (cloudImage && cloud !== 'none') {
      ctx.save()
      ctx.globalAlpha = cloudOpacity * fade
      ctx.drawImage(cloudImage, dx, dy, width, height)
      ctx.restore()
    }
    if (precip.image && precipOn) {
      ctx.save()
      ctx.globalAlpha = precipOpacity * fade
      ctx.drawImage(precip.image, dx, dy, width, height)
      ctx.restore()
    }
  }, [base.image, cloudImage, precip.image, cloud, cloudOpacity, precipOpacity, future, motion, width, height])

  useEffect(() => {
    if (!playing) return undefined
    const id = setInterval(() => setOffset((value) => (value >= MAX_BACK ? 0 : value + 1)), 800)
    return () => clearInterval(id)
  }, [playing])

  useEffect(() => {
    const onKey = (event) => {
      if (event.target instanceof HTMLInputElement || event.target instanceof HTMLSelectElement) return
      if (event.key === 'ArrowLeft') setOffset((value) => Math.min(MAX_BACK, value + 1))
      if (event.key === 'ArrowRight') setOffset((value) => Math.max(0, value - 1))
      if (event.code === 'Space') {
        event.preventDefault()
        setPlaying((value) => !value)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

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

  function handleMouseMove(event) {
    const rect = event.currentTarget.getBoundingClientRect()
    const x = ((event.clientX - rect.left) / rect.width) * width
    const y = ((event.clientY - rect.top) / rect.height) * height
    setCursor(pixelToLonLat(x, y, mapSize))
  }

  const ready = base.image && (cloud === 'none' || cloudImage) && (!precipOn || precip.image)
  const imageError = base.error || (isRaw ? raw.error : clouds.error) || precip.error
  const locationPoint = location ? lonLatToPixel(location.lon, location.lat, mapSize) : null
  const cursorPoint = cursor ? lonLatToPixel(cursor.lon, cursor.lat, mapSize) : null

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
          <div className="map-frame" onMouseMove={handleMouseMove} onMouseLeave={() => setCursor(null)}>
            <canvas ref={canvasRef} width={width} height={height} />
            {!ready && !imageError && !bootError && (
              <div className="loading">
                {isRaw && raw.pending
                  ? 'Fetching and rendering native-resolution frame — first load can take ~40 s…'
                  : 'Loading satellite frames…'}
              </div>
            )}
            {(imageError || bootError) && (
              <div className="loading error">{bootError || imageError}</div>
            )}

            {cursorPoint && (
              <div
                className="cursor-mark"
                style={{ left: `${(cursorPoint.x / width) * 100}%`, top: `${(cursorPoint.y / height) * 100}%` }}
              />
            )}
            {crosshair && locationPoint && (
              <div
                className="location-mark"
                style={{ left: `${(locationPoint.x / width) * 100}%`, top: `${(locationPoint.y / height) * 100}%` }}
              >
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
          </div>
          <div className="map-footer">
            <span>
              {cursor
                ? `${cursor.lat.toFixed(2)}°N  ${cursor.lon.toFixed(2)}°E`
                : `${BBOX[3].toFixed(1)}°N — ${BBOX[1].toFixed(1)}°N`}
            </span>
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
              <span>Cloud imagery</span>
              <select value={cloud} onChange={(event) => setCloud(event.target.value)}>
                {CLOUD_LAYERS.map((layer) => (
                  <option key={layer.id} value={layer.id}>{layer.label}</option>
                ))}
              </select>
            </label>
            <p className="hint">{CLOUD_LAYERS.find((layer) => layer.id === cloud)?.note}</p>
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
            {legend.image && <img className="legend" src={legendUrl} alt="Precipitation intensity legend" />}
          </div>

          <div className="control-block">
            <h2>Timeline</h2>
            <div className="time-row">
              <strong>{formatTime(frameTime)}</strong>
              <span>{offset === 0 ? 'NOW' : `−${offset * 10} min`}</span>
            </div>
            <input className="timeline" type="range" min="0" max={MAX_BACK} value={offset}
              onChange={(event) => { setOffset(Number(event.target.value)); setPlaying(false) }} />
            <div className="button-row">
              <button onClick={() => setOffset((value) => Math.min(MAX_BACK, value + 6))}>−1 h</button>
              <button onClick={() => setOffset((value) => Math.max(0, value - 1))}>◀</button>
              <button className="primary" onClick={() => setPlaying((value) => !value)}>
                {playing ? 'Pause' : 'Play'}
              </button>
              <button onClick={() => setOffset((value) => Math.min(MAX_BACK, value + 1))}>▶</button>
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
