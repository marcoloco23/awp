import { interruptedCommitNotice, readLiveGovernanceOverview } from "@/lib/governance";
import { ApprovalTriageClient } from "@/components/governance/ApprovalTriageClient";

export const dynamic = "force-dynamic";

export default async function ApprovalsPage() {
  const overview = await readLiveGovernanceOverview();
  const notice = await interruptedCommitNotice();

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-bold tracking-tight text-[var(--text-primary)]">
          Human oversight
        </h1>
        <p className="text-sm text-[var(--text-secondary)] mt-1">
          Review matching requests together. Each decision applies to a single agent and action.
        </p>
      </div>

      {notice && (
        <div
          role="status"
          className="rounded-lg border border-[var(--warning)]/40 bg-[var(--warning-dim)] px-4 py-3 text-sm text-[var(--text-primary)]"
        >
          {notice}
        </div>
      )}
      <ApprovalTriageClient initialOverview={overview} />
    </div>
  );
}
