export function Readout({ label, value, unit }: { label: string; value: number | string | undefined; unit?: string }) {
  const shown = value === undefined ? "--" : String(value);
  return (
    <div className="readout" data-testid="readout" role="group" aria-label={`${label}: ${shown}${unit ? " " + unit : ""}`}>
      <span className="readout__label" aria-hidden="true">{label}</span>
      <span className="readout__value" aria-hidden="true">{shown}</span>
      {unit && value !== undefined ? <span className="readout__unit" aria-hidden="true">{unit}</span> : null}
    </div>
  );
}
