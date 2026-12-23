"use client";

import Link from "next/link";
import { usePathname, useSearchParams } from "next/navigation";
import { filtersQuery, parseFilters } from "@/lib/gate/filters";

const TABS = [
  { href: "/gate", label: "Overview" },
  { href: "/gate/breakdowns", label: "Breakdowns" },
  { href: "/gate/what-if", label: "What if" },
  { href: "/gate/approvals", label: "Approvals" },
];

/** The Gate section's tabs; the time range and filters go along */
export function GateNav() {
  const pathname = usePathname();
  const params = useSearchParams();
  const qs = filtersQuery(parseFilters(params));
  return (
    <nav aria-label="Gate" className="flex gap-1 overflow-x-auto border-b border-[var(--border)]">
      {TABS.map((tab) => {
        const active = tab.href === "/gate" ? pathname === "/gate" : pathname.startsWith(tab.href) || (tab.href === "/gate/breakdowns" && pathname.startsWith("/gate/sessions"));
        return (
          <Link
            key={tab.href}
            href={tab.href === "/gate/approvals" || !qs ? tab.href : `${tab.href}?${qs}`}
            aria-current={active ? "page" : undefined}
            className={`whitespace-nowrap px-3 py-2 text-sm border-b-2 -mb-px ${
              active
                ? "border-[var(--accent)] text-[var(--accent)] font-medium"
                : "border-transparent text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
            }`}
          >
            {tab.label}
          </Link>
        );
      })}
    </nav>
  );
}
