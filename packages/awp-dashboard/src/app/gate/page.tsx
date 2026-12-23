import { GateOverview } from "@/components/gate/GateOverview";
import { parseFilters } from "@/lib/gate/filters";
import { gateContext, overviewData } from "@/lib/gate/service";

export const dynamic = "force-dynamic";
export const metadata = { title: "Gate" };

export default async function GatePage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  if (!(await gateContext()).exists) return null;
  const data = await overviewData(parseFilters(await searchParams));
  return <GateOverview initial={data} />;
}
