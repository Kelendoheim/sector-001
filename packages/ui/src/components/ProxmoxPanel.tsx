import { humanUptime, type ProxmoxView } from "../lib/infra.js";
import { Bar } from "./Bar.js";
import { Readout } from "./Readout.js";

/** Proxmox VE hypervisor view. Read-only: no start/stop controls exist. */
export function ProxmoxPanel({ view }: { view: ProxmoxView }) {
  return (
    <section aria-labelledby="pve-h">
      <h2 id="pve-h">Proxmox</h2>
      <div className="grid">
        {view.nodes.map((n) => (
          <article className="panel" key={n.name} data-down={n.state !== "up" || undefined}>
            <h3>{n.name}</h3>
            <Readout label="Status" value={n.state === "up" ? "online" : "offline"} />
            {n.cpu !== undefined ? (<><Readout label="CPU" value={n.cpu} unit="%" /><Bar label={`${n.name} CPU`} value={n.cpu} warnAt={70} critAt={85} /></>) : null}
            {n.memory !== undefined ? (<><Readout label="Memory" value={n.memory} unit="%" /><Bar label={`${n.name} memory`} value={n.memory} warnAt={75} critAt={90} /></>) : null}
            {n.uptimeS !== undefined ? <Readout label="Uptime" value={humanUptime(n.uptimeS)} /> : null}
          </article>
        ))}
        {view.storage.length > 0 || view.running !== undefined ? (
          <article className="panel">
            <h3>Guests and storage</h3>
            {view.running !== undefined ? <Readout label="Guests running" value={view.running} /> : null}
            {view.stopped !== undefined ? <Readout label="Guests stopped" value={view.stopped} /> : null}
            {view.storage.map((s) => (
              <div key={s.name}><Readout label={`Storage ${s.name}`} value={s.used} unit="%" /><Bar label={`storage ${s.name}`} value={s.used} warnAt={80} critAt={90} /></div>
            ))}
          </article>
        ) : null}
      </div>
      {view.guests.length > 0 ? (
        <ul className="chips" aria-label="Guests">
          {view.guests.map((g) => (
            <li key={g.name} data-state={g.state === "running" ? "up" : "idle"}><span className="chips__name">{g.name}</span><span className="chips__state">{g.state}</span></li>
          ))}
        </ul>
      ) : null}
    </section>
  );
}
