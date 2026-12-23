import { act } from "@testing-library/react";
import { hydrateRoot } from "react-dom/client";
import { renderToString } from "react-dom/server";
import { afterEach, expect, it } from "vitest";
import { Time } from "./ui";

const savedTz = process.env.TZ;
afterEach(() => {
  process.env.TZ = savedTz;
});

it("renders the same on a server in another time zone, then shows the browser's local time", async () => {
  const at = "2026-12-22T17:43:00.000Z";
  // The server runs in UTC
  process.env.TZ = "UTC";
  const html = renderToString(<Time at={at} />);
  // The browser is five and a half hours ahead
  process.env.TZ = "Asia/Kolkata";
  const container = document.createElement("div");
  container.innerHTML = html;
  document.body.appendChild(container);
  const errors: unknown[] = [];
  await act(async () => {
    hydrateRoot(container, <Time at={at} />, { onRecoverableError: (e) => errors.push(e) });
  });
  expect(errors).toEqual([]);
  const time = container.querySelector("time");
  expect(time?.getAttribute("datetime")).toBe(at);
  expect(time?.textContent).toBe("2026-12-22 23:13");
  container.remove();
});
