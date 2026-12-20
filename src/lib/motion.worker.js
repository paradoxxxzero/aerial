// Estimates mean cloud advection between two consecutive IR frames off the
// main thread, so moving the "predict" slider never blocks the UI.
import { estimateMotion } from './nowcast.js'

self.onmessage = async ({ data }) => {
  const { id, previousBuffer, currentBuffer } = data
  try {
    const [previous, current] = await Promise.all([
      createImageBitmap(new Blob([previousBuffer])),
      createImageBitmap(new Blob([currentBuffer])),
    ])
    const motion = estimateMotion(previous, current)
    previous.close()
    current.close()
    self.postMessage({ id, ...motion })
  } catch (error) {
    self.postMessage({ id, error: String(error) })
  }
}
