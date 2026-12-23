import { GateSession } from "@/components/gate/GateSession";
import { PAGE_SIZE } from "@/lib/gate/query";
import { CATALOG, gateContext, sessionData } from "@/lib/gate/service";

export const dynamic = "force-dynamic";
export const metadata = { title: "Gate session" };

export default async function GateSessionPage({
  params,
  searchParams,
}: {
  params: Promise<{ sessionId: string }>;
  searchParams: Promise<{ page?: string }>;
}) {
  if (!(await gateContext()).exists) return null;
  const { sessionId } = await params;
  const { page } = await searchParams;
  const data = await sessionData(decodeURIComponent(sessionId), Number(page) || 1, PAGE_SIZE);
  return <GateSession initial={data} classes={Object.keys(CATALOG)} />;
}
