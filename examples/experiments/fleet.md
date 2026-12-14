# Does checking dissent help a fleet learn?

## Run and inspect

Build the repository with Node 22. From the repository root, start the dashboard with `npm run start -w packages/awp-dashboard`. Open **Observatory → Follow live fleet** at `/observatory?view=live`. In another terminal, with OPENAI_API_KEY set, run:

```sh
node examples/experiments/fleet.mjs
node examples/experiments/audit-fleet.mjs artifacts/observatory/latest.json
```

Only the runner needs credentials. It uses AWP's OpenAI provider and an estimated $2 spend cap. The protocol is fixed at six seeds, ten cycles, 100 decisions per cycle, up to 20 concurrent requests and two retries per decision. Run one writer per checkout. A new run replaces the local latest snapshot. Save it before starting another run. If AWP_WORKSPACE is configured for the dashboard, point it to the runner's repository root.

The read-only endpoint polls the local snapshot via the browser every four seconds, using conditional requests. The writer publishes a complete cycle by atomic rename. A delayed signal means no cycle completed for 90 seconds. Failed runs retain all complete cycles. A disconnected browser keeps the last snapshot and retries. The live view falls back to the labeled reference run if no local snapshot exists. Use `?view=archive` to pin that run or `node examples/experiments/audit-fleet.mjs` to verify it. This feed is specific to this experiment. It does not instrument arbitrary AWP clients.

## Protocol

Each seed starts 100 logical GPT-6 Luna workers in ten teams. Five independent hidden bits are each shared by two matched teams. Worker i and i+50 receive identical 70%-accurate sensor readings, local IDs, model seeds and schedules of four distinct peers drawn within their respective teams. Ground truth stays outside the prompts. The model sees its sensor, its own full decision history, the current panel and a check flag. Calls are stateless. The adaptation measured here is in-context behavior within a seed.

1. Cycle 1 collects private estimates.
2. Cycle 2 shows the previous estimates of four peers to everyone.
3. Cycles 3–10 keep that rule for workers 0–49. For workers 50–99, if at least three scheduled peers oppose their last decision, the runner substitutes those peers' original estimates and signals a recheck. Every outcome feeds the next cycle. No independent new sensor is added.

This is an experimental evidence selection rule in the runner, separate from AWP's production PolicyEngine. Both groups make independent model calls even before checks start. Compare the gap in cycle 2 with the gap in cycle 10. The experimental unit is a matched team pair. Worker observations and repeated cycles are dependent. Peer citations are self-reports.

## Traces to inspect

- Open `?view=archive&seed=53&cycle=9&id=49`. Worker 49 switched from the correct 1 to 0 in cycle 9, completing a unanimously wrong team. Its counterpart 99 retained 1 through eight reviews. Workers 41 and 91 had already diverged in cycle 2. A single trajectory cannot identify the cause.
- Open `?view=archive&seed=44&cycle=3&id=93`. Three peers disagreed. The recheck changed none of the four displayed votes. Worker 93 stayed wrong for all ten cycles. Click a peer to see the estimate actually supplied or compare worker 43.

## December 14 reference run

Six seeds (44 and 52–56), 30 matched pairs, 6,000 GPT-6 Luna calls and an estimated $0.136063. Counts below are correct decisions out of 300 per group.

| Cycle | Peer only | Adaptive | Reviews | Switches across both groups |
|---|---:|---:|---:|---:|
| 1 | 212 | 212 | 0 | 0 |
| 2 | 223 | 221 | 0 | 30 |
| 3 | 221 | 219 | 69 | 14 |
| 4 | 227 | 225 | 65 | 18 |
| 5 | 228 | 225 | 59 | 13 |
| 6 | 224 | 223 | 64 | 10 |
| 7 | 226 | 226 | 63 | 7 |
| 8 | 225 | 224 | 56 | 5 |
| 9 | 223 | 223 | 68 | 3 |
| 10 | 223 | 223 | 61 | 0 |

Adaptive teams closed a two-answer gap after checks began. They finished ahead in three pairs, behind in four and tied in 23. Both arms ended 11 answers above their private baseline. The first peer exchange accounted for most of that gain. There was no ten-cycle isolated control.

- Of 505 checks, 398 revisited a worker and 426 left every displayed vote unchanged. The model still received the review flag. Checks coincided with 15 corrections and four losses. These events targeted dissenters, so the counts cannot estimate causal benefit.
- Peer-only workers switched in 24 of 205 cases of unanimous opposition versus 12 of 332 with three opposing peers. Across both groups 77 of 100 switches cited self. A citation alone is weak evidence for tracing influence.
- The 27 pairs starting with a correct majority went from 200 correct per arm to 214 peer-only and 212 adaptive. The two pairs starting with a wrong majority fell from seven to four and six respectively. One tied pair stayed at five each. The two wrong-majority cases are exploratory.
- All 600 final decisions repeated the previous answer. This stability included 154 errors. A stopping rule based on stability alone would miss them.

Next test a control with the same review notification but unchanged votes, a cooldown for repeat checks and an independently sampled sensor. Randomize interventions after a shared cycle 2. Include more wrong-majority teams and change the hidden state mid-run to measure recovery time. Keep this policy experimental.
