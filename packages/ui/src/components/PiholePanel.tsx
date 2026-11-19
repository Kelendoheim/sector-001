import type { PiholeView } from "../lib/infra.js";
import { Bar } from "./Bar.js";
import { Readout } from "./Readout.js";

/** Pi-hole DNS summary. Read-only; aggregates only. */
export function PiholePanel({ views }: { views: PiholeView[] }) {
  return (
    <section aria-labelledby="pihole-h">
      <h2 id="pihole-h">DNS filtering</h2>
      <div className="grid">
        {views.map((v) => (
          <article className="panel" key={v.id} data-down={v.blocking === false || undefined}>
            <h3>Pi-hole</h3>
            <Readout label="Blocking" value={v.blocking === undefined ? undefined : v.blocking ? "enabled" : "disabled"} />
            <Readout label="Queries today" value={v.queries} />
            <Readout label="Blocked" value={v.blockedPct} unit="%" />
            <Bar label={`${v.id} blocked share`} value={v.blockedPct} warnAt={101} critAt={101} />
            {v.gravity !== undefined ? <Readout label="Blocklist domains" value={v.gravity.toLocaleString("en-US")} /> : null}
            {v.clientsActive !== undefined ? <Readout label="Active clients" value={v.clientsActive} unit={v.clientsTotal !== undefined ? `of ${v.clientsTotal}` : undefined} /> : null}
          </article>
        ))}
      </div>
    </section>
  );
}
