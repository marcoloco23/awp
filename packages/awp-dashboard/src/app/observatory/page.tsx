import { readFile } from "node:fs/promises";
import path from "node:path";
import Operations from "./Operations";
import Recovery from "./Recovery";
import Fleet from "./Fleet";
import Observatory from "./Observatory";
export const metadata = { title: "Fleet observatory" };
export default async function Page({
  searchParams,
}: {
  searchParams: Promise<{
    seed?: string;
    view?: string;
    shared?: string;
    id?: string;
    cycle?: string;
  }>;
}) {
  const params = await searchParams;
  const learning = params.view === "learning" || params.view === "weights";
  const authority = learning || params.view === "authority" || params.view === "routing";
  if (authority || params.view === "operations" || params.view === "evidence")
    return (
      <Operations
        key={params.view}
        authority={authority}
        learning={learning}
        archive={
          params.view === "weights" || params.view === "evidence" || params.view === "routing"
        }
        initialSeed={Number(params.seed)}
        initialId={Number(params.id)}
        initialCycle={Number(params.cycle)}
      />
    );
  const requested = Number(params.seed);
  if (params.view === "recovery" || params.view === "reference")
    return (
      <Recovery
        key={params.view + params.shared}
        shared={params.shared === "1"}
        archive={params.view === "reference"}
        initialSeed={requested}
        initialId={Number(params.id)}
        initialCycle={Number(params.cycle)}
      />
    );
  if (params.view === "live" || params.view === "archive")
    return (
      <Fleet
        archive={params.view === "archive"}
        initialSeed={requested}
        initialId={Number(params.id)}
        initialCycle={Number(params.cycle)}
      />
    );
  const seed = Number.isInteger(requested) && requested >= 42 && requested <= 51 ? requested : 44;
  const file = seed < 44 ? "peer" : seed < 48 ? "adaptive" : "selective";
  const csv = await readFile(
    path.resolve(process.cwd(), "../../examples/experiments", file + "-observations.csv"),
    "utf8"
  );
  const rows = csv
    .trim()
    .split(/\r?\n/)
    .slice(1)
    .map((l) => l.split(","))
    .filter((r) => Number(r[0]) === seed);
  const arms: Record<
    string,
    {
      bit: number;
      truth: number;
      peers: number[];
      votes: number[];
      source: number;
      fresh: boolean;
    }[]
  > = {};
  const numbers = (s: string) => (s ? s.split(" ").map(Number) : []);
  for (const r of rows) {
    const [, arm, id, truth, , , peers] = r;
    const old = seed < 44;
    (arms[arm] ??= [])[Number(id)] = {
      bit: Number(r[old ? 7 : 8]),
      truth: Number(truth),
      peers: numbers(peers),
      votes: old ? [] : numbers(r[7]),
      source: Number(r[old ? 8 : 9]),
      fresh: r[10] === "1",
    };
  }
  if (seed < 44)
    for (const [arm, list] of Object.entries(arms))
      for (const row of list)
        row.votes = row.peers.map((i) => arms[arm === "social" ? "private" : "social"][i].bit);
  if (seed >= 48) {
    arms.selective = arms.enforced.map((v, i) =>
      v.votes.filter((b) => b !== arms.social[i].bit).length >= 3 ? arms.fresh[i] : v
    );
    arms.broad = arms.enforced.map((v, i) =>
      v.votes.length < 4 || v.votes.some((b) => b !== arms.social[i].bit) ? arms.fresh[i] : v
    );
  }
  return <Observatory key={seed} seed={seed} arms={arms} />;
}
