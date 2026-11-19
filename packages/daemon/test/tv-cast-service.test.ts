import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AuditLog } from "../src/commands/audit.js";
import { CommandService } from "../src/commands/service.js";
import { buildAdapters } from "../src/registry.js";
import { parseConfig } from "../src/config.js";

const TOKEN = "tok-SECRET-12345678";
let dir = "";
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function svc(yaml: string) {
  dir = mkdtempSync(join(tmpdir(), "svc-"));
  const cfg = parseConfig(yaml, { T: TOKEN });
  const adapters = buildAdapters(cfg, true);
  const audit = new AuditLog(join(dir, "audit.log"), { secrets: [TOKEN] });
  const policy = Object.fromEntries(cfg.adapters.filter((c) => c.commands).map((c) => [c.id, c.commands!]));
  return { s: new CommandService({ mode: "live", adapters, policy, audit }), audit };
}
const base = `mode: live\nserver: { token: "0123456789abcdef0123" }\nadapters:\n`;
const tv = (cmds: string) => `  - { id: tv, kind: samsung-tv, host: 127.0.0.1, token: "\${T}", mac: "AA:BB:CC:DD:EE:FF", insecureTls: true${cmds} }\n`;
const cast = (cmds: string) => `  - { id: cast, kind: cast, devices: [{ host: 127.0.0.1, label: Lounge }]${cmds} }\n`;

describe("TV and Cast through the command framework", () => {
  it("a read-only config exposes no commands and refuses every proposal", async () => {
    const { s } = svc(base + tv("") + cast(""));
    for (const [a, c, p] of [["tv", "tv.key", { key: "mute" }], ["tv", "tv.power-off", {}], ["cast", "cast.stop", { device: "Lounge" }]] as const) {
      const r = await s.propose({ adapter: a, command: c, params: p, actor: "t" });
      expect(r).toMatchObject({ ok: false, status: 404 });
    }
  });
  it("enabled but not allow-listed is refused; allow-listed physical commands always need a confirm", async () => {
    const on = (allow: string) => `, commands: { enabled: true, allow: [${allow}] }`;
    const { s } = svc(base + tv(on("tv.key")) + cast(on("cast.mute")));
    expect(await s.propose({ adapter: "tv", command: "tv.power-off", params: {}, actor: "t" })).toMatchObject({ ok: false, status: 403, error: "not_allowed" });
    const ok = await s.propose({ adapter: "tv", command: "tv.key", params: { key: "mute" }, actor: "t" });
    expect(ok).toMatchObject({ ok: true, value: { requiresConfirm: true, status: "pending" } });
    expect(await s.propose({ adapter: "tv", command: "tv.key", params: { key: "KEY_FACTORY" }, actor: "t" })).toMatchObject({ ok: false, status: 400, error: "invalid_params" });
    expect(await s.propose({ adapter: "cast", command: "cast.mute", params: { device: "Nope", muted: true }, actor: "t" })).toMatchObject({ ok: false, status: 400 });
  });
  it("a failed run reports fixed text and the token never reaches the audit log", async () => {
    const { s, audit } = svc(base + tv(", controlPort: 1, commands: { enabled: true, allow: [tv.key] }"));
    const p = await s.propose({ adapter: "tv", command: "tv.key", params: { key: "home" }, actor: "t" });
    if (!p.ok) throw new Error("propose failed");
    const c = await s.confirm(p.value.id, { actor: "t" });
    expect(c).toMatchObject({ ok: true, value: { status: "failed" } });
    expect(JSON.stringify(c)).not.toContain(TOKEN);
    expect(readFileSync(audit.path, "utf8")).not.toContain(TOKEN);
  });
});
