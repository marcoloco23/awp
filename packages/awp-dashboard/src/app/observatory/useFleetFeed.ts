import { useEffect, useState } from "react";
export function useFleetFeed<T>(
  archive: boolean,
  study: "learning" | "authority" | "operations" | "recovery" | "shared" | "fleet" = "fleet"
) {
  const [snapshot, setSnapshot] = useState<{ run: T; archive: boolean }>();
  const [error, setError] = useState(false);
  const [now, setNow] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    let tag = "",
      timer: ReturnType<typeof setTimeout>;
    async function poll() {
      try {
        const res = await fetch("/api/observatory?" + study + "&" + (archive ? "archive" : ""), {
          signal: controller.signal,
          cache: "no-store",
          headers: tag ? { "If-None-Match": tag } : {},
        });
        if (res.status !== 304) {
          if (!res.ok) throw Error();
          const data = await res.json();
          setSnapshot(data);
          tag = res.headers.get("etag") || "";
        }
        setError(false);
      } catch {
        if (!controller.signal.aborted) setError(true);
      }
      if (!controller.signal.aborted) {
        setNow(Date.now());
        timer = setTimeout(poll, 4000);
      }
    }
    poll();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [archive, study]);
  return { snapshot, error, now };
}
