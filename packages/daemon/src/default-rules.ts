import type { Rule } from "@sector-001/core";

/** Default rule pack. Themed text first; the plain text always carries the real numbers. */
export const DEFAULT_RULES: Rule[] = [
  { id: "mem-high", metric: "*.memory.used_pct", when: { op: ">", value: 90 }, clearWhen: { op: "<", value: 85 }, forMs: 0, severity: "critical",
    message: "Warning: hull breach on {metric} \u2014 memory at {value}{unit}",
    plain: "{source} {metric} is {value}{unit}, above 90%" },
  { id: "cpu-high", metric: "*.cpu.used_pct", when: { op: ">", value: 85 }, clearWhen: { op: "<", value: 75 }, forMs: 10000, severity: "warning",
    message: "Engines running hot: {metric} at {value}{unit}", plain: "{source} {metric} is {value}{unit}, above 85% for 10s" },
  { id: "disk-high", metric: "*.disk.used_pct", when: { op: ">", value: 90 }, clearWhen: { op: "<", value: 85 }, forMs: 0, severity: "warning",
    message: "Cargo bay nearly full: {metric} at {value}{unit}", plain: "{source} {metric} is {value}{unit}, above 90%" },
  { id: "adapter-down", metric: "adapter.up", when: { op: "==", value: false }, forMs: 15000, severity: "warning",
    message: "Sensor array offline: {source}", plain: "Integration {source} has failed its checks for 15s" },
  { id: "unifi-device-down", metric: "unifi.device.*.state", when: { op: "==", value: "down" }, forMs: 30000, severity: "warning",
    message: "Subspace relay offline: {metric}", plain: "{source} {metric} has been offline for 30s" },
  { id: "unifi-cpu-high", metric: "unifi.device.*.cpu.used_pct", when: { op: ">", value: 90 }, clearWhen: { op: "<", value: 80 }, forMs: 60000, severity: "caution",
    message: "Network core running hot: {metric} at {value}{unit}", plain: "{source} {metric} is {value}{unit}, above 90% for 60s" },
  { id: "litterrobot-waste-high", metric: "litterrobot.waste_pct", when: { op: ">=", value: 80 }, clearWhen: { op: "<", value: 70 }, forMs: 0, severity: "warning",
    message: "Waste containment nearing capacity: {metric} at {value}{unit}", plain: "{source} litter-robot waste drawer is {value}{unit}, at or above 80%" },
  { id: "litterrobot-offline", metric: "litterrobot.online", when: { op: "==", value: false }, forMs: 300000, severity: "caution",
    message: "Feline care unit out of contact: {source}", plain: "{source} litter-robot has been offline for 5 minutes" },
  { id: "node-ctr-down", metric: "*.container.state", when: { op: "==", value: "down" }, forMs: 0, severity: "warning",
    message: "Life support offline: {metric}", plain: "{source} {metric} reports down" },
  { id: "ctr-down", metric: "docker.container.*.state", when: { op: "==", value: "down" }, forMs: 0, severity: "warning",
    message: "Life support offline: {metric}", plain: "{source} {metric} reports down" },
];
