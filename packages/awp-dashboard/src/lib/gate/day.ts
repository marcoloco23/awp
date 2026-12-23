/** Local calendar day of a time, `YYYY-MM-DD` (the CLI's `localDay`) */
export function localDay(at: Date): string {
  const pad = (n: number): string => String(n).padStart(2, "0");
  return `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}`;
}

/** Local hour of a time, `YYYY-MM-DD HH:00` */
export function localHour(at: Date): string {
  return `${localDay(at)} ${String(at.getHours()).padStart(2, "0")}:00`;
}
