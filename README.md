# CoT-Transcribe-Rule

**Sparse, evidence-based decision annotations for tool-using conversations.** [中文规则与接口说明](RULES.zh-CN.md)

Some providers expose a single reasoning-token count at the end of a turn, even if the turn contains many tool calls. Where would an explanatory annotation be useful? This reference implementation estimates a few candidate positions from observable timing. A separate, optional writer can summarize the action and the public evidence available at each position.

**A generated note is a post-hoc annotation, not recovered model reasoning.** Timing cannot reveal private text, prove that reasoning took place at a particular point, or provide accurate per-step billing. Every generated record is marked `inferred_gap`. Keep native summaries intact.

## Run locally

Node.js 18.19+; no package installation, credentials, server or network required.

```sh
node cli.mjs example.json         # positions and token estimates
node cli.mjs --jobs example.json  # isolated, bounded writer inputs
node cli.mjs - < example.json     # or read a single turn from stdin
node demo.mjs                     # offline writer using two prepared notes
node --test rules.test.mjs
```

The example compares two monthly sales reports. It contains six phases but produces only two tickets:

| Index | Action | Adjusted wait | Estimated tokens | Selected |
|---:|---|---:|---:|:---:|
| 0 | List reports | 1,200 ms | 100.88 | |
| 1 | Read April | 600 ms | 50.44 | |
| 2 | Read May | 300 ms | 25.22 | |
| 3 | Compare changes | 7,500 ms | 630.50 | ✓ |
| 4 | Check units | 900 ms | 75.66 | |
| 5 | Report the largest gain | 4,500 ms | 378.30 | ✓ |

The first writer sees both monthly totals and the comparison action. It does **not** see the comparison result, the unit check or the final answer. The last writer can use the verified results. The estimates are floored only after selection; unassigned budget is not redistributed.

```json
[
  { "source": "inferred_gap", "scope": "phase", "index": 3, "anchor": "delta", "estimatedTokens": 630 },
  { "source": "inferred_gap", "scope": "phase", "index": 5, "anchor": "reply", "estimatedTokens": 378 }
]
```

## Rule

Use a **single completed turn** with `N` effective phases. A phase starts when the request or previous tool result is handed to the model, and ends at the first observable output or tool intent. Merge parallel actions before counting phases. Exclude setup, retries, tool execution, approval delays and client buffering. Timestamp events at receipt using a monotonic clock.

For phase `i`, let `t` be its measured wait, `b` a route-specific latency floor and `g` the cost of visible generation **inside** that wait (for example, buffered arguments). Let `T` be the final reasoning-token count.

```text
w[i] = max(0, t[i] − b[i] − g[i])
E[i] = T × w[i] / sum(w)
select i if E[i] ≥ max(96, 1.5 × T / N)
```

- `96` avoids filling trivial gaps. The relative term scales with the number of effective phases. No fixed top-k. Both constants are heuristic starting points.
- Within a contiguous repeated-operation group, keep the largest qualifying peak; a failure or new decision starts a fresh group. Ties favor the first qualifying peak in that group.
- If nothing qualifies, use the unique largest positive weight. With no usable weight or a tied fallback, emit a single `scope: "turn"` ticket attached to the last answer, not a claim about one exact location.
- Zero, unknown or inconsistent usage, incomplete turns and turns with a native summary receive no generated notes. Never add counters from repeated stream snapshots.

## Input and API

See [example.json](example.json) for the full input. `completed: true`, `hasNativeSummary: false`, `outputTokens` and `reasoningTokens` are explicit. **`outputTokens` includes reasoning.** If a provider reports visible output separately, normalize by adding `reasoningTokens` once. Unknown counters stay unknown.

Each element of `phases` needs a unique non-sensitive string `id` and nonnegative integer `waitMs`. The final phase is the answer. Optional fields:

| Fields | Purpose |
|---|---|
| `baseMs`, `generationMs` | Direct measurements override estimates; explicit `0` is respected. For pre-adjusted waits, set both to `0`. |
| `visibleBytes`, `preBytes` | UTF-8 byte count of this phase's visible output and the subset generated before the first event. Supply totals for **all** phases when using byte ratios. |
| `streamMs` | First-to-last text duration of the final answer, used to learn generation speed for later turns. |
| `group`, `split` | Optional opaque repeat-group label; `split: true` begins a new group even if the label matches. |
| `action`, `result`, `exclude` | Public text for annotation; `exclude: true` removes this phase from writer inputs, not from timing. `request` is optional public text on the turn. |

`TimingHistory` retains up to 64 numeric samples per series. Use separate instances for each route, model and account generation. Initial and follow-up waits have separate 20th-percentile floors. Below five samples the defaults are 250 ms, 120 ms and 80 tokens/s. Cost is estimated from `(outputTokens − reasoningTokens)` and each phase's share of bytes. Output already streamed after the first event is not charged again. [Exact rules and rounding](RULES.zh-CN.md#timing).

```js
import { annotate, TimingHistory } from './rules.mjs';

const history = new TimingHistory(); // keep across turns on one route
export async function label(turn, writer, signal) {
  return annotate(turn, writer, { history, signal });
}
```

`estimate(turn, history?)` returns tickets only. `buildJob(turn, ticket)` returns a bounded input for a ticket from the **same immutable turn**. `annotate` snapshots the turn, calls `estimate` once, then invokes `writer({ instruction, input }, { signal })` for each usable ticket. Use `estimate` **or** `annotate` once per turn per history to avoid double sampling. See [demo.mjs](demo.mjs) for a runnable example.

## Data handling

1. Use authorized, redacted text only, including the request. `--jobs` prints that text. Never pass credentials or unrestricted history. Give the writer a fresh context and no tools, memory or later events.
2. The writer returns one short plain-text line, or an empty string for insufficient evidence. Invalid or absent notes are omitted. Exceptions and cancellation propagate to the caller. Validate grounding before use: format checks cannot verify factual accuracy.
3. Store notes separately from the conversation. Recheck the turn revision and action ID before attaching results; deduplicate on turn, revision and anchor. Only materialize accepted notes at export time. Do not feed them back to the original model or label them as native text.
4. Queueing, cold starts, hidden retries and inaccurate byte ratios can shift peaks. If delays cannot be separated, use turn scope or skip the record. The examples are synthetic checks of behavior, not accuracy benchmarks.
