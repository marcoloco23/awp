# Who decides when evidence changes?

## Protocol

Each seed starts 100 logical GPT-6 Luna workers. Five ten-worker teams independently triage checkout incidents and five classify parcel exceptions. The [operations simulator](operations.md) supplies matched reports, unreliable sources, copies, delays, periodic failures of the two strongest sources and three state changes per task in 12 rounds. No real orders or services are touched.

Every worker first proposes an action without seeing the AWP recommendation. Every proposal goes through the enforced PolicyEngine. The selected outcome, including a pending marker for a held action, feeds the next round's peer context and up to three rounds of individual history. The model never receives ground truth. The policies use the same local worker IDs, peer schedules and request seeds. Calls can still vary. Separate histories make these trajectories different from a replay.

The [authority API](../../packages/awp-agent/README.md#adaptive-authority) uses the [evidence aggregator](../../packages/awp-utils/README.md#deterministic-evidence). Source weights in configured order are 5, 4, 3, 2, 1, 1. Recent evidence covers this round and the previous one. Current evidence covers only this round. The policies are fixed rules that adapt to observations, without training or updating model parameters.

| Policy | Decision rule |
|---|---|
| Independent | Keep the worker's proposal. |
| Weighted | Bind the recent winner. Hold ties or absent evidence. |
| Guarded | Bind only with at least three eligible recent sources and a lead of three weighted points. Otherwise hold. |
| Cautious | Require the guarded test plus the same current winner with at least two current sources and a three-point lead. Accept a matching proposal or override a conflicting one. Otherwise hold. |
| Adaptive | Start with cautious. Also allow a proposal matching both winners or a revision supported by the strong current winner. Otherwise hold. |

Both three-way policies hold missing current data or unresolved same-source conflicts. Existing required approvals take precedence. Counts of eligible sources include dissenters. An agent route means the proposal was retained. A fixed evidence route can match the original proposal. Each held proposal creates its own pending request even if other workers proposed the same action.

## Reproduce

From the repository root after building, run `node examples/experiments/audit-authority.mjs` to replay the archived routing choices without credentials. With OPENAI_API_KEY set, run `node examples/experiments/operations.mjs --authority` for a new paid study with a $3 estimated cap. Use one writer. The local snapshot is `artifacts/observatory/authority.json`. Its sibling `authority-<started>.sqlite` is an isolated study queue. The runner verifies the event chain before marking the run complete. The archive contains approval references, not the database.

Open `/observatory?view=authority` for live rounds and `?view=routing` for the reference run. Select Pending or Errors and click a nonzero cell to inspect a matching worker. In seed 91 worker 30 proposed payments in round 2 and evidence selected monitor. In round 4 the same worker proposed database and the decision went to review.

## How to read the comparison

Seeds 91–94 are exploratory. Seeds 95–98 check the same frozen rules. Each policy handles the same number of proposals. Lower loss is better under the selected assumption. Loss equals incorrect automatic actions plus pending requests multiplied by review cost. The slider starts at 0.25 error equivalents per review. This is hypothetical, not a measured cost. It excludes reviewer mistakes and wait times. Review outcomes stay unknown. Individual votes are correlated within teams, and repeated rounds reuse sources. The number of independent seeds is small.

## Recovery and review audit

A worker produced an out-of-vocabulary response three times during seed 96, round 10. The runner stopped at 69 complete rounds. We retained the original approval queue, discarded the incomplete round and repeated it. Retries now give an explicit list of permitted labels. The runner regenerated and compared the scenario inputs and restored the last routed actions from every finished round. The policies and primary prompts stayed fixed.

For a failed run, use `node examples/experiments/operations.mjs --authority --resume`. Resume requires an unchanged configuration and matching pending approval IDs. It includes the earlier spend against the cap. A partially written approval batch needs reconciliation before resuming. Verify a local run and the pending queue together with `node examples/experiments/audit-authority.mjs artifacts/observatory/authority.json artifacts/observatory/authority-<started>.sqlite`, substituting the recorded start timestamp.

## Results · December 15

The fleet completed 96 rounds across eight seeds, producing 9,600 retained GPT-6 Luna proposals. There were 9,703 provider calls including 103 calls outside the retained rounds, costing an estimated $0.315951 in total. The audit matched all 1,255 pending requests to the local approval records by ID, actor and exact tool arguments. No person evaluated those cases.

| Policy | Agent | Evidence | Pending | Correct | Wrong | Accuracy among automated actions | Loss at 25% |
|---|---:|---:|---:|---:|---:|---:|---:|
| Independent | 1,920 | 0 | 0 | 1,151 | 769 | 59.95% | 769 |
| Weighted | 0 | 1,860 | 60 | 1,620 | 240 | 87.10% | 255 |
| Guarded | 0 | 1,670 | 250 | 1,520 | 150 | 91.02% | 212.5 |
| Adaptive | 1,200 | 375 | 345 | 1,444 | 131 | 91.68% | 217.25 |
| Cautious | 943 | 377 | 600 | 1,260 | 60 | 95.45% | 210 |

Across the full sample, cautious had the lowest loss for review costs of 0–25% of an error, guarded at 26–47%, and weighted at 48–100%, using integer percentage steps. This depends on the assumed cost of deferral. No winner was stable across the split at 25%. Guarded led exploration with 115 versus adaptive at 139.25. Adaptive led the held-out seeds with 78 versus guarded at 97.5 and cautious at 92.5.

Adaptive overrode 375 proposals. Comparing each override with the original proposal, 365 changed a wrong answer to a correct one and ten changed a correct answer to a wrong one. These counts describe the immediate selection and exclude feedback effects. All ten harmful overrides occurred on held-out seeds. In the 480 proposals immediately following state changes per policy, adaptive made 29 errors and held 111. Guarded made 60 errors and held 130.

Review volume is a deployment constraint. The 345 adaptive requests came from just 42 distinct seed, round and task combinations. Grouping related requests for presentation could save attention. Each action still needs its own authorization. Measure actual review time, reviewer accuracy and performance on unrelated tasks before selecting a production default.
