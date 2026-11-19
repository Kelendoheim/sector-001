import type { AlertEvent, Rule } from "@sector-001/core";
import type { CommandService } from "./service.js";

/**
 * Lets a firing rule invoke an adapter command. Every gate must pass:
 *   rule.allowAutomation === true, the command is allow-listed on an enabled adapter,
 *   and irrigation commands additionally need rule.allowIrrigation === true.
 * Everything, including denials, lands in the audit log under actor `rule:<id>`.
 */
export class Automation {
  private readonly byId = new Map<string, Rule>();
  constructor(rules: Rule[], private readonly svc: CommandService, private readonly audit = svc.auditLog) { for (const r of rules) if (r.command) this.byId.set(r.id, r); }

  async handle(a: AlertEvent): Promise<void> {
    if (a.state !== "firing") return;
    const rule = this.byId.get(a.ruleId); const c = rule?.command;
    if (!rule || !c) return;
    const actor = `rule:${rule.id}`;
    if (rule.allowAutomation !== true) {
      this.audit.append({ event: "execute", adapter: c.adapter, command: c.command, outcome: "denied:automation_not_allowed", actor, params: c.params });
      return;
    }
    await this.svc.propose({ adapter: c.adapter, command: c.command, params: c.params ?? {}, actor, automation: { allowIrrigation: rule.allowIrrigation === true } });
  }
}
