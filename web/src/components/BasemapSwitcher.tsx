import { BASEMAPS } from '../lib/basemap'

/**
 * The little basemap dropdown both map surfaces (trip page + atlas) float
 * over their canvas. Pure view: the owner keeps the state and does the
 * persist + setStyle work.
 */
export function BasemapSwitcher({
  value,
  onChange,
}: {
  value: string
  onChange: (name: string) => void
}) {
  return (
    <label className="map-style-switcher">
      <span className="map-style-label">basemap</span>
      <select aria-label="Basemap style" value={value} onChange={(e) => onChange(e.target.value)}>
        {value === '' && (
          <option value="" disabled>
            Custom
          </option>
        )}
        {BASEMAPS.map((b) => (
          <option key={b.name} value={b.name}>
            {b.label}
          </option>
        ))}
      </select>
    </label>
  )
}
