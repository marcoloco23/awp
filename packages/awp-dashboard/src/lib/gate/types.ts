/**
 * Shapes of the Gate section that both the server and the browser use. No
 * imports with side effects: this module is part of the client bundle.
 */

/** One recorded risky part of a tool call (a `GATE_SHADOW_OBSERVED` event), as the dashboard keeps it */
export interface GateObs {
  /** Sequence number of the event in the log */
  seq: number;
  /** Time of the call, ms since the epoch */
  t: number;
  timestamp: string;
  harness: string;
  sessionId: string;
  projectDir: string;
  repo?: string;
  gitBranch?: string;
  tool: string;
  toolUseId?: string;
  class: string;
  kind: string;
  effect: string;
  target?: string;
  summary: string;
  verdict: string;
  rule: string;
  reason: string;
  approver?: string;
  policyId?: string;
  policyHash?: string;
  moreParts?: number;
  /** `repo`, else `projectDir`, else `?`: the project as `awp gate report` names it */
  project: string;
  /** Identifies the tool call (by session and tool call id); a part without an id is a call of its own */
  call: number;
  /** `<class>/<kind>`, `<class>/<effect>`, `<class>/<kind>/<effect>` and class, kind and target: keys the
   * reader makes once, as shared strings, so grouping 200k observations does not build a key per row */
  ck: string;
  ce: string;
  cke: string;
  ckt: string;
  /** Local day of the call, `YYYY-MM-DD` */
  day: string;
}

/** Result of verifying the log's hash chain with the store's event hash */
export interface GateChain {
  valid: boolean;
  checkedCount: number;
  lastSeq: number;
  /** Verification has not caught up with what was read yet */
  pending?: boolean;
  /** Share of the read bytes that are verified, 0 to 1 */
  progress?: number;
  firstBrokenSeq?: number;
  reason?: string;
  /** How far the last verification from the first event got (its last valid seq), and when it ended */
  fullSeq?: number;
  fullAt?: string | null;
  /** A verification of the whole chain runs now */
  fullPending?: boolean;
}

/** What the reader knows about the event log file */
export interface GateLedgerInfo {
  file: string;
  exists: boolean;
  /** Bytes of the log */
  size: number;
  /** Events of any type in the log */
  events: number;
  observations: number;
  lastEventAt: string | null;
  chain: GateChain;
  /** The last line is cut off (a hook stopped mid-write); it is skipped */
  tornLastLine: boolean;
  /** A line other than the last cannot be read: the log is damaged and the figures are withheld */
  damaged: { line: number; message: string } | null;
  /** Cut-off lines a later append set aside (`events.jsonl.torn-*`) */
  tornFiles: string[];
  /** Changes whenever the reader saw new or different content */
  version: number;
  /** How the last refresh read the file */
  lastRead: { mode: "full" | "incremental" | "none"; bytes: number; ms: number };
}

/** `all` is the whole log: the session view and its export use it */
export type GateRangeKey = "24h" | "7d" | "30d" | "custom" | "all";

/** The filters of tables and charts, as they appear in the URL */
export interface GateFilters {
  range: GateRangeKey;
  /** Custom range start and end (ISO date or date-time) */
  from?: string;
  to?: string;
  class?: string;
  kind?: string;
  verdict?: string;
  repo?: string;
  effect?: string;
  session?: string;
  /** Text search over target and summary */
  q?: string;
}

/** A row of a breakdown table */
export interface GateBreakdownRow {
  key: string;
  label: string;
  /** Extra columns of the row (class, kind, effect, project...) */
  cols: Record<string, string>;
  parts: number;
  calls: number;
  askParts: number;
  askCalls: number;
  allow: number;
  deny: number;
  sessions: number;
  first: string;
  last: string;
}

export interface GateSeriesBucket {
  /** Local hour `YYYY-MM-DD HH:00` or local day `YYYY-MM-DD` */
  bucket: string;
  /** Risky calls per class (a call counts in each class it has a part of) */
  byClass: Record<string, number>;
  calls: number;
  askCalls: number;
  allowCalls: number;
  denyCalls: number;
}
