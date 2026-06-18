# hybrid-cache-node-demo

A NestJS "Course" service demonstrating a hand-rolled **two-tier distributed cache** with a **Redis Pub/Sub backplane** — the same mechanism that FusionCache calls a "backplane", built by hand so every moving part is visible.

---

## Architecture

```
Instance A (port 3001)             Instance B (port 3002)
┌────────────────────────┐         ┌────────────────────────┐
│  L1: Map<string,string>│         │  L1: Map<string,string>│
│  (private, per-process)│         │  (private, per-process)│
│                        │         │                        │
│  BackplaneService      │         │  BackplaneService      │
│  ioredis (subscriber)  │         │  ioredis (subscriber)  │
└──────────┬─────────────┘         └──────────┬─────────────┘
           │  ioredis (command client)         │
           └──────────────┬────────────────────┘
                          │
                ┌─────────▼──────────┐
                │     Redis          │
                │  (L2 — shared)     │
                │                    │
                │  + Pub/Sub channel │
                │  cache:invalidate  │
                └────────────────────┘
```

**L1** — a plain JavaScript `Map` that lives inside one instance's process memory. Sub-millisecond reads, zero network. Invisible to every other instance.

**L2** — Redis. One instance, shared by everyone. A network hop slower than L1, but authoritative: every instance agrees on what's in L2.

**Backplane** — a Redis Pub/Sub channel (`cache:invalidate`). When any instance writes a course, it publishes the affected key. Every instance (including the writer) receives the message and evicts that key from its own L1, forcing a lazy reload from L2 on the next GET.

---

## Channel & Message Format

| Field | Value |
|---|---|
| Channel name | `cache:invalidate` |
| Message format | Plain string — the Redis key, e.g. `course:abc-123` |

Messages carry only the key, not the new value. This is intentional: "evict this key" is idempotent and order-independent. Broadcasting the value would require all instances to agree on message ordering — eviction has no such requirement.

---

## Read Path

```
GET /courses/:id
  1. l1Get(key)
     HIT  → return immediately (no network)
     MISS
         2. l2Get(key)   [Redis GET]
            HIT  → l1Set(key, value)   [populate L1 for next read]
                   return value
            MISS → 404 Not Found
```

---

## Write Path

```
POST /courses   OR   PATCH /courses/:id
  1. l2Set(key, value)          [Redis SET — write source of truth FIRST]
  2. l1Set(key, value)          [warm own L1]
  3. publish(key)               [Redis PUBLISH to cache:invalidate]
       all subscribers receive key
            l1Delete(key)       [every instance evicts its own L1 entry]
```

**Order matters.** L2 is written before the publish. If we published first, other instances would evict L1 and immediately re-read the *old* value still sitting in Redis — re-caching stale data.

---

## Running Locally

### Prerequisites

- Node.js >= 18
- Docker (for Redis)
- npm

### Start Redis

```bash
docker compose up redis -d
```

### Start both instances (two separate terminals)

```bash
# Terminal 1 (PowerShell)
$env:PORT=3001; npm run start:dev

# Terminal 2 (PowerShell)
$env:PORT=3002; npm run start:dev
```

Both terminals should print:
```
[Backplane] subscribed to 1 channel(s) pid=XXXX
Instance running on port 300X [pid=XXXX]
```

### Test the backplane

