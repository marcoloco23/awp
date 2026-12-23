import { GateQueue } from "@/components/gate/GateQueue";
import { gateApprovals } from "@/lib/gate/approvals";
import { gateContext } from "@/lib/gate/service";
import { interruptedCommitNotice } from "@/lib/governance";

export const dynamic = "force-dynamic";
export const metadata = { title: "Gate approvals" };

export default async function GateApprovalsPage() {
  const ctx = gateContext();
  if (!ctx.exists) return null;
  const items = await gateApprovals(ctx.fleet).list();
  const notice = await interruptedCommitNotice({ root: ctx.fleet, ignoreEnvStore: true });
  return (
    <>
      {notice && (
        <div
          role="status"
          className="rounded-lg border border-[var(--warning)]/40 bg-[var(--warning-dim)] px-4 py-3 text-sm text-[var(--text-primary)]"
        >
          {notice}
        </div>
      )}
      <GateQueue mode={ctx.mode} initialItems={items} now={new Date().toISOString()} />
    </>
  );
}
