import { readLiveGovernanceOverview } from "@/lib/governance";
import { ApprovalTriageClient } from "@/components/governance/ApprovalTriageClient";

export const dynamic = "force-dynamic";

export default async function ApprovalsPage() {
  const overview = await readLiveGovernanceOverview();

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-bold tracking-tight text-[var(--text-primary)]">
          Live Governance &amp; HitL Approvals
        </h1>
        <p className="text-sm text-[var(--text-secondary)] mt-1">
          Inspect live SocietyStore state, verify hash-chained governance events, and triage pending
          Human-in-the-Loop approvals.
        </p>
      </div>

      <ApprovalTriageClient initialOverview={overview} />
    </div>
  );
}
