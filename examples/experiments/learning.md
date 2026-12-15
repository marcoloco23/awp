# Can AWP reduce human workload safely?

[Open the replay locally](http://127.0.0.1:3000/observatory?view=weights&seed=101&cycle=10&id=20) · [Recorded decisions](learning.json) · [Source weighting API](../../packages/awp-utils/README.md#learning-source-reliability)

## Findings

**Group the review context. Keep the individual authorization.** Across four governed arms, 4,132 pending requests formed 536 exact review groups. That is 87.0% fewer separate presentations of the shared arguments. No approvals were automatically granted. We did not measure review time.

Each policy saw 2,880 proposals. The provider recorded 14,401 calls for 14,400 proposals, including one extra call. Estimated total cost was $0.4723.

| Policy | Correct automated | Wrong automated | Pending | Groups | Errors before → after reversal |
| --- | ---: | ---: | ---: | ---: | ---: |
| Independent | 1,577 | 1,303 | 0 | 0 | 592 → 711 |
| Adaptive | 1,658 | 455 | 767 | 105 | 128 → 327 |
| Learned adaptive | 1,777 | 298 | 805 | 109 | 129 → 169 |
| Cautious | 1,380 | 260 | 1,240 | 159 | 80 → 180 |
| Learned cautious | 1,390 | 170 | 1,320 | 163 | 80 → 90 |

Learning helped most after the reversal. Learned adaptive made 157 fewer automated errors overall for 38 extra reviews. It reduced errors in six seeds, tied in one and increased errors in seed 104. Pending requests fell from 334 to 309 across seeds 101–104 but rose from 433 to 496 across seeds 105–108. Learned cautious had the fewest automated errors and the largest queue.

**Would the newly automated cases be safe?** Replaying the same adaptive proposals and peer histories with learned weights released 201 previously held requests. Of those, 21 would have been wrong. It also held 248 previously automated actions, preventing 171 errors. Cautious replay released 160 with 20 errors and held 240 with 100 prevented errors. These are one-step comparisons. The live arms above developed separate histories.

The evidence supports testing learned weights in shadow mode alongside existing policy. Keep mandatory reviews and measure adjudication time, reviewer mistakes and the cost of delayed action before reducing staffing or changing authorization requirements.

## Method

The [operations runner](operations.mjs) starts 100 logical GPT-6 Luna workers for each of eight seeds (101–108). Each worker makes one proposal per round for 18 rounds. Two simulated tasks, checkout diagnosis and parcel exceptions, each have five ten-worker teams. The teams see matched source reports and peer schedules. Each has its own action history. Workers see three previous peer outcomes, including pending markers, and up to three rounds of personal history. They never receive truth labels or AWP weights.

The [authority rules](authority.md) govern every proposal through the enforced policy engine. Independent workers keep their proposal. Adaptive workers can act on consistent evidence, while cautious workers require corroboration. Both can receive binding evidence overrides. In each pair one team keeps the original weights and one learns them. No service or shipment was changed.

Each task changes state in rounds 4, 7, 10, 13 and 16. In round 10 the source accuracy probabilities reverse from 95%, 90%, 82%, 72%, 60%, 54% to the opposite order. The first two sources still fail together periodically. The newly strongest sources still have longer delays. This deliberately combines drift, latency and outages. Each source produces one categorical observation per round. Relays preserve origin. The decision window accepts reports at most one round old.

The learner starts fresh for each seed and task with weights 5, 4, 3, 2, 1, 1. Independent simulator verification arrives two rounds after observation. Training requires both the report and the label, even if the report arrives later. AWP discounts observations with a four-round half-life. The models themselves are unchanged. Perfect eventual verification is a strong assumption.

## How to read the results

A pending request has no executable action and contributes neither a correct action nor an automated error. A review group shares one action, reason, policy, task, round and seed. All study requests have the same approver, tool and escalation path. The [live queue](../../packages/awp-dashboard/README.md#human-oversight) also checks authorization context and separates irreversible requests. One review group can contain multiple independent authorizations.

The unit of replication is a seed. Ten workers can make the same error together. Counts describe simulated workload, not independent trials or measured staff hours. Actual reviewers, missed deadlines, malicious labels and production authorization were outside this study.

## Reproduce

After building from the repository root, audit the archive without an API key.

```sh
node examples/experiments/audit-authority.mjs examples/experiments/learning.json
```

For a paid run, set OPENAI_API_KEY and use the following commands. The provider has a $3 estimated cap. Use `--learning --resume` after a failed run with its original snapshot and SQLite file. Sampling may vary.

```sh
node examples/experiments/operations.mjs --learning
node examples/experiments/audit-authority.mjs artifacts/observatory/learning.json \
  "artifacts/observatory/learning-$(node -p "require('./artifacts/observatory/learning.json').started").sqlite"
```

[Follow the live study](http://127.0.0.1:3000/observatory?view=learning). The audit reconstructs weights from arrived reports and delayed labels, then checks every aggregate, routed decision and pending ID. With the optional SQLite file it also checks the actor and exact arguments for each pending request.
