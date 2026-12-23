import { GateWhatIf } from "@/components/gate/GateWhatIf";
import { parseFilters, parseWhatIf } from "@/lib/gate/filters";
import { gateContext, whatIfData } from "@/lib/gate/service";

export const dynamic = "force-dynamic";
export const metadata = { title: "Gate what if" };

export default async function GateWhatIfPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  if (!(await gateContext()).exists) return null;
  const raw = await searchParams;
  const params = new URLSearchParams(
    Object.entries(raw).flatMap(([k, v]) => (v === undefined ? [] : [[k, Array.isArray(v) ? v[0] : v]]))
  );
  const data = await whatIfData(parseFilters(params), parseWhatIf(params));
  return <GateWhatIf initial={data} />;
}
