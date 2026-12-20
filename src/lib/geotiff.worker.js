// Renders a single-band WMS GeoTIFF (VIS0.6 HRFI) into an ImageBitmap.
// The stretch is derived from the frame's own histogram so it adapts to
// daylight conditions without any server-side processing.
import { fromArrayBuffer } from 'geotiff'

function percentile(histogram, fraction) {
  const total = histogram.reduce((sum, count) => sum + count, 0)
  const target = total * fraction
  let seen = 0
  for (let value = 0; value < 256; value++) {
    seen += histogram[value]
    if (seen >= target) return value
  }
  return 255
}

self.onmessage = async ({ data }) => {
  const { id, buffer } = data
  try {
    const tiff = await fromArrayBuffer(buffer)
    const image = await tiff.getImage()
    const width = image.getWidth()
    const height = image.getHeight()
    const rasters = await image.readRasters({ interleave: false })
    const values = rasters[0]

    const histogram = new Uint32Array(256)
    for (let i = 0; i < values.length; i++) {
      const value = Math.max(0, Math.min(255, Math.round(values[i])))
      histogram[value]++
    }
    // Stretch to a high percentile: p99 clips the brightest ~1% of pixels
    // (cloud tops) to flat white, erasing their texture. p99.9 keeps the
    // gradation while still expanding the useful range.
    const low = percentile(histogram, 0.02)
    const high = Math.max(low + 1, percentile(histogram, 0.999))
    const span = high - low

    const lookup = new Uint8Array(256)
    for (let value = 0; value < 256; value++) {
      const t = Math.min(1, Math.max(0, (value - low) / span))
      lookup[value] = Math.round(255 * Math.pow(t, 0.95))
    }

    const rgba = new Uint8ClampedArray(width * height * 4)
    for (let i = 0; i < values.length; i++) {
      const grey = lookup[Math.max(0, Math.min(255, Math.round(values[i])))]
      const pixel = i * 4
      rgba[pixel] = grey
      rgba[pixel + 1] = grey
      rgba[pixel + 2] = Math.min(255, grey + 4) // very slight cool tint
      rgba[pixel + 3] = 255
    }

    const canvas = new OffscreenCanvas(width, height)
    canvas.getContext('2d').putImageData(new ImageData(rgba, width, height), 0, 0)
    const bitmap = canvas.transferToImageBitmap()
    self.postMessage({ id, bitmap, width, height, low, high }, [bitmap])
  } catch (error) {
    self.postMessage({ id, error: String(error) })
  }
}
