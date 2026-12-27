# Architecture: Tomato Live

One codebase, one Docker image, two process roles: `ROLE=api` (stateless HTTP, SSE, WebSocket) and `ROLE=worker` (queue consumers and sweepers). `ROLE=all` runs both in one process. Dispatch never runs inside an HTTP request.

Guiding rule: **Redis proposes, Postgres decides.** Redis is fast and can be lost; every decision that must never be wrong (who gets an order, how many orders a rider holds) is made by a Postgres transaction and backed by a database constraint.

## 1. Diagram

```mermaid
flowchart TB
  subgraph Clients
    C[Customer] --- R[Restaurant] --- D[Rider app: ping every 5 s] --- P[Mock payment provider]
  end
  subgraph API["API process (stateless, scale out)"]
    OA[Order API: JWT roles, TypeBox validation, state machine, idempotency]
    LI[Location ingest: 1 Redis Lua call per ping]
    RG[Realtime gateway: SSE + WebSocket]
    PW[Payments webhook: HMAC verify, dedupe]
    AI[AI support: tool calls + verifier]
  end
  subgraph Stores
    PG[(PostgreSQL 16: orders, offers, riders, payments, outbox, events)]
    RD[(Redis 7: GEO index, last-seen ZSET, BullMQ, event streams, pub/sub, rate limits, surge)]
  end
  subgraph Worker["Worker process (many copies are safe)"]
    OR[Outbox relay: LISTEN/NOTIFY + poll]
    DW[Dispatch: GEOSEARCH nearest free rider, batching, surge]
    TO[Sweepers: 30 s offer expiry, 60 s offline, READY reconciler, silent-rider reassign]
    BG[Location history writer, delay classifier, invariant auditor]
  end
  Clients --> API
  API <--> PG
  API <--> RD
  Worker <--> PG
  Worker <--> RD
```

### Order flow

```mermaid
sequenceDiagram
  participant Cu as Customer
  participant API
  participant PG as Postgres
  participant Q as Outbox + BullMQ
  participant W as Worker
  participant Ri as Rider
  Cu->>API: POST /api/orders (Idempotency-Key)
  API->>PG: insert order PLACED, payment PENDING
  Note over API: webhook payment.succeeded (signed) -> PAID
  API->>PG: restaurant ACCEPTED -> READY (+ outbox row, same tx)
  PG-->>Q: NOTIFY -> relay -> dispatch job
  Q->>W: dispatch(order)
  W->>W: GEOSEARCH free riders in 3/6/10 km
  W->>PG: insert PENDING offer (expires_at = now() + 30 s)
  W-->>Ri: offer (WS / SSE / GET offers)
  Ri->>API: POST /offers/:id/accept
  API->>PG: one tx: lock order, claim capacity, accept offer, set rider_id
  Ri->>API: location pings -> customer SSE: location + ETA
```

## 2. Data model

```mermaid
erDiagram
  users ||--o| customers : "is"
  users ||--o| restaurants : "is"
  users ||--o| riders : "is"
  customers ||--o{ orders : places
  restaurants ||--o{ orders : prepares
  riders ||--o{ orders : delivers
  orders ||--o{ offers : "offered as"
  riders ||--o{ offers : receives
  orders ||--o{ payments : "paid by"
  orders ||--o{ order_events : "history"
  orders ||--o| delay_classifications : "classified"
  riders ||--o{ rider_location_history : pings
```

| Table | Purpose | Key constraints |
| --- | --- | --- |
| `users` | Login, role (customer, restaurant, rider, admin), argon2 hash, `token_version` for revocation | unique email |
| `customers`, `restaurants`, `riders` | Role profiles; restaurant lat/lng and prep time; rider `capacity`, `active_orders`, online flag | `CHECK (active_orders BETWEEN 0 AND capacity)` |
| `orders` | Status, `total`, items, drop point, `rider_id`, payment status, timestamps per phase, batch info | `CHECK (status NOT IN (PICKED_UP, DELIVERED) OR rider_id IS NOT NULL)`; partial index on READY and unassigned |
| `order_events` | Append-only audit of every transition | |
| `idempotency_keys` | (customer, key) → request hash + stored response | primary key on (customer, key) |
| `offers` | One row per offer: order, rider, `expires_at` (database clock), status | partial unique: one PENDING per order, one ACCEPTED per order, one PENDING per rider |
| `payments`, `webhook_events` | Payment state; every provider event id seen once | unique event id → duplicates return 409 |
| `outbox` | Events written in the same transaction as the state change, relayed to the queue | partial index on unpublished |
| `rider_location_history` | Batched ping history (partitioned) for audit and analytics | |
| `delay_classifications`, `support_logs` | Ops delay reasons; AI question, tools used, answer | |

