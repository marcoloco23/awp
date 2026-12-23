import { FolderOpen } from "lucide-react";

/** Shown when the fleet workspace does not exist; the dashboard never creates it */
export function FleetMissing({ fleet }: { fleet: string }) {
  return (
    <section
      aria-labelledby="fleet-missing"
      className="rounded-xl border border-[var(--border)] bg-[var(--surface-1)] p-8 max-w-2xl space-y-4"
    >
      <div className="flex items-center gap-3">
        <div className="grid place-items-center w-10 h-10 rounded-xl bg-[var(--surface-2)]">
          <FolderOpen size={20} className="text-[var(--text-secondary)]" aria-hidden />
        </div>
        <h2 id="fleet-missing" className="text-lg font-semibold text-[var(--text-primary)]">
          No fleet workspace yet
        </h2>
      </div>
      <p className="text-sm text-[var(--text-secondary)]">
        The gate records into one fleet workspace per machine. There is none at{" "}
        <code className="font-mono text-[var(--text-primary)] [overflow-wrap:anywhere]">{fleet}</code>. Create it and opt a
        project in from a terminal; this page does not create anything.
      </p>
      <pre className="rounded-lg bg-[var(--surface-2)] p-4 text-xs font-mono text-[var(--text-primary)] overflow-x-auto">
        {"awp gate init\nawp gate install /path/to/project"}
      </pre>
      <p className="text-xs text-[var(--text-secondary)]">
        To show another fleet workspace, start the dashboard with <code className="font-mono">AWP_FLEET_DIR</code> set to
        it.
      </p>
    </section>
  );
}
