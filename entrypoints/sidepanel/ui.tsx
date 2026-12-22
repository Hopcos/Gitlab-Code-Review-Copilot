import type { ReactNode } from 'react';
export const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));
export function Field({ label, children }: { label: string; children: ReactNode }) {
  return <label className="field"><span>{label}</span>{children}</label>;
}