```bash
# Create a course via instance 3001
curl -s -X POST http://localhost:3001/courses \
  -H "Content-Type: application/json" \
  -d "{\"title\":\"Redis Caching\"}" | jq .
# -> { "id": "<UUID>", "title": "Redis Caching" }
# Terminal 1 logs: published key=course:<UUID>, [L1] evicted key=course:<UUID>

# Read from 3002 -> L2 hit (L1 is empty on this instance), L1 populated
curl -s http://localhost:3002/courses/<UUID> | jq .
# Terminal 2 logs: L2 hit

# Read again from 3002 -> now an L1 hit
curl -s http://localhost:3002/courses/<UUID> | jq .
# Terminal 2 logs: L1 hit

# Update via 3001 -> backplane fires on 3002
curl -s -X PATCH http://localhost:3001/courses/<UUID> \
  -H "Content-Type: application/json" \
  -d "{\"title\":\"Redis Caching v2\"}" | jq .
# Terminal 2 immediately logs: [L1] evicted key=course:<UUID>

# Read from 3002 -> L2 hit (L1 was evicted), returns updated value
curl -s http://localhost:3002/courses/<UUID> | jq .
# -> { "title": "Redis Caching v2" }   <- proof backplane worked

# Watch raw pub/sub traffic
docker exec -it hybrid-cache-redis redis-cli subscribe cache:invalidate
# Run another PATCH -- see the key appear here in real time
```

---

## What Breaks (Intentional Teaching Constraints)

### 1. Missed pub/sub message -> permanent stale L1

Redis Pub/Sub is **fire-and-forget**. If instance B is offline when a message is published, it never receives it. With no TTL on L1 entries, B will serve stale data **forever** after it comes back.

**Production fix:** Add a modest TTL on L1 entries as a safety net (e.g. 30s). Stale data is bounded in time. Alternatively, replace Pub/Sub with a durable stream (Redis Streams, Kafka) so offline instances can replay missed invalidations on reconnect.

### 2. Self-eviction on the writing instance

The writing instance publishes an invalidation and then receives its own message. It evicts the key it just wrote. The next GET on the same instance misses L1 and reloads from L2 — one extra network round-trip per write-then-immediate-read. This is harmless and keeps the logic consistent. Optional optimization: embed an instance ID in the message (e.g. `course:abc|pid:1234`) and skip eviction if the ID matches your own process.

### 3. Redis restart without persistence

This demo runs Redis with persistence disabled. If Redis restarts, all L2 keys are lost. Instances still serving from L1 will return values that no longer exist in L2. With no TTL, this is permanent. Fix: enable Redis persistence, or add TTL.

### 4. Concurrent PATCH race

Two instances PATCHing the same course simultaneously — last write to Redis wins. Both broadcast invalidation; both evict L1. All instances converge to the Redis-winning value. The "losing" write is silently discarded with no conflict detection.

---

## What FusionCache / HybridCache Gives You for Free

FusionCache (a .NET library) implements the same two-tier pattern but adds several capabilities this demo omits by design:

- **Fail-safe fallback.** If L2 is unavailable on a miss, FusionCache can serve the last-known L1 value rather than returning an error. This demo throws a 404 when L2 is unreachable.
- **Stampede / thundering-herd protection.** When many requests miss L1 simultaneously for the same key, FusionCache collapses them into a single L2 fetch. This demo fires one Redis GET per concurrent miss.
- **Pluggable backplane adapters.** FusionCache ships Redis and SQL backplane adapters with connection management, reconnect logic, and TTL-aware invalidation. This demo's backplane is ~20 lines of ioredis with no reconnect handling.
- **Soft and hard timeouts.** FusionCache can return a stale value after a configurable soft timeout rather than waiting for a slow L2 fetch. This demo blocks indefinitely on Redis GET.

The backplane mechanism itself — subscribe on startup, publish on write, evict on message — is exactly what this demo builds by hand. Understanding it at this level makes FusionCache's backplane obvious: it's just this loop, with production-grade error handling wrapped around it.

---

## Project Structure

```
src/
├── main.ts                        reads PORT from env, starts app
├── app.module.ts                  wires ConfigModule + CacheModule + CoursesModule
├── cache/
│   ├── cache.module.ts
│   ├── cache.service.ts           L1 Map + two ioredis clients + publish
│   └── backplane.service.ts       subscribes on startup, calls l1Delete on message
└── courses/
    ├── courses.module.ts
    ├── courses.controller.ts      POST / PATCH / GET endpoints
    ├── courses.service.ts         create / update / findOne with two-tier cache logic
    └── dto/
        ├── create-course.dto.ts
        └── update-course.dto.ts
```
