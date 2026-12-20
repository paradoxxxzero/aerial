// Persistent cache for WMS frames. The Cache API keeps the actual PNG bytes
// across reloads; a small localStorage index handles eviction and stats.

const CACHE_NAME = 'aerial-images-v1'
const INDEX_KEY = 'aerial:image-cache-index'
const MAX_ENTRIES = 100
const MAX_BYTES = 80 * 1024 * 1024

const inflight = new Map()
let cachePromise

function readIndex() {
  try {
    const value = JSON.parse(localStorage.getItem(INDEX_KEY))
    return Array.isArray(value) ? value : []
  } catch {
    return []
  }
}

function writeIndex(index) {
  try {
    localStorage.setItem(INDEX_KEY, JSON.stringify(index))
  } catch {
    // storage disabled — caching degrades to in-memory only
  }
}

async function getCache() {
  if (typeof caches === 'undefined') return null
  if (!cachePromise) cachePromise = caches.open(CACHE_NAME)
  return cachePromise
}

async function trim(cache) {
  let index = readIndex()
  let total = index.reduce((sum, entry) => sum + (entry.size || 0), 0)
  while (index.length > MAX_ENTRIES || total > MAX_BYTES) {
    const oldest = index.shift()
    if (!oldest) break
    await cache.delete(oldest.url).catch(() => {})
    total -= oldest.size || 0
  }
  writeIndex(index)
}

async function toImage(blob) {
  if (typeof createImageBitmap === 'function') return createImageBitmap(blob)
  const objectUrl = URL.createObjectURL(blob)
  return new Promise((resolve, reject) => {
    const image = new Image()
    image.onload = () => resolve(image)
    image.onerror = reject
    image.src = objectUrl
  })
}

async function fetchCached(url) {
  const cache = await getCache()
  if (cache) {
    try {
      const cached = await cache.match(url)
      if (cached) return await cached.blob()
    } catch {
      // a corrupt entry should not block a fresh download
    }
  }

  const response = await fetch(url, { mode: 'cors' })
  if (!response.ok) throw new Error(`Request failed: ${response.status}`)
  const blob = await response.blob()

  if (cache) {
    try {
      await cache.put(url, new Response(blob, { headers: { 'Content-Type': blob.type || 'application/octet-stream' } }))
      const index = readIndex().filter((entry) => entry.url !== url)
      index.push({ url, size: blob.size })
      writeIndex(index)
      await trim(cache)
    } catch {
      // quota or private mode — the data still renders
    }
  }
  return blob
}

function cached(url, transform) {
  if (!url) return Promise.resolve(null)
  if (!inflight.has(url)) {
    const promise = transform(url).finally(() => inflight.delete(url))
    inflight.set(url, promise)
  }
  return inflight.get(url)
}

export function loadImage(url) {
  return cached(url, async (target) => toImage(await fetchCached(target)))
}

export function loadBytes(url) {
  return cached(url, async (target) => (await fetchCached(target)).arrayBuffer())
}

export function getCacheStats() {
  const index = readIndex()
  return {
    entries: index.length,
    bytes: index.reduce((sum, entry) => sum + (entry.size || 0), 0),
  }
}

export async function clearImageCache() {
  inflight.clear()
  cachePromise = null
  try {
    if (typeof caches !== 'undefined') await caches.delete(CACHE_NAME)
  } catch {
    // ignore
  }
  writeIndex([])
}
