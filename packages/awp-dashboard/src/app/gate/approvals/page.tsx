import { GateQueue } from "@/components/gate/GateQueue";
import { gateApprovals } from "@/lib/gate/approvals";
import { gateContext } from "@/lib/gate/service";

export const dynamic = "force-dynamic";
export const metadata = { title: "Gate approvals" };

export default async function GateApprovalsPage() {
  const ctx = gateContext();
  if (!ctx.exists) return null;
  const items = await gateApprovals(ctx.fleet).list();
  return <GateQueue mode={ctx.mode} initialItems={items} now={new Date().toISOString()} />;
}
