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
