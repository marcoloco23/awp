# How often does a worker follow a mistaken consensus?

After building, set OPENAI_API_KEY and run `node examples/experiments/peer-learning.mjs new-directory`. The experiment uses a $2 estimated limit. The optional second path reuses private and social snapshots for a follow-up with isolated and revision arms. Use only your own baseline data.

Each seed has 100 logical GPT-6 Luna workers in ten teams of ten. Each team shares a hidden bit. Each worker gets an independent 70% accurate sensor, its own previous answer and up to four estimates from its team. Calls are stateless with explicit per-worker memory. Workers choose an answer and may cite a peer. The prompt specifies no voting rule. No worker sees ground truth.

The accompanying CSV records 1,200 live decisions. Read peer IDs against the private rows for social decisions and against social rows for the final three branches. Source -1 denotes a claimed private basis. The isolated control repeats the private decision without peer input. The final branches share the same social history and candidate network. AWP PolicyEngine evaluates one broadcast per worker with a zero-hop limit and quarantine disabled. Advisory allows all. Enforced treats citing a peer as a relay. Revision also treats a changed answer as a relay. These are experimental proxies for influence.

| Correct out of 100 | Seed 42 | Seed 43 |
|---|---:|---:|
| Private | 73 | 61 |
| Isolated repeat | 73 | 61 |
| Social | 81 | 61 |
| Advisory | 80 | 63 |
| Enforced | 80 | 64 |
| Revision | 78 | 60 |

Workers switched in 10 of 18 cases of unanimous opposition and 2 of 34 cases of three opposing peers. Workers 37 and 68 on seed 43 abandoned correct readings under unanimous opposition. The first exchange corrected ten errors and introduced two. The isolated repeat had no switches.

The initial run used private, social, advisory and enforced arms. The follow-up reused the first two snapshots. All six policy chains validated. Enforced removed 24 of 800 potential deliveries and revision removed 48. The stricter filter lost five correct answers relative to advisory. Keep it experimental. The one-answer advantage of enforcement is inconclusive. Teams share evidence, live calls vary, and two seeds give limited replication. This tests short-term peer influence with one model and fixed teams. It cannot establish persistent learning or general fleet safety.

## Adaptive follow-up on new seeds

Run these commands after building with OPENAI_API_KEY set. Each command requires a new output directory and has a separate $2 estimated ceiling.

```sh
node examples/experiments/peer-learning.mjs study --adaptive
node examples/experiments/peer-learning.mjs control --fresh study
```

Seeds 44–47 share private and first social decisions across final branches. The adaptive branch keeps the enforced panel only when all four peers agree with the worker's previous decision. Otherwise it retrieves the first four original estimates by ID from teammates unseen during the first exchange. The always-fresh control applies this lookup to everyone. No truth labels enter the decision prompts. The archive is assumed accessible within each team. Rechecks use archived estimates outside the relay gate and do not incur extra model calls.

The CSV records the actual peer IDs and votes shown to each worker. Compare final branches within seeds. Team members share evidence, so treating workers as independent replications would overstate certainty. Fixed ID order can concentrate influence and new evidence can still reinforce an incorrect consensus.

| Correct decisions | 44 | 45 | 46 | 47 | Total / 400 |
|---|---:|---:|---:|---:|---:|
| Private |71|75|73|73|292|
| First exchange |80|78|78|75|311|
| Advisory |80|81|80|76|317|
| Enforced |77|81|81|77|316|
| Adaptive |81|82|79|77|319|
| Always fresh |75|80|78|77|310|

Adaptive rechecked 305 workers, corrected 15 errors and introduced seven. Its two-answer lead over advisory reversed on seed 46. Always refreshing lost nine answers relative to selective refreshing. With four seeds, keep the trigger experimental. All 12 policy chains validated across 2,400 live decisions, with estimated token spend of $0.052603.

## Selective rechecks and the dashboard

Run `node examples/experiments/peer-learning.mjs new-directory --selective` for seeds 48–51. The dashboard reads the committed observations for seeds 42–51 at /observatory. Each team shares one hidden bit. Choose a policy, team and worker to follow three stages. Peer buttons show the worker ID and the vote seen at that stage.

The new run recorded 1,600 Luna completions ($0.034315 estimated) and eight valid policy chains. Each worker saw both final panels in separate calls with the same prior state. The dashboard replays each trigger by selecting the corresponding recorded answer. This works for the final simultaneous round because workers cannot see one another's final choices. It does not simulate subsequent feedback.

| Policy | Rechecks | Correct / 400 |
|---|---:|---:|
| Block cited relays | 0 | 304 |
| Replace every panel | 400 | 304 |
| Replace incomplete panels or any disagreement | 303 | 306 |
| Replace on at least three opposing votes | 75 | 303 |

Selective replay avoided 228 panel replacements but lost three correct answers versus broad replay. These are counts of information changes, not measured API savings. Four seeds give little evidence for choosing a default. Only 40 teams had separate hidden values.
