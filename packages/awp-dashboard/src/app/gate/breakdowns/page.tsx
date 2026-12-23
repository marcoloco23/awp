import { GateBreakdowns } from "@/components/gate/GateBreakdowns";
import { parseFilters } from "@/lib/gate/filters";
import { parseObservationQuery } from "@/lib/gate/query";
import { breakdownData, gateContext } from "@/lib/gate/service";

export const dynamic = "force-dynamic";
export const metadata = { title: "Gate breakdowns" };

export default async function GateBreakdownsPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  if (!(await gateContext()).exists) return null;
  const raw = await searchParams;
  const params = new URLSearchParams(
    Object.entries(raw).flatMap(([k, v]) => (v === undefined ? [] : [[k, Array.isArray(v) ? v[0] : v]]))
  );
  const data = await breakdownData(parseFilters(params), parseObservationQuery(params));
  return <GateBreakdowns initial={data} />;
}
