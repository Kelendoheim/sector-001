/** Thin client for the daemon command API. Params are sent once, at propose; confirm carries only the hash. */
import type { ParamsDescriptor } from "@sector-001/core";
/** `params` is absent when talking to an older daemon; the UI then offers raw JSON only. */
export interface CommandInfo { adapter: string; command: string; description: string; physical: boolean; risk: string; allowed: boolean; params?: ParamsDescriptor }
export interface Proposal { id: string; summary: string; expiresAt: number; requiresConfirm: boolean; paramsHash: string; status?: string; result?: CmdResult }
export interface CmdResult { ok: boolean; message?: string }
export interface Outcome { id: string; status: string; result?: CmdResult; replayed?: boolean }
export interface AuditEntry { ts: number; event: string; adapter: string; command: string; outcome: string; actor: string; id?: string; params?: unknown }
export interface ApiOpts { token?: string; fetchImpl?: typeof fetch }

export const storedToken = (): string | undefined => {
  try { return new URLSearchParams(location.search).get("token") ?? localStorage.getItem("sector-token") ?? undefined; } catch { return undefined; }
};

export const remainingSeconds = (expiresAt: number, now: number) => Math.max(0, Math.ceil((expiresAt - now) / 1000));

async function req<T>(method: "GET" | "POST", url: string, body: unknown, o: ApiOpts): Promise<T> {
  const token = o.token ?? storedToken();
  const res = await (o.fetchImpl ?? fetch)(url, {
    method,
    headers: { ...(body !== undefined ? { "content-type": "application/json" } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const json = (await res.json().catch(() => ({}))) as T & { error?: string; message?: string };
  if (!res.ok) throw new Error(json.error ?? `http_${res.status}`);
  return json;
}

export const api = {
  list: (o: ApiOpts = {}) => req<{ commands: CommandInfo[] }>("GET", "/api/commands", undefined, o),
  propose: (b: { adapter: string; command: string; params: Record<string, unknown> }, o: ApiOpts = {}) => req<Proposal>("POST", "/api/commands/propose", b, o),
  confirm: (id: string, paramsHash: string, o: ApiOpts = {}) => req<Outcome>("POST", `/api/commands/${encodeURIComponent(id)}/confirm`, { paramsHash }, o),
  reject: (id: string, o: ApiOpts = {}) => req<Outcome>("POST", `/api/commands/${encodeURIComponent(id)}/reject`, {}, o),
  audit: (limit: number, o: ApiOpts = {}) => req<{ entries: AuditEntry[] }>("GET", `/api/audit?limit=${limit}`, undefined, o),
};
