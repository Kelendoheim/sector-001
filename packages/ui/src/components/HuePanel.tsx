import { Bar } from "./Bar.js";
import { Readout } from "./Readout.js";
import { selectHue } from "../lib/hue.js";
import type { State } from "../lib/store.js";

const pretty = (n: string) => n.replace(/-/g, " ");
const toF = (c: number) => Math.round((c * 9 / 5 + 32) * 10) / 10;

/** Lighting: read-only Hue panel. Renders nothing until a Hue adapter has reported. */
export function HuePanel({ state }: { state: State }) {
  const h = selectHue(state);
  if (!h) return null;
  return (
    <section aria-labelledby="hue-h">
      <h2 id="hue-h">Lighting</h2>
      <div className="grid">
        <article className="panel" data-down={(h.unreachable ?? 0) > 0 || undefined}>
          <h3>Lights</h3>
          <Readout label="On" value={h.lightsOn} unit={h.lightsTotal !== undefined ? `of ${h.lightsTotal}` : undefined} />
          <Readout label="Unreachable" value={h.unreachable} />
          {h.offlineLights.length > 0 ? <p className="muted">Offline: {h.offlineLights.map(pretty).join(", ")}</p> : null}
          <p className="muted">Read-only: this panel cannot switch or dim lights.</p>
        </article>
        {h.rooms.map((r) => (
          <article className="panel" key={r.name} data-down={(r.unreachable ?? 0) > 0 || undefined}>
            <h3>{pretty(r.name)}</h3>
            <Readout label="Lights on" value={r.on} unit={r.total !== undefined ? `of ${r.total}` : undefined} />
            <Readout label="Brightness" value={r.brightness} unit="%" />
            <Bar label={`${pretty(r.name)} brightness`} value={r.brightness} warnAt={101} critAt={101} />
            {r.unreachable ? <Readout label="Unreachable" value={r.unreachable} /> : null}
          </article>
        ))}
        {h.sensors.map((s) => (
          <article className="panel" key={s.name}>
            <h3>{pretty(s.name)}</h3>
            {s.temperature !== undefined ? <Readout label="Temperature" value={s.temperature} unit={`°C / ${toF(s.temperature)} °F`} /> : null}
            {s.motion !== undefined ? <Readout label="Motion" value={s.motion ? "detected" : "clear"} /> : null}
          </article>
        ))}
      </div>
      {h.batteries.length > 0 ? (
        <ul className="chips" aria-label="Battery levels">
          {h.batteries.map((b) => (
            <li key={b.name} data-state={b.pct < 20 ? "down" : "up"}><span className="chips__name">{pretty(b.name)}</span><span className="chips__state">{b.pct}%</span></li>
          ))}
        </ul>
      ) : null}
    </section>
  );
}
