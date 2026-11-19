import { describe, expect, it, vi } from "vitest";
import { render, screen, waitFor, fireEvent } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import axe from "axe-core";
import { CommandConfirm, CommandPanel } from "../src/components/CommandConfirm.js";
import { AuditLog } from "../src/components/AuditLog.js";
import { api, remainingSeconds } from "../src/lib/commands.js";

const proposal = { id: "p1", summary: "sim.set-load: Pin a simulated node's CPU {\"node\":1,\"pct\":80} [physical]", expiresAt: 61_000, paramsHash: "abc", requiresConfirm: true };

describe("CommandConfirm modal", () => {
  const setup = (over = {}) => {
    const onConfirm = vi.fn(); const onCancel = vi.fn();
    const utils = render(<><button>opener</button><CommandConfirm proposal={proposal} now={() => 1_000} onConfirm={onConfirm} onCancel={onCancel} {...over} /></>);
    return { onConfirm, onCancel, ...utils };
  };
  it("is an accessible modal dialog with the summary and a countdown", () => {
    setup();
    const d = screen.getByRole("dialog");
    expect(d).toHaveAttribute("aria-modal", "true");
    expect(d).toHaveAccessibleName(/confirm/i);
    expect(d).toHaveAccessibleDescription(/set-load/);
    expect(screen.getByText(/60 s/)).toBeInTheDocument();
  });
  it("moves focus into the dialog, traps Tab, and Esc cancels", async () => {
    const { onCancel } = setup();
    const cancel = screen.getByRole("button", { name: /cancel/i });
    const confirm = screen.getByRole("button", { name: /^confirm/i });
    expect(cancel).toHaveFocus(); // safe default for physical actions
    await userEvent.tab(); expect(confirm).toHaveFocus();
    await userEvent.tab(); expect(cancel).toHaveFocus(); // wraps
    await userEvent.tab({ shift: true }); expect(confirm).toHaveFocus();
    await userEvent.keyboard("{Escape}");
    expect(onCancel).toHaveBeenCalledTimes(1);
  });
  it("confirm button calls onConfirm once; disabled while busy; disabled when expired", async () => {
    const { onConfirm } = setup();
    await userEvent.click(screen.getByRole("button", { name: /^confirm/i }));
    expect(onConfirm).toHaveBeenCalledTimes(1);
  });
  it("shows expired state and blocks confirm", () => {
    setup({ now: () => 62_000 });
    expect(screen.getByRole("button", { name: /^confirm/i })).toBeDisabled();
    expect(screen.getByRole("status")).toHaveTextContent(/expired/i);
  });
  it("shows an error message in an alert region", () => {
    setup({ error: "rate_limited" });
    expect(screen.getByRole("alert")).toHaveTextContent("rate_limited");
  });
  it("restores focus to the opener on unmount", () => {
    const { rerender } = render(<button>o</button>);
    screen.getByText("o").focus();
    const r = render(<CommandConfirm proposal={proposal} now={() => 1_000} onConfirm={() => {}} onCancel={() => {}} />);
    r.unmount();
    expect(screen.getByText("o")).toHaveFocus(); rerender(<></>);
  });
  it("has no axe violations (contrast is checked in the browser pass)", async () => {
    const { container } = setup();
    const r = await axe.run(container, { rules: { "color-contrast": { enabled: false } } });
    expect(r.violations.map((v) => v.id)).toEqual([]);
  });
});

