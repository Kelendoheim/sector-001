import { shortDuration, stateLabel, type RoborockView } from "../lib/roborock.js";
import { Bar } from "./Bar.js";
import { Readout } from "./Readout.js";

/** Roborock vacuum: read-only status and consumables. No map, no commands. */
export function RoborockPanel({ views }: { views: RoborockView[] }) {
  return (
    <section aria-labelledby="roborock-h">
      <h2 id="roborock-h">Robot vacuum</h2>
      <div className="grid">
        {views.map((v) => {
          const fault = (v.error ?? 0) > 0 || v.needsLogin;
          return (
            <article className="panel" key={v.id} data-down={fault || undefined}>
              <h3>Roborock</h3>
              {v.needsLogin ? <p role="alert">{v.loginMessage ?? "Roborock session expired: run roborock-login on the host, then restart the sidecar"}</p> : null}
              <Readout label="State" value={v.state === undefined ? undefined : stateLabel(v.state)} />
              <Readout label="Battery" value={v.battery} unit={v.charging ? "% (charging)" : "%"} />
              <Bar label={`${v.id} battery`} value={v.battery} warnAt={101} critAt={101} />
              {v.error !== undefined ? <Readout label="Error code" value={v.error === 0 ? "none" : v.error} /> : null}
              {v.areaM2 !== undefined ? <Readout label="Last clean area" value={v.areaM2} unit="m\u00b2" /> : null}
              {v.durationS !== undefined ? <Readout label="Last clean time" value={shortDuration(v.durationS)} /> : null}
              {v.consumables.length > 0 ? (
                <ul aria-label="Consumables remaining" className="list">
                  {v.consumables.map((c) => (
                    <li key={c.name}>
                      <Readout label={c.label} value={c.pct} unit="% left" />
                      <Bar label={`${c.label} remaining`} value={c.pct} warnAt={101} critAt={101} />
                    </li>
                  ))}
                </ul>
              ) : null}
              {v.ageS !== undefined && v.ageS > 300 ? <Readout label="Data age" value={shortDuration(v.ageS)} /> : null}
            </article>
          );
        })}
      </div>
    </section>
  );
}
