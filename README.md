# n8n-reliability-kit

Importable n8n sub-workflows that stop duplicate records and silent failures: an idempotent webhook intake, a contact upsert, a guarded call with backoff, a dead-letter queue with replay, and a heartbeat monitor.

<p align="center"><img src="docs/chaos.gif" width="900" alt="The chaos run console. The same 266 webhook deliveries go into two n8n flows. The typical build's duplicate contacts climb to 86 while the kit's stay at 0 and its blocked duplicates climb to 66; the CRM goes down for 12 seconds and the kit's open dead letters rise, then are replayed; at the end the typical build has lost 29 submissions and the kit none."></p>

**Same traffic into two n8n flows** (200 form submissions as 266 deliveries: 66 sent twice, 14 people whose older form arrived after their newer one, a CRM that fails 5% of calls and goes down for 12 seconds):

| | Typical build | With the kit |
|---|---|---|
| Duplicate contacts | 86 | **0** |
| Duplicate deals | 48 | **0** |
| Submissions lost | 29 | **0** (9 waited in dead letters, then replayed) |
| Deals with the wrong amount | 3 | **0** (4 held for a person) |
| Contacts showing an older form's data | 14 | **0** |
| Alert for a switched-off schedule | none | **23.6 s** after it was switched off (20 s cadence, 10 s grace) |
| Answered the webhook, median / p95 | 49 / 254 ms | 221 / 975 ms |

The typical build's duplicates depend on a CRM that accepts a second contact with the same email, as Pipedrive and Close do. HubSpot rejects it (409), so there the same retries would show up as failed runs and lost submissions instead.

