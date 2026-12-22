import * as maplibregl from 'maplibre-gl'
import workerUrl from 'maplibre-gl/dist/maplibre-gl-worker.mjs?worker&url'
import 'maplibre-gl/dist/maplibre-gl.css'

// MapLibre 6 loads its web worker from a separate file. On its own it looks
// for that file beside its own module, where the Vite build does not put it,
// and a map then never finishes loading. The worker's URL is set here, once,
// before any component builds a map, so components import MapLibre from this
// module rather than from 'maplibre-gl'.
maplibregl.setWorkerUrl(workerUrl)

export { maplibregl }
export type { GeoJSONSource, Map as MLMap } from 'maplibre-gl'
