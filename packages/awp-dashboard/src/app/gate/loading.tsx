import { Skeleton } from "@/components/ui/Skeleton";

export default function GateLoading() {
  return (
    <div className="space-y-5" aria-busy="true" aria-label="Reading the fleet workspace">
      <Skeleton className="h-8 w-72" />
      <div className="card p-6 space-y-3">
        <Skeleton className="h-4 w-40" />
        <Skeleton className="h-10 w-3/4" />
        <Skeleton className="h-4 w-1/2" />
      </div>
      <div className="grid grid-cols-1 xl:grid-cols-3 gap-5">
        <div className="card p-5 xl:col-span-2">
          <Skeleton className="h-64 w-full" />
        </div>
        <div className="card p-5">
          <Skeleton className="h-40 w-full" />
        </div>
      </div>
    </div>
  );
}
