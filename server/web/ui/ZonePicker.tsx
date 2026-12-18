import { useId } from "react";
import { cities } from "../../src/calendar/cities";
const zones = [...new Set(["UTC", ...Object.values(cities), ...(Intl.supportedValuesOf?.("timeZone") ?? [])])];
export function ZonePicker({ label, value, change }: { label: string; value: string; change: (s: string) => void }) {
  const id = useId();
  return (
    <label className="field">
      {label}
      <input className="input" list={id} value={value} onChange={(e) => change(cities[e.target.value] ?? e.target.value)} />
      <datalist id={id}>
        {zones.map((z) => (
          <option key={z} value={z}>
            {Object.keys(cities)
              .filter((c) => cities[c] === z)
              .join(" ")}
          </option>
        ))}
      </datalist>
    </label>
  );
}
