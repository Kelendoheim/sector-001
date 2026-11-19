import { Bar } from "./components/Bar.js";
import { Pill } from "./components/Pill.js";
import { Readout } from "./components/Readout.js";
import { Sparkline } from "./components/Sparkline.js";
import { AlertBanner } from "./components/AlertBanner.js";
import { AlertLog } from "./components/AlertLog.js";
import { selectAdapters, selectContainers, selectIrrigation, selectMedia, selectNetwork, selectNodes, type State } from "./lib/store.js";
import { useStream } from "./lib/useStream.js";

const num = (s: State, source: string, metric: string) => {
  const v = s.readings.get(`${source}|${metric}`)?.value;
  return typeof v === "number" ? v : undefined;
};

/** "node2" -> "Node 2"; any other host name is capitalized as given. */
const label = (id: string) => { const m = /^node(\d+)$/.exec(id); return m ? `Node ${m[1]}` : id.charAt(0).toUpperCase() + id.slice(1); };

export function Dashboard({ state }: { state: State }) {
  const nodes = selectNodes(state);
  const containers = selectContainers(state);
  const adapters = selectAdapters(state);
  const net = selectNetwork(state);
  const media = selectMedia(state);
  const irr = selectIrrigation(state);
  const hasNet = [...state.readings.values()].some((r) => r.metric.startsWith("dns.") || r.metric.startsWith("net."));
  const active = [...state.active.values()];
  const src = [...state.readings.values()].find((r) => r.metric.startsWith("dns.") || r.metric.startsWith("net."))?.source ?? "sim";
  const status = !state.connected ? "offline" : active.length ? "alert" : "nominal";
  return (
    <div className="frame" data-status={status}>
      <header className="frame__top">
        <div className="frame__cap" aria-hidden="true" />
        <h1>Sector 001</h1>
        <div className="frame__pills">
          <Pill tone={state.connected ? "blue" : "red"}>{state.connected ? "Link established" : "Link lost"}</Pill>
          {state.mode ? <Pill tone="violet">{state.mode} mode</Pill> : null}
        </div>
      </header>
      <aside className="frame__side" aria-hidden="true">
        <div className="elbow" /><div className="side__block side__block--a" /><div className="side__block side__block--b" /><div className="side__block side__block--c" />
      </aside>
      <main className="frame__main">
        <AlertBanner alerts={active} />
        <section aria-labelledby="nodes-h">
          <h2 id="nodes-h">Nodes</h2>
          {nodes.length === 0 ? <p className="muted">Waiting for telemetry.</p> : (
            <div className="grid">
              {nodes.map((n) => {
                const source = n.sources[0] ?? src;
                const cpuH = state.history.get(`${source}|${n.id}.cpu.used_pct`) ?? [];
                const memH = state.history.get(`${source}|${n.id}.memory.used_pct`) ?? [];
                const down = n.container === "down";
                return (
                  <article className="panel" key={n.id} data-down={down || undefined}>
                    <h3>{label(n.id)}</h3>
                    {n.container !== undefined ? <Readout label="Container" value={n.container} /> : null}
                    <div className="metric"><Readout label="CPU" value={n.cpu} unit="%" /><Sparkline label={`${n.id} CPU history`} points={cpuH} /></div>
                    <Bar label={`${n.id} CPU`} value={n.cpu} warnAt={70} critAt={85} />
                    <div className="metric"><Readout label="Memory" value={n.memory} unit="%" /><Sparkline label={`${n.id} memory history`} points={memH} /></div>
                    <Bar label={`${n.id} memory`} value={n.memory} warnAt={75} critAt={90} />
                    <div className="metric"><Readout label="Disk" value={n.disk} unit="%" /></div>
                    <Bar label={`${n.id} disk`} value={n.disk} warnAt={80} critAt={92} />
                  </article>
                );
              })}
            </div>
          )}
        </section>
        {containers.length > 0 ? (
          <section aria-labelledby="ctr-h">
            <h2 id="ctr-h">Containers</h2>
            <ul className="chips">
              {containers.map((c) => (
                <li key={`${c.source}|${c.name}`} data-state={c.state}><span className="chips__name">{c.name}</span><span className="chips__state">{c.state}</span></li>
              ))}
            </ul>
          </section>
        ) : null}
        {net.devices.length > 0 || net.clients.total !== undefined ? (
          <section aria-labelledby="gear-h">
            <h2 id="gear-h">Network gear</h2>
            <div className="grid">
              {net.devices.map((d) => (
                <article className="panel" key={d.name} data-down={d.state !== "up" || undefined}>
                  <h3>{d.name}</h3>
                  <Readout label="Status" value={d.state === "up" ? "online" : "offline"} />
                  {d.cpu !== undefined ? <Readout label="CPU" value={d.cpu} unit="%" /> : null}
                  {d.rx !== undefined ? <Readout label="Down" value={d.rx} unit="Mbps" /> : null}
                  {d.tx !== undefined ? <Readout label="Up" value={d.tx} unit="Mbps" /> : null}
                </article>
              ))}
              {net.clients.total !== undefined ? (
                <article className="panel">
                  <h3>Clients</h3>
                  <Readout label="Clients" value={net.clients.total} />
                  <Readout label="Wired" value={net.clients.wired} />
                  <Readout label="Wireless" value={net.clients.wireless} />
                  {net.clients.guest ? <Readout label="Guest" value={net.clients.guest} /> : null}
                  {net.updatable ? <Readout label="Updates" value={net.updatable} unit="available" /> : null}
                </article>
              ) : null}
            </div>
          </section>
        ) : null}
        {media.tv || media.cast.length > 0 ? (
          <section aria-labelledby="media-h">
            <h2 id="media-h">Media</h2>
            <div className="grid">
              {media.tv ? (
                <article className="panel" data-down={!media.tv.online || undefined}>
                  <h3>{media.tv.modelClass === "frame" ? "Frame TV" : "TV"}</h3>
                  <Readout label="Power" value={media.tv.power ?? (media.tv.online ? "on" : "off")} />
                </article>
              ) : null}
              {media.cast.map((c) => (
                <article className="panel" key={c.name} data-down={!c.online || undefined}>
                  <h3>{c.name}</h3>
                  <Readout label="Status" value={c.online ? "online" : "offline"} />
                  {c.type ? <Readout label="Type" value={c.type === "hub" ? "Hub" : "Chromecast"} /> : null}
                </article>
              ))}
            </div>
          </section>
        ) : null}
        {irr ? (
          <section aria-labelledby="irr-h">
            <h2 id="irr-h">Irrigation</h2>
            <div className="grid">
              <article className="panel" data-down={irr.online === false || undefined}>
                <h3>Sprinklers</h3>
                <Readout label="Controller" value={irr.online === false ? "offline" : "online"} />
                <Readout label="Zones running" value={irr.zonesActive} />
                <Readout label="Rain delay" value={irr.rainDelay} unit={irr.rainDelay === 1 ? "day" : "days"} />
                {irr.rainSensor !== undefined ? <Readout label="Rain sensor" value={irr.rainSensor ? "wet" : "dry"} /> : null}
                <p className="muted">Read-only: this panel cannot start or stop watering.</p>
              </article>
            </div>
            {irr.zones.length > 0 ? (
              <ul className="chips" aria-label="Zones">
                {irr.zones.map((z) => (
                  <li key={z.n} data-state={z.running ? "up" : "idle"}><span className="chips__name">Zone {z.n}</span><span className="chips__state">{z.running ? "running" : "idle"}</span></li>
                ))}
              </ul>
            ) : null}
          </section>
        ) : null}
        {adapters.length > 0 ? (
          <section aria-labelledby="int-h">
            <h2 id="int-h">Integrations</h2>
            <ul className="chips">
              {adapters.map((a) => (
                <li key={a.id} data-state={a.up ? "up" : "down"}><span className="chips__name">{a.id}</span><span className="chips__state">{a.up ? "online" : "offline"}</span></li>
              ))}
            </ul>
          </section>
        ) : null}
        {hasNet ? (
        <section aria-labelledby="net-h">
          <h2 id="net-h">Network</h2>
          <div className="grid grid--small">
            <article className="panel"><Readout label="DNS blocked" value={num(state, src, "dns.queries_blocked_pct")} unit="%" /></article>
            <article className="panel"><Readout label="WAN latency" value={num(state, src, "net.wan.latency_ms")} unit="ms" /></article>
          </div>
        </section>
        ) : null}
        <section aria-labelledby="log-h">
          <h2 id="log-h">Event log</h2>
          <AlertLog alerts={state.alerts.slice(0, 12)} />
        </section>
      </main>
    </div>
  );
}

export function App() { return <Dashboard state={useStream()} />; }
