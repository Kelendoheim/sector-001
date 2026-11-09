import { Bar } from "./components/Bar.js";
import { Pill } from "./components/Pill.js";
import { Readout } from "./components/Readout.js";
import { Sparkline } from "./components/Sparkline.js";
import { AlertBanner } from "./components/AlertBanner.js";
import { AlertLog } from "./components/AlertLog.js";
import { selectNodes, type State } from "./lib/store.js";
import { useStream } from "./lib/useStream.js";

const num = (s: State, source: string, metric: string) => {
  const v = s.readings.get(`${source}|${metric}`)?.value;
  return typeof v === "number" ? v : undefined;
};

export function Dashboard({ state }: { state: State }) {
  const nodes = selectNodes(state);
  const active = [...state.active.values()];
  const src = [...state.readings.values()][0]?.source ?? "sim";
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
                    <h3>{n.id.replace("node", "Node ")}</h3>
                    <Readout label="Container" value={n.container ?? "--"} />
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
        <section aria-labelledby="net-h">
          <h2 id="net-h">Network</h2>
          <div className="grid grid--small">
            <article className="panel"><Readout label="DNS blocked" value={num(state, src, "dns.queries_blocked_pct")} unit="%" /></article>
            <article className="panel"><Readout label="WAN latency" value={num(state, src, "net.wan.latency_ms")} unit="ms" /></article>
          </div>
        </section>
        <section aria-labelledby="log-h">
          <h2 id="log-h">Event log</h2>
          <AlertLog alerts={state.alerts.slice(0, 12)} />
        </section>
      </main>
    </div>
  );
}

export function App() { return <Dashboard state={useStream()} />; }
