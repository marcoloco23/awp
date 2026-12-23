"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { parseFilters } from "@/lib/gate/filters";

/** How often an open Gate page asks for news; the server answers 304 when nothing changed */
export const GATE_POLL_MS = 5000;

/**
 * The data of a Gate view, kept fresh. The server's first render is the
 * initial data; a change of `query` fetches at once, then every
 * `GATE_POLL_MS` while the tab is visible.
 */
export function useGateFeed<T>(view: string, query: string, initial: T) {
  const [data, setData] = useState<T>(initial);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [updatedAt, setUpdatedAt] = useState<number | null>(null);
  const firstQuery = useRef(query);

  useEffect(() => {
    const controller = new AbortController();
    let tag = "";
    let timer: ReturnType<typeof setTimeout> | undefined;
    const changed = query !== firstQuery.current;
    firstQuery.current = "\u0000"; // after the first run every query counts as a change
    async function poll(show: boolean) {
      if (typeof document !== "undefined" && document.hidden && !show) {
        timer = setTimeout(() => poll(false), GATE_POLL_MS);
        return;
      }
      if (show) setLoading(true);
      try {
        const res = await fetch(`/api/gate?view=${view}${query ? `&${query}` : ""}`, {
          signal: controller.signal,
          cache: "no-store",
          headers: tag ? { "If-None-Match": tag } : {},
        });
        if (res.status !== 304) {
          const body = (await res.json()) as T & { error?: string };
          if (!res.ok) throw new Error(body.error || `The server answered ${res.status}`);
          setData(body);
          tag = res.headers.get("etag") || "";
        }
        setError(null);
        setUpdatedAt(Date.now());
      } catch (err) {
        if (controller.signal.aborted) return;
        setError(err instanceof Error ? err.message : "Cannot reach the dashboard server");
      } finally {
        if (!controller.signal.aborted) setLoading(false);
      }
      if (!controller.signal.aborted) timer = setTimeout(() => poll(false), GATE_POLL_MS);
    }
    if (changed) poll(true);
    else timer = setTimeout(() => poll(false), GATE_POLL_MS);
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [view, query]);

  return { data, error, loading, updatedAt };
}

/** The page's query string as state: read it, and replace parts of it without a reload */
export function useGateParams() {
  const params = useSearchParams();
  const router = useRouter();
  const pathname = usePathname();
  const query = params.toString();
  const filters = useMemo(() => parseFilters(new URLSearchParams(query)), [query]);
  const set = useCallback(
    (patch: Record<string, string | undefined>, options: { keepPage?: boolean } = {}) => {
      const next = new URLSearchParams(query);
      for (const [key, value] of Object.entries(patch)) {
        if (value === undefined || value === "") next.delete(key);
        else next.set(key, value);
      }
      if (!options.keepPage && !("page" in patch)) next.delete("page");
      const qs = next.toString();
      router.replace(qs ? `${pathname}?${qs}` : pathname, { scroll: false });
    },
    [query, pathname, router]
  );
  return { params, query, filters, set };
}