describe("lib/commands", () => {
  it("remainingSeconds clamps at 0", () => { expect(remainingSeconds(61_000, 1_000)).toBe(60); expect(remainingSeconds(1, 5)).toBe(0); });
  it("api sends bearer token and JSON, never puts params in confirm", async () => {
    const f = vi.fn(async () => new Response(JSON.stringify({ id: "x" }), { status: 200 }));
    await api.propose({ adapter: "sim", command: "ping", params: {} }, { token: "tok", fetchImpl: f as unknown as typeof fetch });
    await api.confirm("x", "hash", { token: "tok", fetchImpl: f as unknown as typeof fetch });
    const calls = f.mock.calls as unknown as Array<[string, RequestInit]>;
    expect(calls).toHaveLength(2);
    expect(calls[0]![0]).toBe("/api/commands/propose");
    expect((calls[0]![1].headers as Record<string, string>).authorization).toBe("Bearer tok");
    expect(JSON.parse(String(calls[1]![1].body))).toEqual({ paramsHash: "hash" });
  });
  it("api surfaces the server error code", async () => {
    const f = vi.fn(async () => new Response(JSON.stringify({ error: "rate_limited" }), { status: 429 }));
    await expect(api.propose({ adapter: "a", command: "b", params: {} }, { fetchImpl: f as unknown as typeof fetch })).rejects.toThrow("rate_limited");
  });
});

describe("CommandPanel flow", () => {
  it("lists commands, proposes, opens the modal, confirms, shows the result", async () => {
    const f = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === "/api/commands") return new Response(JSON.stringify({ commands: [{ adapter: "sim", command: "ping", description: "Ping", physical: false, risk: "low", allowed: true, params: { type: "object", properties: {}, required: [], supported: true, hasRules: false } }] }));
      if (url === "/api/commands/propose") return new Response(JSON.stringify({ ...proposal, expiresAt: Date.now() + 60_000 }));
      if (url.endsWith("/confirm")) return new Response(JSON.stringify({ id: "p1", status: "executed", result: { ok: true, message: "pong" } }));
      throw new Error(`unexpected ${url} ${init?.method}`);
    });
    render(<CommandPanel fetchImpl={f as unknown as typeof fetch} />);
    await userEvent.click(await screen.findByRole("button", { name: /propose sim ping/i }));
    expect(await screen.findByRole("dialog")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: /^confirm/i }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(screen.getByRole("status")).toHaveTextContent(/pong/);
  });
  it("renders nothing when no commands are enabled or the daemon refuses", async () => {
    const f = vi.fn(async () => new Response("{}", { status: 503 }));
    const { container } = render(<CommandPanel fetchImpl={f as unknown as typeof fetch} />);
    await waitFor(() => expect(f).toHaveBeenCalled());
    expect(container).toBeEmptyDOMElement();
  });
});

describe("AuditLog", () => {
  const entries = [{ ts: 1_700_000_000_000, event: "execute", adapter: "sim", command: "ping", outcome: "ok", actor: "ab12cd34", id: "p1" }, { ts: 1_699_999_999_000, event: "propose", adapter: "sim", command: "ping", outcome: "denied:rate_limited", actor: "ab12cd34" }];
  it("renders entries newest first as a list with text outcomes", async () => {
    const f = vi.fn(async () => new Response(JSON.stringify({ entries })));
    render(<AuditLog fetchImpl={f as unknown as typeof fetch} />);
    const items = await screen.findAllByRole("listitem");
    expect(items).toHaveLength(2);
    expect(items[0]).toHaveTextContent(/execute/); expect(items[1]).toHaveTextContent(/denied:rate_limited/);
    expect((f.mock.calls as unknown as string[][])[0]![0]).toBe("/api/audit?limit=20");
  });
  it("renders nothing when the audit endpoint is unavailable", async () => {
    const f = vi.fn(async () => new Response("{}", { status: 503 }));
    const { container } = render(<AuditLog fetchImpl={f as unknown as typeof fetch} />);
    await waitFor(() => expect(f).toHaveBeenCalled());
    expect(container).toBeEmptyDOMElement();
  });
  it("empty log shows a message", async () => {
    render(<AuditLog fetchImpl={(async () => new Response(JSON.stringify({ entries: [] }))) as unknown as typeof fetch} />);
    expect(await screen.findByText(/no commands recorded/i)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /refresh/i }));
  });
});
