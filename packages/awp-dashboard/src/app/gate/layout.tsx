import { Suspense, type ReactNode } from "react";
import { Eye, KeyRound } from "lucide-react";
import { FleetMissing } from "@/components/gate/FleetMissing";
import { GateNav } from "@/components/gate/GateNav";
import { gateContext } from "@/lib/gate/service";

export const dynamic = "force-dynamic";
export const metadata = { title: "Gate" };

export default async function GateLayout({ children }: { children: ReactNode }) {
  const ctx = await gateContext();
  return (
    <div className="space-y-5 max-w-7xl">
      <header className="space-y-1">
        <div className="flex flex-wrap items-center gap-3">
          <h1 className="text-2xl font-bold tracking-tight text-[var(--text-primary)]">Gate</h1>
          {ctx.exists && ctx.mode === "shadow" && (
            <span className="inline-flex items-center gap-1.5 rounded-full border border-[var(--info)]/30 bg-[var(--info-dim)] px-2.5 py-0.5 text-xs text-[var(--info)]">
              <Eye size={12} aria-hidden /> Shadow mode · records, never blocks
            </span>
          )}
          {ctx.exists && ctx.mode === "signed" && (
            <span className="inline-flex items-center gap-1.5 rounded-full border border-[var(--warning)]/30 bg-[var(--warning-dim)] px-2.5 py-0.5 text-xs text-[var(--warning)]">
              <KeyRound size={12} aria-hidden /> Approver key · decisions are signed with the passphrase
            </span>
          )}
        </div>
        <p className="text-sm text-[var(--text-secondary)]">
          What the gate saw in your agents&apos; sessions, and what enforcing it would cost you.{" "}
          <span className="font-mono text-xs [overflow-wrap:anywhere]">{ctx.fleet}</span>
        </p>
      </header>
      {ctx.exists ? (
        <>
          <Suspense fallback={<div className="h-9 border-b border-[var(--border)]" />}>
            <GateNav />
          </Suspense>
          {children}
        </>
      ) : (
        <FleetMissing fleet={ctx.fleet} />
      )}
    </div>
  );
}
