import type { ReactNode } from "react";

export function Pill({ children, onClick, tone = "amber", pressed }: { children: ReactNode; onClick?: () => void; tone?: "amber" | "blue" | "violet" | "peach" | "red"; pressed?: boolean }) {
  if (!onClick) return <span className="pill" data-tone={tone}>{children}</span>;
  return <button type="button" className="pill" data-tone={tone} aria-pressed={pressed} onClick={onClick}>{children}</button>;
}
