# Evidence under repeated changes

## Finding

Advisory aggregation did not improve worker accuracy in this study. Workers with raw reports chose correctly 865 times out of 1,440. The best assisted group scored 848. The deterministic weighted rule itself made 119 correct recommendations in 142 attempts across 144 cases. A recommendation and a worker decision are different outcomes.

| Policy | Correct worker decisions / 1,440 | At change / 360 | Correct advice / issued | Abstentions / 144 | Unanimously wrong teams / 144 |
|---|---:|---:|---:|---:|---:|
| Raw reports | 865 | 229 | — | — | 32 |
| One per source | 842 | 223 | 108 / 129 | 15 | 33 |
| Fresh only | 845 | 224 | 109 / 130 | 14 | 31 |
| Weighted | 848 | 225 | 119 / 142 | 2 | 33 |
| Guarded | 841 | 223 | 117 / 133 | 11 | 34 |

Guarded had the highest accuracy among issued recommendations (117/133). Weighted got two more cases right overall. Treat abstentions as a review queue when comparing these rules. An exploratory replay of weighted voting using only current observations improved correct recommendations at the 36 changes from 24 to 31 but reduced overall correct recommendations from 119 to 118. Workers never received that replay.

Open `/observatory?view=evidence&seed=81&cycle=4&id=30`. AWP recommended monitoring based on old reports. All ten workers on the weighted team correctly selected the database. A mandatory rule would have overridden them. The evidence supports logging and comparing recommendations before granting them decision authority.

## Design

Six seeds (81–86) each ran 100 logical GPT-6 Luna workers for 12 rounds. The run completed 7,200 model calls at an estimated $0.238268. All decisions used separate requests, up to 32 at a time. Workers received the same task-specific reports across policies, their last three choices and three previous peer actions within the team. No worker saw the scoring truth. Model seeds and peer schedules matched across policies. Each round waited for every response.

- **Checkout incident.** Select monitoring, database triage or payment escalation from latency, pool saturation and gateway reports every simulated five minutes.
- **Parcel exception.** Choose tracking, rebooking or customs documents from scan, carrier and dispatch reports every simulated hour.

Each task starts in its normal state. The underlying state switches to a different one in rounds 4, 7 and 10. Each of five teams of ten sees one policy. Signals are synthetic text with a predefined action mapping. The simulator samples six sources with nominal accuracies of 95%, 90%, 82%, 72%, 60% and 54%. The two strongest sources both fail periodically. Delays range from zero to three rounds. Keep reports for three arrival rounds and show the newest observation per source. The weakest source also appears via two mirrors. The archive contains 200 displayed instances of delayed original observations and 284 mirror entries, including repeats across rounds.

AWP uses the [evidence API](../../packages/awp-utils/README.md#deterministic-evidence). One per source accepts the full retained window. Fresh only accepts current or previous observations. Weighted adds weights 5, 4, 3, 2, 1, 1 in the configured source order. Guarded also requires three eligible sources and a lead of three points. Ties abstain. A worker sees just the recommended action when one is issued. No advice is supplied on abstention or in the raw group.

These are simplified routing decisions, not production incidents. The generator supplies the mapping between signals and candidate actions, and the weight order reflects simulated reliability. Ten workers on one task share evidence, so 7,200 calls are not independent trials. No live services, orders or shipments were modified.

## Run or audit

From the built repository, verify the archived decisions without credentials.

```sh
node examples/experiments/audit-operations.mjs
```

For a paid run, set OPENAI_API_KEY in the runner environment and execute `node examples/experiments/operations.mjs`. The runner has a $3 estimated cap. Use a single writer. Each completed round atomically replaces `artifacts/observatory/operations.json`. Start the dashboard from this checkout with AWP_WORKSPACE pointing to its root or unset. Open `/observatory?view=operations` for the feed, which falls back to the labeled archive when no local run exists. Use `?view=evidence` to pin the reference. Verify a completed local run with `node examples/experiments/audit-operations.mjs artifacts/observatory/operations.json`.
