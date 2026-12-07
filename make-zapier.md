# The same patterns in Make and Zapier

The kit is built for n8n. The ideas carry over to Make and Zapier, but not one-for-one. This is what maps, and where you need code or a second scenario. Nothing here was built or run in Make or Zapier; it is a mapping from the n8n workflows in `workflows/`.

| Piece | n8n (this repo) | Make | Zapier |
|---|---|---|---|
| Delivery key | Code node: event id, else `Idempotency-Key`, else SHA-256 of the normalized payload | Set variable with the event id, or the built-in `sha256()` function on the fields you choose | Event id from the trigger. A payload hash needs Code by Zapier (Formatter has no SHA-256) |
| Claim the key | Data Table insert, read back, lowest id wins | Data store "Add/replace a record" with overwrite off: the record key is unique, so a second delivery errors, and an Ignore error handler is the duplicate branch | Storage by Zapier or Zapier Tables: get the key, then set it. Two runs a second apart can both pass the check, so keep the CRM upsert below as the second line of defence |
| Answer the provider fast | Respond to Webhook (202) right after the claim, then work | Webhook response module early in the route | Catch Hook always answers at once; nothing to do |
| Upsert, not create | Search by email, then phone; create only if both miss; older events can only fill blanks | HubSpot "Search for contacts", a router, then Update or Create. Phone needs a second search. The newer-event rule is a filter on a stored date property | "Find contact" with "create if it doesn't exist yet". Phone needs a second Find step and Paths. The newer-event rule is a Filter step |
| Two new deliveries for one person at once | A create claim; the second run waits and uses the first one's contact id | Webhooks run one at a time unless you turn on parallel processing, which avoids the race | Not handled natively; Zaps run in parallel. Needs a lock in Storage by Zapier and a Delay step |
| Check before writing | Guarded call: every invariant holds or the run stops with both values | A filter stops the route, but to keep both values and alert you add a Data store write and an error directive | A Filter step stops silently (the run shows as filtered). To alert, use Paths with a Tables write and an email |
| Retries with backoff | Only for network errors, 408, 429 and 5xx; exponential with jitter; honours Retry-After | Break error handler: retries a set number of times at a fixed interval and stores the incomplete execution | Autoreplay (paid plans) retries failed steps on a fixed schedule over several hours |
| Dead letters | Error workflow stores workflow, node, error, key and payload; one email per node per 15 min | Incomplete executions are Make's dead-letter queue, kept with their data and resumable from the UI | Failed runs in Zap History; Zapier Manager "New Zap Error" alerts on them |
| Replay | Re-post the stored payload with its original key; the claim lets it run once | Resolve the incomplete execution | Replay from Zap History |
| "It didn't run" alert | Heartbeat written by the last node; a monitor compares it with the expected cadence | No native equivalent. A second scheduled scenario reads a Data store timestamp and emails when it is stale | No native equivalent. Schedule by Zapier, Storage by Zapier and a Filter, as a second Zap |
| Daily digest | Scheduled workflow over the three Data Tables | Scheduled scenario, Data store search, an aggregator, email | Schedule by Zapier, then Tables or Digest by Zapier, then email |
| Two-line failure explanation | HTTP Request to the Claude Messages API | Anthropic (Claude) module or HTTP | Anthropic (Claude) app or Webhooks by Zapier |

Where each tool is better:

- **Make** has the strongest native pieces: a data store with unique keys and incomplete executions that work as a real dead-letter queue. With parallel processing off, the race between two new deliveries goes away (at the cost of throughput).
- **Zapier** is the hardest place to stop duplicates, because Zaps run concurrently and storage has no atomic check. The dependable fix there is to make every write an upsert keyed by something stable, so a second run changes nothing.
- **n8n** needs the most building (this kit), and in return every piece is visible, testable and replayable on your own server.
