# Recovery after a hidden state change

## Evaluation plan

Seeds 61–64 are the exploration set. Freeze the same five policies and use 65–68 as a check. Rank by mean cycle of confirmed recovery on changed teams. Confirmation requires at least eight of ten correct twice consecutively after the change. The earliest confirmation is cycle +2. Score failures as +9, one beyond the observation window, and report failures separately. Break ties by higher accuracy across the eight post-change cycles, then higher accuracy on unchanged controls, then fewer team rounds with an intervention. Report both splits. This is a speed-first preference, not a universal objective.

## Reproduce

After building the monorepo with Node 22, run the following from the root with OPENAI_API_KEY available to the runners.

```sh
node examples/experiments/recovery.mjs
node examples/experiments/recovery.mjs --shared
node examples/experiments/audit-recovery.mjs artifacts/observatory
```

Each runner uses AWP's OpenAI provider with a $2 estimated ceiling per invocation. Start the dashboard in another terminal with `npm run start -w packages/awp-dashboard`. Open `/observatory?view=recovery` and choose a study. The reader polls every four seconds for a complete round in artifacts/observatory/recovery.json or shared.json. Set AWP_WORKSPACE to the checkout root if needed. One writer per study. A new run replaces its local snapshot. Use `?view=reference` for the committed data, and `node examples/experiments/audit-recovery.mjs` to check the archives without credentials.

## Protocol

Each seed starts 100 logical GPT-6 Luna workers with fresh histories, arranged as five pairs of ten-worker teams. Each policy governs one pair from round one. A worker sees a fresh 80%-accurate sensor, its own estimates and the previous estimates of four teammates sampled without replacement. The first round has no peers. Every decision is a separate model call. At most 32 calls per runner are in flight. All teams use matched local IDs, model seeds, peer schedules and sensor error masks. Only the simulator and dashboard see truth.

Wait until all ten teams have at least eight correct decisions for two consecutive rounds. Abort if this takes more than 20 rounds. On the next round flip the hidden bit for one team per pair and leave the other unchanged. The agents receive no change signal. Evaluate eight rounds, allowing all responses to feed future decisions. This is a synchronized, correct-consensus gate for experimental control. A production operator generally cannot observe this gate.

- **Independent sensors.** Peer only gets no extra evidence. Always pool broadcasts the current count of ones among ten sensors, including the recipient. The remaining policies act when at least seven fresh sensors oppose the last team majority. A tied previous vote cannot trigger an alert. Pool broadcasts the tally. Reset clears each worker's decision history and suppresses peer input that round. Both combines those actions.
- **Shared source stress test.** Six workers use copies of one sensor. Four others have separate sensors. All workers know this arrangement. Raw tally counts all ten readings. Unique tally counts each of the five sources once. On dissent shares the unique tally only when sources disagree. On conflict shares it only when at least four sources oppose the previous majority. Peer only remains the comparison. This second study was designed after observing early independent runs. Explore seeds 71–73 and check 74–76 separately.
- **Offline majority.** Use one vote per current independent source. Ties keep the prior prediction, initially zero. Replay over the same observed windows without new model calls. Score two consecutive correct majority decisions as recovery. This is a diagnostic for how much work simple aggregation could do. A single broadcast decision has different failure consequences than ten separate decisions.

Relapses count recovered seeds that later fell below 8/10. Actions count team rounds with an intervention across both members of the pair after the change. Every arm makes the same number of model calls. The action count does not measure dollars or latency.

These rules run in the study harness. No production PolicyEngine defaults change. The unit of comparison is the matched seed, not each vote. The small number of seeds, binary state, known source mapping, single model and one synchronized change limit generalization. Teams have separate pre-change calls and histories. Model sampling can vary even with the same seed. Conditions differ between studies, so compare policies within each study.

## Traces to inspect

- Independent sensors, `?view=reference&seed=62&cycle=4&id=40`. The triggered tally gets 10/10 at +1. At +2 the conflict disappears, the tally stops, and the score falls to 7/10. The team never confirms recovery. The continuous pool holds 10/10 at +2.
- Shared sources, `?view=reference&shared=1&seed=75&cycle=4&id=40`. Truth is zero. Six workers see copies of one wrong reading and four have separate correct readings. The unique tally correctly reports just one source voting one out of five. All six workers with the wrong reading choose one anyway. Broadcasting provenance cannot guarantee that recipients will use it.

## Results on December 14

The two runs completed 9,800 and 6,500 GPT-6 Luna calls respectively, at a combined estimated $0.330082. All 14 seeds passed the consensus gate. Correct counts cover the eight post-change rounds. A speed of 9 for an unrecovered seed is a scoring penalty, not an observed recovery.

### Independent sensors

| Policy | Mean speed | Explore / holdout | Misses | Relapses | Changed / 640 | Stable / 640 | Actions |
|---|---:|---|---:|---:|---:|---:|---:|
| Always pool | 2.25 | 2.25 / 2.25 | 0 | 1 | 622 | 634 | 128 |
| Alert + pool | 3.125 | 4 / 2.25 | 1 | 5 | 527 | 516 | 6 |
| Alert + both | 3.125 | 4 / 2.25 | 1 | 5 | 525 | 516 | 6 |
| Alert + reset | 3.375 | 4 / 2.75 | 1 | 6 | 513 | 517 | 6 |
| Peer only | 3.5 | 4.25 / 2.75 | 1 | 6 | 509 | 519 | 0 |

Continuous pooling ranked first in each split. On holdout, both tally alerts tied its recovery time but lost at least 43 correct decisions out of 320. The speed advantage over triggered pooling in the full sample came entirely from seed 62. At +1 the combined alert had 71/80 correct versus 67/80 for continuous pooling. The latter was stronger across the full window.

### Shared source stress test

| Policy | Mean speed | Explore / holdout | Misses | Relapses | Changed / 480 | Stable / 480 | Actions |
|---|---:|---|---:|---:|---:|---:|---:|
| On conflict | 3.67 | 2.67 / 4.67 | 0 | 2 | 361 | 417 | 8 |
| Raw tally | 3.83 | 2.67 / 5 | 0 | 2 | 364 | 416 | 96 |
| On dissent | 4.5 | 4 / 5 | 0 | 1 | 358 | 416 | 68 |
| Unique tally | 5.17 | 5.33 / 5 | 0 | 1 | 359 | 421 | 96 |
| Peer only | 5.33 | 5.33 / 5.33 | 0 | 1 | 335 | 416 | 0 |

Raw tally won the exploration tiebreak. Conflict-triggered unique counts won on holdout. The speed difference between them comes entirely from one round on seed 75. Conflict-triggered pooling used 88 fewer team interventions but sacrificed three correct changed-team answers overall. The evidence supports a tradeoff, not a reliable speed advantage.

### Operational implication

An offline majority of independent sources recovered in 2.125 rounds with independent sensors (63/64 changed rounds and 64/64 stable rounds correct), and 2.5 rounds with shared sources (44/48 on each side). Its speed matched or beat the fastest live policy in each seed. This uses one decision per round, whereas the fleet threshold requires eight correct workers. For this symmetric binary problem, compute that baseline directly. Keep each contribution linked to its source, and retain the independent estimates for review. Test the rule in shadow mode before delegating decisions to it. Unknown reliability, repeated changes, delayed observations and incorrectly identified sources remain untested.
