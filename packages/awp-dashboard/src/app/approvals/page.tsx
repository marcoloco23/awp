import { interruptedCommitNotice, readLiveGovernanceOverview } from "@/lib/governance";
import { ApprovalTriageClient } from "@/components/governance/ApprovalTriageClient";
import { WarningNote } from "@/components/gate/ui";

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

      {notice && <WarningNote>{notice}</WarningNote>}
      <ApprovalTriageClient initialOverview={overview} />
    </div>
  );
}
