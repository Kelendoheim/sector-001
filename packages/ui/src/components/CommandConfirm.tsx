import { useEffect, useId, useRef, useState } from "react";
import { ParamsForm } from "./ParamsForm.js";
import { api, remainingSeconds, type CommandInfo, type Proposal } from "../lib/commands.js";

const FOCUSABLE = "button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex='-1'])";

export interface CommandConfirmProps {
  proposal: Proposal;
  onConfirm: () => void;
  onCancel: () => void;
  busy?: boolean;
  error?: string;
  now?: () => number;
}

/** Modal confirm step. Focus starts on Cancel (the safe choice), Tab is trapped, Esc cancels, focus returns to the opener. */
export function CommandConfirm({ proposal, onConfirm, onCancel, busy, error, now = Date.now }: CommandConfirmProps) {
  const ref = useRef<HTMLDivElement>(null);
  const [, tick] = useState(0);
  const titleId = useId(); const descId = useId();
  const left = remainingSeconds(proposal.expiresAt, now());
  const expired = left === 0;

  useEffect(() => { const t = setInterval(() => tick((n) => n + 1), 1000); return () => clearInterval(t); }, []);
  useEffect(() => {
    const opener = document.activeElement as HTMLElement | null;
    ref.current?.querySelector<HTMLElement>("[data-autofocus]")?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") { e.preventDefault(); onCancel(); return; }
      if (e.key !== "Tab" || !ref.current) return;
      const els = [...ref.current.querySelectorAll<HTMLElement>(FOCUSABLE)];
      if (els.length === 0) { e.preventDefault(); return; }
      const first = els[0]!; const last = els[els.length - 1]!; const active = document.activeElement;
      if (!ref.current.contains(active)) { e.preventDefault(); first.focus(); }
      else if (e.shiftKey && active === first) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && active === last) { e.preventDefault(); first.focus(); }
    };
    document.addEventListener("keydown", onKey);
    return () => { document.removeEventListener("keydown", onKey); opener?.focus?.(); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return (
    <div className="cmdmodal__backdrop">
      <div ref={ref} className="cmdmodal" role="dialog" aria-modal="true" aria-labelledby={titleId} aria-describedby={descId}>
        <h2 id={titleId} className="cmdmodal__title">Confirm command</h2>
        <p id={descId} className="cmdmodal__summary">{proposal.summary}</p>
        <p className="cmdmodal__timer">{expired ? "Expired" : `Expires in ${left} s`}</p>
        {expired ? <p role="status" className="cmdmodal__note">This request expired. Cancel and propose it again.</p> : null}
        {error ? <p role="alert" className="cmdmodal__error">{error}</p> : null}
        <div className="cmdmodal__actions">
          <button type="button" className="cmdbtn cmdbtn--cancel" data-autofocus onClick={onCancel}>Cancel</button>
          <button type="button" className="cmdbtn cmdbtn--confirm" disabled={expired || busy} onClick={onConfirm}>{busy ? "Confirming…" : "Confirm"}</button>
        </div>
      </div>
    </div>
  );
}

/** Lists enabled commands and runs propose -> modal -> confirm. Renders nothing if the daemon has no enabled commands. */
export function CommandPanel({ fetchImpl }: { fetchImpl?: typeof fetch }) {
  const [cmds, setCmds] = useState<CommandInfo[]>([]);
  const [active, setActive] = useState<CommandInfo | null>(null);
  const [formBusy, setFormBusy] = useState(false);
  const [formError, setFormError] = useState<string>();
  const [proposal, setProposal] = useState<Proposal | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [note, setNote] = useState<string>();
  const o = { fetchImpl };

  useEffect(() => { let live = true; api.list(o).then((r) => live && setCmds(r.commands.filter((c) => c.allowed))).catch(() => {}); return () => { live = false; }; }, []); // eslint-disable-line react-hooks/exhaustive-deps

  if (cmds.length === 0) return null;

  const propose = async (c: CommandInfo, params: Record<string, unknown>) => {
    setError(undefined); setNote(undefined); setFormError(undefined); setFormBusy(true);
    try {
      const p = await api.propose({ adapter: c.adapter, command: c.command, params }, o);
      setActive(null);
      if (p.requiresConfirm) setProposal(p); else setNote(p.result?.message ?? "Done.");
    } catch (e) {
      // The daemon is authoritative: show its refusal and keep the form open so the values can be corrected.
      if (active) setFormError(`Refused: ${(e as Error).message}`); else setNote(`Refused: ${(e as Error).message}`);
    } finally { setFormBusy(false); }
  };
  /** Commands with a known empty parameter list go straight to the confirm step; everything else gets the form. */
  const open = (c: CommandInfo) => {
    setNote(undefined); setFormError(undefined);
    const d = c.params;
    if (d && d.supported && Object.keys(d.properties).length === 0 && !d.hasRules) { void propose(c, {}); return; }
    setActive(c);
  };
  const confirm = async () => {
    if (!proposal) return;
    setBusy(true); setError(undefined);
    try {
      const r = await api.confirm(proposal.id, proposal.paramsHash, o);
      setProposal(null); setNote(`${r.status}${r.result?.message ? `: ${r.result.message}` : ""}`);
    } catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  };
  const cancel = () => { const p = proposal; setProposal(null); setError(undefined); if (p) api.reject(p.id, o).catch(() => {}); };

  return (
    <section aria-labelledby="cmd-h" className="cmdpanel">
      <h2 id="cmd-h">Commands</h2>
      <ul className="chips">
        {cmds.map((c) => (
          <li key={`${c.adapter}.${c.command}`} data-state={c.physical ? "idle" : "up"}>
            <span className="chips__name">{c.adapter}</span>
            <button type="button" className="cmdbtn" aria-label={`Propose ${c.adapter} ${c.command}`} title={c.description} onClick={() => open(c)}>{c.command}{c.physical ? " (physical)" : ""}</button>
          </li>
        ))}
      </ul>
      {active ? <ParamsForm key={`${active.adapter}.${active.command}`} commandLabel={`${active.adapter} ${active.command}`} descriptor={active.params ?? { type: "object", properties: {}, required: [], supported: false, hasRules: false }}
        busy={formBusy} error={formError} onSubmit={(p) => void propose(active, p)} onCancel={() => { setActive(null); setFormError(undefined); }} /> : null}
      {note ? <p role="status" className="muted">{note}</p> : null}
      {proposal ? <CommandConfirm proposal={proposal} busy={busy} error={error} onConfirm={confirm} onCancel={cancel} /> : null}
    </section>
  );
}
