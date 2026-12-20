// A deliberately small local nowcast: estimate the mean advection of the
// cloud field between two consecutive frames, then shift the latest frame.
// This is an illustration, not a meteorological product.
// Runs inside motion.worker.js, so it uses OffscreenCanvas rather than a DOM canvas.

function grayscale(image, width, height) {
  const canvas = new OffscreenCanvas(width, height)
  const ctx = canvas.getContext('2d', { willReadFrequently: true })
  ctx.drawImage(image, 0, 0, width, height)
  const { data } = ctx.getImageData(0, 0, width, height)
  const out = new Float32Array(width * height)
  for (let i = 0; i < out.length; i++) {
    out[i] = 0.299 * data[i * 4] + 0.587 * data[i * 4 + 1] + 0.114 * data[i * 4 + 2]
  }
  return out
}

export function estimateMotion(previous, current, search = 16) {
  // Keep enough resolution that a 10-minute displacement is larger than a pixel.
  const width = 400
  const height = 425
  const a = grayscale(previous, width, height)
  const b = grayscale(current, width, height)

  let best = { dx: 0, dy: 0, cost: Infinity }
  const margin = search + 2
  for (let dy = -search; dy <= search; dy += 2) {
    for (let dx = -search; dx <= search; dx += 2) {
      let cost = 0
      let count = 0
      for (let y = margin; y < height - margin; y += 3) {
        for (let x = margin; x < width - margin; x += 3) {
          const value = a[y * width + x] - b[(y + dy) * width + (x + dx)]
          cost += Math.abs(value)
          count++
        }
      }
      cost /= count
      if (cost < best.cost) best = { dx, dy, cost }
    }
  }
  // Report the shift in source-image pixels, not downsampled grid pixels.
  return {
    dx: Math.round(best.dx * (imageWidth(previous) / width)),
    dy: Math.round(best.dy * (imageHeight(previous) / height)),
    cost: best.cost,
  }
}

function imageWidth(image) {
  return image.naturalWidth || image.width
}

function imageHeight(image) {
  return image.naturalHeight || image.height
}
