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
  { id: "cast-offline", metric: "cast.*.online", when: { op: "==", value: false }, clearWhen: { op: "==", value: true }, forMs: 300000, severity: "caution",
    message: "Cast relay silent: {metric}", plain: "{source} {metric} has been unreachable for 5 min" },
  { id: "tv-offline", metric: "tv.online", when: { op: "==", value: false }, clearWhen: { op: "==", value: true }, forMs: 1800000, severity: "info",
    message: "Viewscreen dark: {source}", plain: "{source} {metric} has been unreachable for 30 min (a TV fully powered off also looks like this)" },
  { id: "rainbird-offline", metric: "rainbird.online", when: { op: "==", value: 0 }, forMs: 60000, severity: "warning",
    message: "Irrigation control offline: {source}", plain: "{source} Rain Bird controller has been unreachable for 60s" },
  // Hysteresis via clearWhen: once firing, stays firing until the zone is actually off (value 0), so a flapping reading cannot spam.
  { id: "rainbird-zone-long-run", metric: "rainbird.zone.*.running", when: { op: "==", value: 1 }, clearWhen: { op: "==", value: 0 }, forMs: 90 * 60_000, severity: "warning",
    message: "Irrigation stuck open? {metric} has been running a long time", plain: "{source} {metric} has been running for over 90 minutes" },
  { id: "node-ctr-down", metric: "*.container.state", when: { op: "==", value: "down" }, forMs: 0, severity: "warning",
    message: "Life support offline: {metric}", plain: "{source} {metric} reports down" },
  { id: "ctr-down", metric: "docker.container.*.state", when: { op: "==", value: "down" }, forMs: 0, severity: "warning",
    message: "Life support offline: {metric}", plain: "{source} {metric} reports down" },
  { id: "meater-target-reached", metric: "meater.probe.*.target_reached", when: { op: "==", value: true }, forMs: 0, severity: "info",
    message: "Replicator ready: {metric} has reached its target ({tag.internal_c}\u00b0C of {tag.target_c}\u00b0C)",
    plain: "MEATER probe internal temperature is {tag.internal_c}\u00b0C, at or above its {tag.target_c}\u00b0C target" },
];