Redis keys (all rebuildable): `tl:geo:riders:online` (GEO set of online riders), `tl:riders:lastseen` (last-ping ZSET for offline detection), per-rider speed and last fix, per-order event streams for SSE resume, BullMQ queues, token buckets, surge counters per ~1 km zone.

## 3. Key decisions and trade-offs

| Decision | Why | Trade-off accepted |
| --- | --- | --- |
| Postgres transaction is the only arbiter of assignment | Guarantees no double assignment and no over-capacity even if Redis lies or two workers race | One short row-level lock per accept; fine at 50k orders/day (~0.6/s average, bursts of hundreds/s) |
| Lock order orders → offers → riders in every path | Prevents deadlocks; retries on 40001/40P01 anyway | Must be kept consistent in new code |
| Offer expiry checked with the database clock (`expires_at > now()`) | A late accept at 30.1 s is rejected regardless of app server clock skew | Sweeper moves the order on within ~2 s, not instantly |
| Transactional outbox + NOTIFY instead of enqueueing from the request | A committed READY always produces a dispatch; a crash cannot lose it | Extra table and relay process |
| Redis GEO for live positions, Postgres only for batched history | Pings are ~20 per second per 100 riders; one Lua call each (GEOADD, last-seen, speed EWMA, drop out-of-order and GPS jumps) | Live positions are lost if Redis is wiped; riders reappear on their next ping (≤ 5 s) |
| Sweepers plus queue (belt and braces) | Lost jobs, crashed workers and Redis flushes all self-heal | Some duplicate work, made harmless by idempotent jobs and constraints |
| SSE as the main tracking channel, WS as an extra | SSE works through proxies, auto-reconnects, `Last-Event-ID` resume from a Redis Stream | One-way; rider actions stay on REST |
| Payment before restaurant accept (`AUTO_ACCEPT_ON_PAYMENT=false`) | The brief says accept only after payment | Restaurants call accept themselves; a switch enables auto-accept |
| Duplicate webhook → 409, forged → 401, stale timestamp (> 5 min) → 401 | Replays are visible to the provider and to tests | Some providers expect 200 for duplicates; configurable |
| AI answers grounded through tools plus a verifier | The model only sees tool output; the verifier rejects any status, ETA or minute figure not in the data, then retries once, then falls back to a rule-based template | Extra latency (one retry worst case); status in the response always comes from the database |
| Modular monolith, one image | Fast to build and deploy, clear module boundaries (`orders`, `payments`, `riders`, `dispatch`, `tracking`, `support`, `admin`) | Modules share a database; splitting later means extracting by module |
| Single EC2 host with Docker for the live demo | Within the free plan; simple to operate | Not highly available; production would use managed Postgres/Redis and 2+ API and worker replicas |

## 4. The three walkthrough questions

**How double assignment is prevented.** The accept endpoint runs one transaction: `SELECT … FOR UPDATE` on the order, conditional `UPDATE riders SET active_orders = active_orders + 1 WHERE active_orders < capacity`, conditional `UPDATE offers SET status='ACCEPTED' WHERE status='PENDING' AND expires_at > now()`, and a compare-and-set `UPDATE orders SET rider_id = … WHERE rider_id IS NULL`. If any step matches zero rows the transaction rolls back and the caller gets 409. Partial unique indexes (one PENDING and one ACCEPTED offer per order, one PENDING offer per rider) and the capacity CHECK make a double assignment impossible even with a bug in application code. An invariant auditor checks this continuously (`GET /api/admin/invariants`).

**What happens when a rider accepts after the timeout.** The offer's `expires_at` is compared to the database clock inside the accept transaction, so a late accept matches zero rows and returns 409 `OFFER_EXPIRED`. Meanwhile the BullMQ timeout job (and a 2 s sweeper as backup) marked the offer EXPIRED and offered the order to the next nearest rider. The late rider's capacity is never touched.

**How location writes scale.** A ping is one Redis Lua call (O(log N)), no Postgres write on the hot path. History is appended to a Redis Stream and written to Postgres in batches. 50k orders/day needs roughly a few thousand riders at peak → ~1,000 pings/s, well within one Redis node (100k+ ops/s). Beyond that: shard the GEO set by city zone, scale API pods horizontally (they are stateless), and partition the history table by day.
