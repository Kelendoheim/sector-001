import type { AlertEvent } from "@sector-001/core";

export function AlertBanner({ alerts }: { alerts: AlertEvent[] }) {
  if (alerts.length === 0)
    return <div className="banner" data-state="clear" role="status"><strong>All systems nominal.</strong></div>;
  const worst = alerts.find((a) => a.severity === "critical") ?? alerts[0]!;
  return (
    <div className="banner" data-state={worst.severity} role="alert">
      <ul>
        {alerts.map((a) => (
          <li key={`${a.ruleId}|${a.source}|${a.metric}`}>
            <strong>{a.message}</strong>
            <span className="banner__plain">{a.plain}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}
