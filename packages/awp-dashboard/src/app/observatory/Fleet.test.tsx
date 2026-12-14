import { render, screen, fireEvent, cleanup, act } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import Fleet from "./Fleet";
import type { Run } from "@/lib/fleet";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it("follows new rounds, keeps the selected evidence during outages and resumes on request", async () => {
  vi.useFakeTimers();
  const run: Run = {
    seeds: [44],
    cycles: 10,
    started: Date.now(),
    updated: Date.now(),
    status: "running",
    spend: { totalCalls: 300, totalCostUsd: 0 },
    frames: [0, 1, 2].map((cycle) => ({
      seed: 44,
      cycle,
      votes: Array.from({ length: 100 }, (_, id) => ({
        bit: cycle ? 0 : 1,
        sensor: 1,
        truth: 1,
        source: -1,
        recheck: cycle === 2 && id === 93,
        opposing: 3,
        links: cycle ? [90, 91, 92, 94] : [],
      })),
    })),
  };
  const response = () => Response.json({ archive: false, run });
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(response())
    .mockRejectedValueOnce(Error("offline"))
    .mockImplementation(async () => response());
  vi.stubGlobal("fetch", fetch);
  await act(async () => {
    render(<Fleet archive={false} initialSeed={44} initialId={93} initialCycle={NaN} />);
  });
  expect(screen.getByText(/Cycle 3 \/ 10/)).toBeTruthy();
  fireEvent.click(screen.getByText(/#90 voted 1/));
  expect(screen.getByText(/Cycle 1 \/ 10/)).toBeTruthy();
  await act(() => vi.advanceTimersByTimeAsync(4000));
  expect(screen.getByRole("alert")).toBeTruthy();
  expect(screen.getByText(/Worker 90 · Team/)).toBeTruthy();
  run.frames.push({ ...run.frames[1], cycle: 3 });
  await act(() => vi.advanceTimersByTimeAsync(4000));
  expect(screen.queryByRole("alert")).toBeNull();
  expect(screen.getByText(/Cycle 1 \/ 10/)).toBeTruthy();
  fireEvent.click(screen.getByText("Follow latest"));
  expect(screen.getByText(/Cycle 4 \/ 10/)).toBeTruthy();
});
