export function Bar({ label, value, warnAt = 70, critAt = 90 }: { label: string; value: number | undefined; warnAt?: number; critAt?: number }) {
  const v = value === undefined ? 0 : Math.max(0, Math.min(100, value));
  const tone = v >= critAt ? "crit" : v >= warnAt ? "warn" : "ok";
  return (
    <div className="bar" role="progressbar" aria-label={label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={v} data-tone={tone}>
      <div className="bar__fill" style={{ width: `${v}%` }} />
    </div>
  );
}
