import { expect, it, vi } from "vitest";
import { LatencyWindow } from "./space-latency.js";

it("reports bounded per-stage latency distributions and clears the next interval",() => {
  const output = vi.fn();
  const window = new LatencyWindow(output);
  for(let n=20;n>=1;n--) window.record("space.echo",100,100+n);
  window.record("space.list",0,2);
  window.flush();
  window.flush();
  expect(output.mock.calls).toEqual([
    [{stage:"space.echo",n:20,p50Ms:10,p95Ms:19,maxMs:20}],
    [{stage:"space.list",n:1,p50Ms:2,p95Ms:2,maxMs:2}],
  ]);
});
