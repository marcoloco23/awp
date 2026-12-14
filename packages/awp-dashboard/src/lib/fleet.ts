export type Vote = {
  bit: number;
  truth: number;
  sensor: number;
  links: number[];
  source: number;
  opposing: number;
  recheck: boolean;
};
export type Frame = { seed: number; cycle: number; votes: Vote[] };
export type Run = {
  started: number;
  updated: number;
  status: "running" | "complete" | "failed";
  frames: Frame[];
  cycles: number;
  seeds: number[];
  spend: { totalCalls: number; totalCostUsd: number };
};
export function metrics(frame: Frame, previous: Frame | undefined, start: number, size: number) {
  const votes = frame.votes.slice(start, start + size);
  const changes = votes.filter(
    (v, i) => previous && previous.seed === frame.seed && previous.votes[start + i].bit !== v.bit
  );
  const repairs = changes.filter((v) => v.bit === v.truth).length;
  return {
    accuracy: (100 * votes.filter((v) => v.bit === v.truth).length) / size,
    repairs,
    losses: changes.length - repairs,
    checks: votes.filter((v) => v.recheck).length,
  };
}
export function status(run: Pick<Run, "updated" | "status">, now: number) {
  return run.status === "running"
    ? now - run.updated > 90000
      ? "Delayed"
      : "Live"
    : run.status === "complete"
      ? "Complete"
      : "Failed";
}

// Compare the panels the worker would actually see, keeping peer identities fixed.
export function reviewSummary(frames: Frame[]) {
  const seen = new Set<number>();
  let checks = 0,
    changed = 0,
    flips = 0;
  frames.forEach(({ votes }, cycle) => {
    votes.forEach((v, id) => {
      if (!v.recheck || !cycle) return;
      checks++;
      seen.add(id);
      const prior = frames[cycle - 1].votes;
      if (v.links.some((n) => prior[n].bit !== frames[0].votes[n].bit)) changed++;
      if (prior[id].bit !== v.bit) flips++;
    });
  });
  return { checks, repeat: checks - seen.size, changed, flips };
}
