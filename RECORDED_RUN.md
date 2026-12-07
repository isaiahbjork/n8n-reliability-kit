# The recorded run

`executions/` holds one run of `npm run chaos` on 2026-12-07 (UTC) against n8n 3.4.4 in Docker:

- `chaos-report.json`: the traffic that was sent and what each flow left in its CRM (the README table).
- `executions.json`: every execution of the two example flows (281 kit runs, 266 typical runs), the 19 dead-letter runs, the replay, the heartbeat monitor's alert and the digests, each with its path through the nodes and n8n's own per-node milliseconds.

Seed 7, so `npm run chaos` sends the same 266 deliveries. The CRM's 5% failures are random per call, so a new run's counts move by a few.

## The Claude call

The daily digest asks Claude to explain the most common open failure in two sentences. It sees the workflow and node names, the error texts and the count, never a payload.

| | |
|---|---|
| Model | `claude-haiku-5-5` |
| Calls in the recorded run | 2 (the first ran out of tokens; see below) |
| Tokens | 596 input, 459 output (thinking included) |
| Cost | about $0.0003 at $0.10 / $0.50 per million tokens |

What it said about the four held registrations:

> The invariant check "amount_paid_cents" failed 4 times in "Example · Form to CRM (with the kit)": each received amount is about 11% above the expected value, a consistent ratio of 10/9. That pattern suggests a fee, tax, or rounding step is being applied on one side of the comparison but not the other, so check the amount calculation in the node that feeds this stop.

(The cause in the sample data: the TEAM10 coupon was recorded but the full price was charged, so paid = expected × 10/9.)

One correction while recording: the first digest of this run had `max_tokens: 160`, and Haiku 5.5 spent it all thinking, so the email went out without an explanation. The workflow now allows 1,024 tokens at `effort: low`, and the digest above (298 input, 299 output tokens) was sent again from the same run's tables.

The key is passed to the n8n container with `docker run --env-file` and read by the HTTP Request node as `$env.ANTHROPIC_API_KEY`; it is not in any workflow, execution or file in this repo. Without a key the digest skips the explanation and everything else runs the same.
