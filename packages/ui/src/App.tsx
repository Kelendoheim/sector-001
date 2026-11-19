import { Bar } from "./components/Bar.js";
import { Pill } from "./components/Pill.js";
import { Readout } from "./components/Readout.js";
import { Sparkline } from "./components/Sparkline.js";
import { AlertBanner } from "./components/AlertBanner.js";
import { AlertLog } from "./components/AlertLog.js";
import { selectAdapters, selectContainers, selectCooks, selectIrrigation, selectLitterRobot, selectMedia, selectNetwork, selectNodes, type State } from "./lib/store.js";
import { HuePanel } from "./components/HuePanel.js";
import { selectPihole, selectProxmox } from "./lib/infra.js";
import { NanoleafPanel } from "./components/NanoleafPanel.js";
import { PiholePanel } from "./components/PiholePanel.js";
import { RoborockPanel } from "./components/RoborockPanel.js";
import { selectRoborock } from "./lib/roborock.js";
import { ProxmoxPanel } from "./components/ProxmoxPanel.js";
import { CommandPanel } from "./components/CommandConfirm.js";
import { AuditLog as CommandAudit } from "./components/AuditLog.js";
import { useStream } from "./lib/useStream.js";
import { useHistoryPrefill } from "./lib/history.js";

const num = (s: State, source: string, metric: string) => {
  const v = s.readings.get(`${source}|${metric}`)?.value;
  return typeof v === "number" ? v : undefined;
};

const toF = (c: number) => Math.round((c * 9 / 5 + 32) * 10) / 10;
const clock = (sec: number) => { const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60); return h ? `${h}h ${m}m` : `${m}m`; };


/** Seconds as a short age: "45s", "12m", "1h 30m", "2d 3h". */
export function ago(sec: number): string {
  if (sec < 60) return `${Math.round(sec)}s`;
  if (sec < 3600) return `${Math.floor(sec / 60)}m`;
  if (sec < 86400) { const m = Math.floor((sec % 3600) / 60); return `${Math.floor(sec / 3600)}h${m ? ` ${m}m` : ""}`; }
  const h = Math.floor((sec % 86400) / 3600); return `${Math.floor(sec / 86400)}d${h ? ` ${h}h` : ""}`;
}

/** "node2" -> "Node 2"; any other host name is capitalized as given. */
const label = (id: string) => { const m = /^node(\d+)$/.exec(id); return m ? `Node ${m[1]}` : id.charAt(0).toUpperCase() + id.slice(1); };

export function Dashboard({ state, merged = (_k, live) => live }: { state: State; merged?: (key: string, live: number[]) => number[] }) {
  const nodes = selectNodes(state);
  const containers = selectContainers(state);
  const adapters = selectAdapters(state);
  const net = selectNetwork(state);
  const media = selectMedia(state);
  const irr = selectIrrigation(state);
  const cooks = selectCooks(state);
  const litter = selectLitterRobot(state);
  const pihole = selectPihole(state); const pve = selectProxmox(state); const roborock = selectRoborock(state);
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
                const cpuH = merged(`${source}|${n.id}.cpu.used_pct`, state.history.get(`${source}|${n.id}.cpu.used_pct`) ?? []);
                const memH = merged(`${source}|${n.id}.memory.used_pct`, state.history.get(`${source}|${n.id}.memory.used_pct`) ?? []);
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
        {cooks.length > 0 ? (
          <section aria-labelledby="cook-h">
            <h2 id="cook-h">Cook</h2>
            <div className="grid">
              {cooks.map((c) => (
                <article className="panel panel--cook" key={`${c.source}|${c.n}`} data-reached={c.reached || undefined}>
                  <h3>Probe {c.n}</h3>
                  <div className="cook__big"><Readout label="Internal" value={c.internal} unit="°C" /></div>
                  {c.internal !== undefined ? <p className="muted cook__f">{toF(c.internal)} °F{c.target !== undefined ? ` of ${toF(c.target)} °F target` : ""}</p> : null}
                  <Bar label={`Probe ${c.n} progress to target`} value={c.progress} warnAt={90} critAt={100} />
                  {c.target !== undefined ? <Readout label="Target" value={c.target} unit="°C" /> : null}
                  {c.ambient !== undefined ? <Readout label="Ambient" value={c.ambient} unit="°C" /> : null}
                  <Readout label="State" value={c.reached ? "target reached" : c.state} />
                  {c.remaining !== undefined ? <Readout label="Remaining" value={clock(c.remaining)} /> : null}
                </article>
              ))}
            </div>
          </section>
        ) : null}
        {litter.length > 0 ? (
          <section aria-labelledby="litter-h">
            <h2 id="litter-h">Litter box</h2>
            <div className="grid">
              {litter.map((l) => (
                <article className="panel" key={l.id} data-down={!l.online || l.status === "drawer_full" || undefined}>
                  <h3>{label(l.id)}</h3>
                  <Readout label="Status" value={l.online ? (l.status ?? "unknown") : "offline"} />
                  {l.waste !== undefined ? (<><Readout label="Waste drawer" value={l.waste} unit="%" /><Bar label={`${l.id} waste drawer`} value={l.waste} warnAt={70} critAt={80} /></>) : null}
                  {l.litter !== undefined ? (<><Readout label="Litter" value={l.litter} unit="%" /><Bar label={`${l.id} litter`} value={100 - l.litter} warnAt={60} critAt={80} /></>) : null}
                  {l.cycles !== undefined ? <Readout label="Cycles since empty" value={l.cycles} /> : null}
                  {l.lastCleanAgeS !== undefined ? <Readout label="Last clean" value={`${ago(l.lastCleanAgeS)} ago`} /> : null}
                </article>
              ))}
            </div>
          </section>
        ) : null}
        <HuePanel state={state} />
        <NanoleafPanel state={state} />
        {pihole ? <PiholePanel views={pihole} /> : null}
        {pve ? <ProxmoxPanel view={pve} /> : null}
        {roborock ? <RoborockPanel views={roborock} /> : null}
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
        <CommandPanel /><CommandAudit />
        <section aria-labelledby="log-h">
          <h2 id="log-h">Event log</h2>
          <AlertLog alerts={state.alerts.slice(0, 12)} />
        </section>
      </main>
    </div>
  );
}

/** Only the series that have a sparkline are prefilled. */
const sparked = (r: { metric: string }) => /\.(cpu|memory)\.used_pct$/.test(r.metric);

export function App() {
  const state = useStream();
  const { merged } = useHistoryPrefill(state, { filter: sparked });
  return <Dashboard state={state} merged={merged} />;
}
