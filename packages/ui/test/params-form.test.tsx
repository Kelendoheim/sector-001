import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import axe from "axe-core";
import { ParamsForm } from "../src/components/ParamsForm.js";
import { CommandPanel } from "../src/components/CommandConfirm.js";
import type { ParamsDescriptor } from "../src/lib/params.js";

const UUID = "123e4567-e89b-42d3-a456-426614174000";
const D: ParamsDescriptor = {
  type: "object", supported: true, hasRules: false, required: ["node", "pct", "mode", "id"],
  properties: {
    node: { type: "integer", minimum: 1, maximum: 8 }, pct: { type: "number", minimum: 0, maximum: 100, description: "CPU percent" },
    mode: { type: "string", enum: ["a", "b"] }, on: { type: "boolean" }, name: { type: "string", minLength: 1, maxLength: 20 }, id: { type: "string", format: "uuid" },
  },
};
const noAxeContrast = { rules: { "color-contrast": { enabled: false } } };

function Harness({ onSubmit = () => {}, d = D }: { onSubmit?: (p: Record<string, unknown>) => void; d?: ParamsDescriptor }) {
  return <ParamsForm commandLabel="sim set-load" descriptor={d} onSubmit={onSubmit} onCancel={() => {}} />;
}

describe("ParamsForm", () => {
  it("renders a labelled control of the right kind for each property", () => {
    render(<Harness />);
    expect(screen.getByLabelText(/^node/i)).toHaveAttribute("type", "range");
    expect(screen.getByLabelText(/^pct/i)).toHaveAttribute("type", "range");
    expect(screen.getByLabelText(/^mode/i).tagName).toBe("SELECT");
    expect(screen.getByLabelText(/^on\b/i)).toBeInTheDocument();
    expect(screen.getByLabelText(/^name/i)).toHaveAttribute("type", "text");
    expect(screen.getByLabelText(/^id/i)).toHaveAttribute("type", "text");
    expect(screen.getByRole("group", { name: /sim set-load/i })).toBeInTheDocument();
  });
  it("describes constraints through aria-describedby", () => {
    render(<Harness />);
    expect(screen.getByLabelText(/^pct/i)).toHaveAccessibleDescription(/required.*0 to 100.*CPU percent/i);
    expect(screen.getByLabelText(/^node/i)).toHaveAccessibleDescription(/whole number.*1 to 8/i);
  });
  it("blocks submit on invalid input, marks fields aria-invalid with the message, and focuses the first bad field", async () => {
    const onSubmit = vi.fn(); render(<Harness onSubmit={onSubmit} />);
    await userEvent.click(screen.getByRole("button", { name: /^propose/i }));
    expect(onSubmit).not.toHaveBeenCalled();
    const id = screen.getByLabelText(/^id/i);
    expect(id).toHaveAttribute("aria-invalid", "true");
    expect(id).toHaveAccessibleDescription(/required/i);
    expect(screen.getByLabelText(/^mode/i)).toHaveFocus(); // first invalid in DOM order (node/pct ranges are always valid)
  });
  it("submits typed params", async () => {
    const onSubmit = vi.fn(); render(<Harness onSubmit={onSubmit} />);
    await userEvent.selectOptions(screen.getByLabelText(/^mode/i), "b");
    await userEvent.type(screen.getByLabelText(/^id/i), UUID);
    await userEvent.type(screen.getByLabelText(/^name/i), "kitchen");
    await userEvent.click(screen.getByRole("button", { name: /^propose/i }));
    expect(onSubmit).toHaveBeenCalledWith({ node: 1, pct: 0, mode: "b", id: UUID, name: "kitchen" });
  });
  it("Enter in a field submits (arrow keys on a range are covered in the Playwright e2e; jsdom does not emulate them)", async () => {
    const onSubmit = vi.fn(); render(<Harness onSubmit={onSubmit} d={{ ...D, required: ["node"], properties: { node: D.properties.node! } }} />);
    const r = screen.getByLabelText(/^node/i); r.focus();
    fireEvent.change(r, { target: { value: "3" } });
    expect(r).toHaveValue("3");
    await userEvent.keyboard("{Enter}");
    expect(onSubmit).toHaveBeenCalledWith({ node: 3 });
  });
  it("has an 'advanced: raw JSON' fallback that is collapsed by default and, once edited, wins", async () => {
    const onSubmit = vi.fn(); render(<Harness onSubmit={onSubmit} d={{ ...D, required: [], properties: { node: { type: "integer", minimum: 1, maximum: 8 } } }} />);
    const sum = screen.getByText(/advanced: raw json/i);
    expect(sum.closest("details")).not.toHaveAttribute("open");
    await userEvent.click(sum);
    const ta = screen.getByLabelText(/raw json/i);
    await userEvent.clear(ta); await userEvent.click(ta); await userEvent.paste('{"node": 5}');
    await userEvent.click(screen.getByRole("button", { name: /^propose/i }));
    expect(onSubmit).toHaveBeenCalledWith({ node: 5 });
  });
  it("rejects invalid raw JSON with an accessible error and does not submit", async () => {
    const onSubmit = vi.fn(); render(<Harness onSubmit={onSubmit} d={{ ...D, required: [], properties: {} }} />);
    await userEvent.click(screen.getByText(/advanced: raw json/i));
    const ta = screen.getByLabelText(/raw json/i);
    await userEvent.clear(ta); await userEvent.click(ta); await userEvent.paste("[1,2]");
    await userEvent.click(screen.getByRole("button", { name: /^propose/i }));
    expect(onSubmit).not.toHaveBeenCalled();
    expect(ta).toHaveAttribute("aria-invalid", "true"); expect(ta).toHaveAccessibleDescription(/json object/i);
  });
  it("unsupported schema: raw JSON only, opened, with a note that the server validates", () => {
    render(<Harness d={{ ...D, supported: false, properties: {}, required: [] }} />);
    expect(screen.getByLabelText(/raw json/i)).toBeVisible();
    expect(screen.getByText(/server validates/i)).toBeInTheDocument();
  });
  it("has no axe violations (contrast is checked in the browser pass), including with errors showing", async () => {
    const { container } = render(<Harness />);
    expect((await axe.run(container, noAxeContrast)).violations.map((v) => v.id)).toEqual([]);
    await userEvent.click(screen.getByRole("button", { name: /^propose/i }));
    expect((await axe.run(container, noAxeContrast)).violations.map((v) => v.id)).toEqual([]);
  });
});

