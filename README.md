# AERIAL

A small browser prototype that shows current clouds and precipitation over France, using
EUMETSAT's **MTG‑I / FCI** open data through the anonymous EUMETView WMS (no API key).

```bash
npm install
npm run dev
```

## What it does

- Renders a fixed France view with EUMETView's Natural Earth basemap (`backgrounds:ne_background`).
- Overlays two WMS GetMap products, both at 10‑minute cadence:
  - `mtg_fd:rgb_cloudtype` (or true colour / cloud phase / fog)
  - `mtg_fd:h40b` — blended FCI / low‑Earth‑orbit microwave precipitation
- Optional native-resolution mode: `VIS0.6 HRFI · native` fetches a cropped GeoTIFF
  (`format=image/geotiff`, ~0.5 km, about 6 MB for France) and processes its pixel values in a
  Web Worker with `geotiff.js` — a histogram-based contrast stretch, no API key and no HDF5 parsing.
  First render takes ~40 s; later loads come from the browser cache. Precipitation still comes from
  the rendered `h40b` PNG.
- Scrubs back up to 12 hours frame by frame, with play/pause and arrow‑key stepping.
- Estimates mean cloud advection in the browser from the two latest IR10.5 µm frames
  (`mtg_fd:ir105_hrfi`) and shifts the image forward up to 60 minutes as a demonstration of local
  nowcasting. IR is used for motion because static terrain dominates true-colour RGB.
- Shows a crosshair at your browser location (with a fallback message if geolocation is denied)
  and a coordinate readout under the cursor.
- Zoom and pan: mouse wheel / pinch to zoom, drag / two-finger drag to pan, double-click / double-tap
  to zoom in, plus +/−/Fit buttons. The coordinate readout and location crosshair follow the view.
- Selectable image resolution: 800×850, 1600×1700 (default) or 2400×2550. The service renders
  these on demand, so the first load at higher resolution is slower.
- Caches downloaded frames in the browser via the Cache API, with a 100-frame / 80 MB cap and a
  clear-cache control. The latest-frame timestamp from `GetCapabilities` is also kept for 5 minutes.
  Reloads therefore reuse frames instead of re-requesting them.

## How the data is reached

`src/lib/wms.js` builds plain WMS 1.3.0 `GetMap` URLs against
`https://view.eumetsat.int/geoserver/ows`, using `CRS:84`, a France bounding box, and a `time`
parameter. The latest available frame comes from the layer's `time` dimension `default` value in
`GetCapabilities`. The WMS sends `Access-Control-Allow-Origin: *`, so the images can be drawn
into a canvas without a server or proxy.

No raw Level‑1C processing happens here — EUMETSAT already performs radiometric calibration and
colour enhancement for these rendered products.

## Caveats

- This is a prototype, not a forecast service. The extrapolation is a global pixel shift.
- True colour needs visible light and is therefore only useful during daytime.
- Satellite data is not Creative Commons: EUMETSAT terms require credit (`©EUMETSAT <year>`)
  and personal / non‑commercial use. See [data policy](https://www.eumetsat.int/legal-framework/data-policy)
  and [terms of use](https://www.eumetsat.int/about-us/terms-use).
