import { headers } from "next/headers";
import { GateQueue } from "@/components/gate/GateQueue";
import { gateApprovals, waitAlertMinutes } from "@/lib/gate/approvals";
import { gateContext, gateSigning } from "@/lib/gate/service";
import { interruptedCommitNotice } from "@/lib/governance";

export const dynamic = "force-dynamic";
export const metadata = { title: "Gate approvals" };

export default async function GateApprovalsPage() {
  const ctx = await gateContext();
  if (!ctx.exists) return null;
  const approvals = await gateApprovals(ctx.fleet);
  const items = await approvals.list();
  const notice = await interruptedCommitNotice({ root: ctx.fleet, ignoreEnvStore: true });
  const signed =
    approvals.mode === "signed"
      ? {
          ...(await approvals.grants().then(
            (grants) => ({ grants }),
            (err: Error) => ({ grantsError: `The grants cannot be listed: ${err.message}` })
          )),
          signing: await gateSigning(ctx.fleet, (await headers()).get("host") ?? ""),
        }
      : {};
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
      <GateQueue
        mode={ctx.mode}
        initialItems={items}
        now={new Date().toISOString()}
        waitAlertMinutes={waitAlertMinutes()}
        {...signed}
      />
    </>
  );
}
