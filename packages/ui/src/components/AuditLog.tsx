import { useCallback, useEffect, useState } from "react";
import { api, type AuditEntry } from "../lib/commands.js";

/** Recent command audit entries (newest first). Renders nothing if the daemon has no command framework. */
export function AuditLog({ limit = 20, fetchImpl }: { limit?: number; fetchImpl?: typeof fetch }) {
  const [entries, setEntries] = useState<AuditEntry[] | null>(null);
  const load = useCallback(() => { api.audit(limit, { fetchImpl }).then((r) => setEntries(r.entries)).catch(() => setEntries(null)); }, [limit, fetchImpl]);
  useEffect(() => { load(); }, [load]);
  if (entries === null) return null;
  return (
    <section aria-labelledby="audit-h" className="auditlog">
      <h2 id="audit-h">Command audit</h2>
      <button type="button" className="cmdbtn" onClick={load}>Refresh</button>
      {entries.length === 0 ? <p className="log__empty">No commands recorded.</p> : (
        <ol className="log" aria-label="Command audit log">
          {entries.map((e, i) => (
            <li key={`${e.ts}-${i}`} data-state={e.outcome.startsWith("denied") || e.outcome === "failed" ? "denied" : "ok"}>
              <time dateTime={new Date(e.ts).toISOString()}>{new Date(e.ts).toISOString().slice(11, 19)}Z</time>
              <span className="log__state">{e.event}</span>
              <span className="log__msg">{e.adapter}.{e.command} — {e.outcome} <span className="muted">({e.actor})</span></span>
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}
