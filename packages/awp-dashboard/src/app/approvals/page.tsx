import { readLiveGovernanceOverview } from "@/lib/governance";
import { ApprovalTriageClient } from "@/components/governance/ApprovalTriageClient";

export const dynamic = "force-dynamic";

export default async function ApprovalsPage() {
  const overview = await readLiveGovernanceOverview();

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

      <ApprovalTriageClient initialOverview={overview} />
    </div>
  );
}
