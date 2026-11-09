export function Sparkline({ label, points, width = 120, height = 28 }: { label: string; points: number[]; width?: number; height?: number }) {
  const latest = points.at(-1);
  let d = "";
  if (points.length >= 2) {
    const min = Math.min(...points), max = Math.max(...points), span = max - min || 1;
    d = points.map((p, i) => `${i === 0 ? "M" : "L"}${((i / (points.length - 1)) * width).toFixed(1)},${(height - 2 - ((p - min) / span) * (height - 4)).toFixed(1)}`).join(" ");
  }
  return (
    <svg className="spark" viewBox={`0 0 ${width} ${height}`} width={width} height={height} role="img"
      aria-label={`${label}${latest === undefined ? ", no data" : `, latest ${latest}`}`}>
      {d ? <path d={d} fill="none" stroke="currentColor" strokeWidth="1.5" vectorEffect="non-scaling-stroke" /> : null}
    </svg>
  );
}
