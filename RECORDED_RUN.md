# The recorded run

`executions/` holds one run of `npm run chaos` on 2026-12-07 (UTC) against n8n 3.4.4 in Docker:

- `chaos-report.json`: the traffic that was sent and what each flow left in its CRM (the README table).
- `executions.json`: every execution of the two example flows (275 kit runs, 266 typical runs), the 13 dead-letter runs, the replay, the heartbeat monitor's alert and the digests, each with its path through the nodes and n8n's own per-node milliseconds.

Two sets of answer times: the README's (221 ms median, 975 ms p95) are measured by the sender over the 266 deliveries; `executions.json` measures inside n8n, from execution start to the Respond to Webhook node, over all 275 intake runs (the 266 deliveries plus 9 replays). The digest's "275 deliveries" counts the same 275 runs.

Seed 7, so `npm run chaos` sends the same 266 deliveries. The CRM's 5% failures are random per call, so a new run's counts move by a few.

## The Claude call

The daily digest asks Claude to explain the most common open failure in two sentences. It sees the workflow and node names, the error texts and the count, never a payload.

| | |
|---|---|
| Model | `claude-haiku-5-5`, `effort: low`, `max_tokens: 1024` |
| Calls in the recorded run | 1 |
| Tokens | 298 input, 123 output (thinking included) |
| Cost | about $0.0001 at $0.10 / $0.50 per million tokens |

What it said about the four held registrations:

> The "Stop: invariant failed" node in "Example · Form to CRM (with the kit)" fired 4 times because amount_paid_cents came out about 10% higher than expected on every failing record (for example 49800 vs 44820). That pattern suggests a tax, fee, or rounding step being applied twice or a discount being dropped, so check the amount calculation nodes first.

(The cause in the sample data: the TEAM10 coupon was recorded but the full price was charged, so paid = expected × 10/9.)

While building the kit, an earlier run's digest had `max_tokens: 160`; Haiku 5.5 thinks before it answers and spent all of it, so that email went out without an explanation. The digest now allows 1,024 tokens at low effort and skips the box when no text comes back.

The key is passed to the n8n container with `docker run --env-file` and read by the HTTP Request node as `$env.ANTHROPIC_API_KEY`; it is not in any workflow, execution or file in this repo. Without a key the digest skips the explanation and everything else runs the same.