A real run on n8n 3.4.4 in Docker, recorded in [`executions/`](executions): 275 kit executions with per-node timings, and the [report](executions/chaos-report.json) the table comes from. **[Watch the run (50 s video)](https://isaiahbjork.github.io/n8n-reliability-kit/)** · [Make and Zapier equivalents](make-zapier.md)

## Quickstart

Docker and Node 20 or later. No API key needed.

```sh
git clone https://github.com/isaiahbjork/n8n-reliability-kit && cd n8n-reliability-kit
npm run up -- --fast    # n8n 3.4.4 and Mailpit in Docker, the CRM stand-in, then loads the kit
npm run chaos           # the run above, about 2.5 minutes; watch it at http://localhost:45710
```

Then open n8n at http://localhost:45678 (owner login in `.env.example`), the alert and digest emails at http://localhost:45725, and `npm run export` to write your own `executions/executions.json`. `npm test` runs the unit tests; `npm run down` stops everything.

`--fast` sets the schedules the chaos run needs (the "nightly" sync every 20 s, the monitor every 10 s). Without it the workflows load with production schedules: sync at 02:00, monitor every 15 minutes, digest at 08:00.

## What's in it

| Sub-workflow | What it does |
|---|---|
| **Kit · Idempotent intake** | Derives a key (the provider's event id, else an `Idempotency-Key` header, else a SHA-256 of the normalized payload) and claims it. A repeat delivery gets `200` with the first run's status and result and does nothing else. |
| **Kit · Upsert contact** | Finds the contact by normalized email, then by phone in E.164, and updates it, or creates it once. An older form only fills fields that are still empty. |
| **Kit · Guarded call** | Checks invariants before anything is written (`amount_paid_cents: expected 67230, got 74700` stops the run), then makes the call with exponential backoff that honours `Retry-After` (up to 8 s). A HubSpot batch answer with errors counts as a failure. |
| **Kit · Dead letter** | The error workflow. Stores the failed run's workflow, node, error, key and payload, and sends one alert email per node per 15 minutes. **Kit · Replay** re-posts stored payloads with their original keys, and releases a held delivery once a person has fixed it. |
| **Kit · Heartbeat** + **monitor** | The last node of each scheduled workflow records a success; the monitor alerts when one is overdue ("Nightly CRM sync hasn't succeeded since 02:00 UTC"), and moves deliveries whose run stopped mid-way (an n8n restart after the 202) to dead letters. **Kit · Daily digest** emails runs, duplicates blocked, retries and open dead letters, and with an API key, two lines from Claude on the most common failure. |

State lives in three n8n Data Tables (`kit_keys`, `kit_dead_letters`, `kit_schedules`). The examples in `workflows/example-*.json` show the kit wired into a form-to-CRM flow and a nightly sync, next to the typical build it is measured against.

## How it works

```mermaid
flowchart LR
  F["Form or provider<br/>webhook"] --> W["Webhook"]
  W --> I["Kit · Idempotent intake<br/>claim the key"]
  I -->|"seen before"| D200["200 + first result"]
  I -->|"new"| A["202 Accepted"]
  A --> C["Kit · Guarded call<br/>amount paid checks"]
  C --> U["Kit · Upsert contact"]
  U --> G["Kit · Guarded call<br/>upsert deal by key"]
  G --> M["mark the key done"]
  C & U & G -. "fails" .-> DL["Kit · Dead letter<br/>payload + key, one email"]
  DL --> R["Kit · Replay"] -->|"same key"| W
  S["Scheduled workflow"] --> H["Kit · Heartbeat"]
  MON["Kit · Heartbeat monitor"] -->|"overdue"| E["alert email"]
```

The logic that matters is in plain JavaScript in [`lib/`](lib): key derivation, the claim, contact matching, backoff, invariants, heartbeat and digest. [`scripts/build-workflows.mjs`](scripts/build-workflows.mjs) inlines those files into the Code nodes and writes `workflows/*.json`, so n8n runs the same code the unit tests import. CI rebuilds the JSON and fails if it differs from what is committed.

## Why it's built this way

- **Claim by insert, then read.** Data Tables have no unique index, so "insert if absent" isn't available. Each delivery inserts a row and reads back every row for its key; SQLite gives ids in insert order, so all readers agree that the lowest live id wins. `npm run race` sends six copies of one delivery at once, eight rounds: one is accepted each time (CI runs it too).
- **Answer after the claim, not before.** Providers retry webhooks that answer slowly, which is where many duplicates start. The claim costs two Data Table calls, so the kit answered in 221 ms at the median and under 1 s at p95, outage included, and a duplicate still gets the first run's result.
- **Failed claims are dead, held claims are not, and every claim has a lease.** After a failure, the provider's own retry or a replay runs again. A delivery stopped by a check stays held, so retries of it don't fail the same check over and over, until a person releases it through Replay (every chaos run, and CI, releases one with a corrected amount). A claim still in flight after 10 minutes means its run died without reaching the error workflow, say in an n8n restart. The webhook was already answered, so no retry is coming: the heartbeat monitor moves the claim to dead letters with its payload, ready to replay.
- **Upsert by email, then phone, with event time.** People retype their email in other cases and their phone in other formats. A phone match only counts when the emails don't disagree, so two people on one office line stay two contacts. The contact is read by id before it is patched, because search results lag behind writes (HubSpot's do). Out-of-order retries are real: an older form may only fill empty fields. Two new deliveries for one person can both miss in search; a second claim makes only one of them create.
- **Retries in code, not n8n's "Retry on fail".** n8n's setting retries every error, including a 400 that will never succeed, 2 to 5 times at a fixed wait of at most 5 s. The kit retries only network errors, 408, 429 and 5xx, backs off exponentially with jitter, honours `Retry-After`, and counts every retry for the digest.
- **Money in integer cents, compared exactly.** A failed check records both values and writes nothing.
- **Replay re-posts the payload** instead of using n8n's "retry execution", so a replay goes through the intake like any delivery and cannot double-create.
- **Heartbeats, because a switched-off workflow raises nothing.** Only an absence can be detected, so the last node records success and a separate monitor compares it with the cadence.
- **One alert per node per 15 minutes.** The run's 13 dead letters sent 2 emails; the rest is in the digest.
- **Quiet sub-workflows.** They keep failed runs but not successful ones; the parent execution already shows each call's time and output, and a busy webhook would otherwise write five execution records per delivery.
- **More task-runner slots.** A Code node that is backing off holds one of n8n's 10 default runner slots. During the outage that queued new deliveries behind the waits (ack p95 8 s); `scripts/up.sh` sets `N8N_RUNNERS_MAX_CONCURRENCY=32`.

## Use it in your own n8n

Self-hosted n8n only: the kit needs environment settings that n8n Cloud doesn't let you set.

1. Load the kit without touching anything else:
   ```sh
   N8N_URL=https://n8n.example.com N8N_OWNER_EMAIL=… N8N_OWNER_PASSWORD=… KIT_ADMIN_KEY=… \
     node scripts/provision.mjs --production --smtp-credential "Your SMTP credential"
   ```
   It creates the three tables if they are missing, adds any new columns and keeps their rows, updates the Kit workflows in place (so their ids, and every error-workflow setting that points at them, stay the same), and imports no examples. CI runs it twice and checks exactly that. It signs in with the owner's email and password through n8n's own REST API, so an owner who signs in only with SSO or MFA should import by hand: import `workflows/kit-*.json`, create the tables in [`workflows/tables.json`](workflows/tables.json), pick each sub-workflow once in the Execute Workflow nodes, and attach your SMTP credential to the email nodes and a Header Auth credential (`X-Kit-Key`) to the replay and digest webhooks.
2. In each webhook workflow: set the Webhook to answer from a Respond to Webhook node, pass `{ body, headers, webhook, execution_id: $execution.id, scope, key: { eventIdPath } }` to **Kit · Idempotent intake**, and answer by its `duplicate` field. Mark the claim done at the end (see the example).
3. Set **Kit · Dead letter** as each workflow's error workflow.
4. End each scheduled workflow with **Kit · Heartbeat** and add its cadence to `kit_schedules`.

The n8n container needs:

| Variable | Why |
|---|---|
| `N8N_BLOCK_ENV_ACCESS_IN_NODE=false` | the kit reads its settings and tokens from `$env` |
| `NODE_FUNCTION_ALLOW_BUILTIN=crypto` | SHA-256 for payload keys |
| `N8N_RUNNERS_MAX_CONCURRENCY=32` | backing-off calls hold runner slots (see above) |
| `GENERIC_TIMEZONE` | times in alerts ("hasn't succeeded since 02:00") |
| `KIT_CRM_BASE`, `KIT_CRM_TOKEN` | `https://api.hubapi.com` and a private-app token |
| `KIT_ALERT_TO`, `KIT_ALERT_FROM` | who gets alerts and the digest |
| `KIT_SELF_BASE` | where Replay re-posts, as n8n reaches itself (`http://localhost:5678`) |
| `KIT_PUBLIC_BASE` | the editor URL used in alert links and replay instructions |
| `ANTHROPIC_API_KEY` | optional: the digest's two-line explanation |

Tokens are read from the environment by name, so they never appear in execution data. The replay and digest webhooks require the `X-Kit-Key` header (the "Kit admin key" credential that provision creates from `KIT_ADMIN_KEY`):

```sh
curl -X POST https://n8n.example.com/webhook/kit-replay -H "X-Kit-Key: $KIT_ADMIN_KEY" -d '{}'                      # every open dead letter
curl -X POST https://n8n.example.com/webhook/kit-replay -H "X-Kit-Key: $KIT_ADMIN_KEY" -d '{"ids":[14],"release":true}'  # a held one, once fixed
```

Only a 2xx answer closes a dead letter. A held delivery can be released with a corrected record: add `"payload": { … }`.

**HubSpot go-live.** Create the custom properties the example writes: on deals `kit_submission_key` (unique value, the upsert key), `kit_contact_id`, `contact_email`, `submitted_at`; on contacts `kit_last_event_at` (datetime). The example doesn't associate the deal with the contact; in HubSpot add one call to `PUT /crm/v4/objects/deals/{dealId}/associations/default/contacts/{contactId}` after the upsert. The ordering rule needs the form's own timestamp (`submitted_at`); without one, a delivery is dated when it arrives.

## What runs for real, and what is a stand-in

Real: n8n 3.4.4 and every node in `workflows/`, the Data Tables, retries, the error workflow, replay, the heartbeat monitor, SMTP to Mailpit, and the Claude call in the digest (`claude-haiku-5-5`, under $0.001 for the recorded run). See [RECORDED_RUN.md](RECORDED_RUN.md).

| Service | Stand-in | To go live |
|---|---|---|
| CRM | `standins/server.mjs`: a HubSpot-shaped CRM with the v3 contacts, deals, search and batch-upsert endpoints, search that lags 1 s behind new contacts, failure injection. Like Pipedrive or Close, and unlike HubSpot, it accepts two contacts with one email. | `KIT_CRM_BASE=https://api.hubapi.com`, `KIT_CRM_TOKEN` |
| Email | Mailpit: real SMTP to a local catcher | Point the SMTP credential at your provider |
| Form | `scripts/chaos.mjs` sends seeded traffic | Your form tool's webhook |

## Limits

- **At-least-once delivery with idempotent effects, not exactly-once.** The deal is upserted by the delivery's key, so a retry can't add a second one. The stand-in CRM fails before it writes; a real timeout after a contact was created could still repeat that create on retry.
- **SQLite only.** The claims rely on insert order matching commit order, which holds on SQLite (n8n's default). On Postgres, two deliveries within milliseconds could both win, for the delivery key and for the contact create; keep the final write an upsert by key, as the deal is here, or claim through a table with a unique index.
- **Two updates to one existing contact at the same moment can still race:** both read the same last-event time, and the older can write last. Deliveries for one person seconds apart are fine. A per-contact claim would serialize them.
- **The waiting delivery waits 3 s.** If the first create for a new person takes longer (it did during the outage), the second delivery goes to dead letters and replays cleanly.
- **The monitor runs inside the n8n it watches.** If n8n itself is down, nothing alerts; pair it with an outside uptime check on `/healthz`.
- **About one alert per node per 15 minutes:** the check reads, then writes, so two failures in the same second can both email.
- **Timings depend on the host.** The run above used a 2-CPU Colima VM shared with two other n8n instances.
- **The Claude explanation sees only the error text,** never the payload, and it suggests where to look; it doesn't change anything.
- Make and Zapier equivalents are a mapping, not something built or run here.

## Layout

```
lib/          key, claim, contact, retry, http, invariant, heartbeat, deadletter, digest
examples/     the registration form's own logic (totals in cents, deal upsert)
workflows/    generated n8n JSON: 8 kit workflows, 3 examples, the table schemas
scripts/      build-workflows, provision, up/down, chaos, export-executions
standins/     the CRM stand-in and the chaos console page
executions/   the recorded run: chaos-report.json, executions.json
test/         unit tests (node:test); CI also runs a 40-submission chaos run on n8n in Docker
```

MIT. Built by Isaiah Bjorklund.