const info = (over = {}) => ({ adapter: "sim", command: "set-load", description: "Pin CPU", physical: true, risk: "medium", allowed: true, params: { ...D, required: ["node", "pct"], properties: { node: D.properties.node!, pct: D.properties.pct! } }, ...over });
describe("CommandPanel with params form", () => {
  const mk = (cmds: unknown[]) => {
    const f = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === "/api/commands") return new Response(JSON.stringify({ commands: cmds }));
      if (url === "/api/commands/propose") return new Response(JSON.stringify({ id: "p1", summary: "sim.set-load {}", expiresAt: Date.now() + 60_000, paramsHash: "h", requiresConfirm: true, body: init?.body }));
      throw new Error(`unexpected ${url}`);
    });
    return f;
  };
  it("a command with params opens the form, then sends typed params on Propose", async () => {
    const f = mk([info()]);
    render(<CommandPanel fetchImpl={f as unknown as typeof fetch} />);
    await userEvent.click(await screen.findByRole("button", { name: /propose sim set-load/i }));
    await userEvent.keyboard("{Tab}"); // stays inside the page; form is present
    expect(screen.getByRole("group", { name: /sim set-load/i })).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: /^propose$/i }));
    expect(await screen.findByRole("dialog")).toBeInTheDocument();
    const call = (f.mock.calls as unknown as Array<[string, RequestInit]>).find((c) => c[0] === "/api/commands/propose")!;
    expect(JSON.parse(String(call[1].body))).toEqual({ adapter: "sim", command: "set-load", params: { node: 1, pct: 0 } });
  });
  it("a command without params proposes immediately (no form)", async () => {
    const f = mk([info({ command: "ping", physical: false, params: { type: "object", properties: {}, required: [], supported: true, hasRules: false } })]);
    render(<CommandPanel fetchImpl={f as unknown as typeof fetch} />);
    await userEvent.click(await screen.findByRole("button", { name: /propose sim ping/i }));
    expect(await screen.findByRole("dialog")).toBeInTheDocument();
  });
  it("an older daemon without `params` falls back to raw JSON", async () => {
    const f = mk([info({ params: undefined })]);
    render(<CommandPanel fetchImpl={f as unknown as typeof fetch} />);
    await userEvent.click(await screen.findByRole("button", { name: /propose sim set-load/i }));
    await waitFor(() => expect(screen.getByLabelText(/raw json/i)).toBeVisible());
  });
  it("server refusal (authoritative) is shown in an alert and the form stays open", async () => {
    const f = vi.fn(async (url: string) => (url === "/api/commands" ? new Response(JSON.stringify({ commands: [info()] })) : new Response(JSON.stringify({ error: "invalid_params" }), { status: 400 })));
    render(<CommandPanel fetchImpl={f as unknown as typeof fetch} />);
    await userEvent.click(await screen.findByRole("button", { name: /propose sim set-load/i }));
    await userEvent.click(screen.getByRole("button", { name: /^propose$/i }));
    expect(await screen.findByRole("alert")).toHaveTextContent(/invalid_params/);
    expect(screen.getByRole("group", { name: /sim set-load/i })).toBeInTheDocument();
  });
});
