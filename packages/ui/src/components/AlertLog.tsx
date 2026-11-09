import type { AlertEvent } from "@sector-001/core";

export function AlertLog({ alerts }: { alerts: AlertEvent[] }) {
  if (alerts.length === 0) return <p className="log__empty">No events recorded.</p>;
  return (
    <ol className="log" aria-label="Event log">
      {alerts.map((a) => (
        <li key={a.id} data-severity={a.severity} data-state={a.state}>
          <time dateTime={new Date(a.at).toISOString()}>{new Date(a.at).toISOString().slice(11, 19)}Z</time>
          <span className="log__state">{a.state === "firing" ? a.severity : "resolved"}</span>
          <span className="log__msg">{a.message}</span>
        </li>
      ))}
    </ol>
  );
}
