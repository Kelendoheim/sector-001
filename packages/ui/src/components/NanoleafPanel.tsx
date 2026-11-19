import { Bar } from "./Bar.js";
import { Readout } from "./Readout.js";
import { selectNanoleaf } from "../lib/nanoleaf.js";
import type { State } from "../lib/store.js";

/** Ambient panels: Nanoleaf status. Renders nothing until a Nanoleaf adapter has reported. Switching goes through the command panel when enabled. */
export function NanoleafPanel({ state }: { state: State }) {
  const n = selectNanoleaf(state);
  if (!n) return null;
  const down = n.online === false;
  return (
    <section aria-labelledby="nanoleaf-h">
      <h2 id="nanoleaf-h">Ambient panels</h2>
      <div className="grid">
        <article className="panel" data-down={down || undefined}>
          <h3>Nanoleaf</h3>
          <Readout label="Status" value={down ? "offline" : n.on === undefined ? "unknown" : n.on ? "on" : "off"} />
          <Readout label="Brightness" value={n.brightness} unit="%" />
          <Bar label="Nanoleaf brightness" value={n.brightness} warnAt={101} critAt={101} />
          <Readout label="Colour temperature" value={n.ct} unit="K" />
          <Readout label="Effect" value={n.effect} />
          <Readout label="Panels" value={n.panels} />
        </article>
      </div>
    </section>
  );
}
