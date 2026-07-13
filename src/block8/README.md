# Block 8 — Isolation Levels, Concurrency Control & Distributed Databases

## Summary

Reproduced the **lost-update bug** against a real Postgres instance, then fixed it **four different ways** — each running two concurrent connections so the race condition is visible, not just theoretical.

**Run:**
```bash
docker compose up -d postgres   # start Postgres
npm run block8                  # run all 5 scenarios
```

---

## Scenario 0 — Bug: Lost Update (READ COMMITTED)

```
Session A                     Session B
──────────────────────        ──────────────────────
BEGIN
SELECT balance → 300
                              BEGIN
                              SELECT balance → 300   ← same 300!
-- 300 - 100 = 200
UPDATE SET balance = 200
COMMIT
                              -- 300 - 100 = 200
                              UPDATE SET balance = 200  ← overwrites A!
                              COMMIT

Final balance: 200  (expected 100 — 100 was LOST)
```

**Why it happens:** `READ COMMITTED` (the Postgres default) permits non-repeatable reads and lost updates. A `BEGIN`/`COMMIT` wrapper is **not a lock** — it changes nothing about isolation. Both sessions read 300 independently, both computed 200, and one deduction silently disappeared.

---

## Fix 1 — Atomic SQL Update

```sql
UPDATE accounts SET balance = balance - 100 WHERE user_id = 1;
```

**How it protects:** Postgres evaluates `balance - 100` inside the UPDATE statement, which holds a write lock on the row for its duration. The second session queues behind that lock, then re-reads the committed value (200) and writes 100.

**When it is not enough:** whenever the new value requires app-side logic the DB cannot express — e.g. "fetch today's exchange rate from an external API and convert the balance". You are forced to read back into the app, which reintroduces the race.

---

## Fix 2 — Pessimistic Row Lock (FOR NO KEY UPDATE)

```sql
-- Session A
BEGIN;
SELECT balance FROM accounts WHERE user_id = 1 FOR NO KEY UPDATE;
-- Session B blocks here until Session A commits
```

**How it protects:** `FOR NO KEY UPDATE` blocks other writers until commit. Session B waits, then reads the already-committed value (200) and writes 100.

### The FOR UPDATE Trap

| Lock mode | Conflicts with | Blocks FK INSERT into child table? |
|---|---|---|
| `FOR KEY SHARE` | FOR UPDATE, FOR NO KEY UPDATE | No |
| `FOR SHARE` | FOR UPDATE, FOR NO KEY UPDATE | No |
| `FOR NO KEY UPDATE` | FOR UPDATE, FOR NO KEY UPDATE, FOR SHARE | **No** |
| `FOR UPDATE` | Everything | **Yes** |

`FOR UPDATE` locks the primary key itself. An FK check on the child table (`transactions`) needs at least `FOR KEY SHARE` on the parent row — which conflicts with `FOR UPDATE`. So `INSERT INTO transactions` hangs until the `FOR UPDATE` holder commits.

`FOR NO KEY UPDATE` leaves the PK unlocked, so FK inserts proceed without blocking.

**Rule:** default to `FOR NO KEY UPDATE`. Reserve `FOR UPDATE` for DELETEs or primary key changes.

---

## Fix 3 — SERIALIZABLE + Retry Loop

```typescript
// Correct: isolation level inside BEGIN
// "SET TRANSACTION ISOLATION LEVEL ..." before BEGIN is a no-op in Postgres
await client.query('BEGIN ISOLATION LEVEL SERIALIZABLE');
```

```
Session A                     Session B
──────────────────────        ──────────────────────
BEGIN SERIALIZABLE
SELECT balance → 300
                              BEGIN SERIALIZABLE
                              SELECT balance → 300
                              UPDATE SET balance = 200
                              COMMIT ✓
UPDATE SET balance = 200
COMMIT → ERROR 40001          ← "could not serialize access"
         ROLLBACK

retry:
BEGIN SERIALIZABLE
SELECT balance → 200          ← sees B's committed value
UPDATE SET balance = 100
COMMIT ✓

Final balance: 100 ✓
```

**How it protects:** Postgres SSI (Serializable Snapshot Isolation) tracks read/write dependencies between transactions. When two transactions both read and write the same row, a dependency cycle is detected and one is aborted with SQLSTATE **40001**. The retry loop re-runs the whole transaction from scratch.

**Warning:** `SERIALIZABLE` without a retry loop is a bug — you just trade lost data for random errors. Retries are only safe if the transaction is **idempotent**.

---

## Fix 4 — Optimistic Concurrency (version column)

```sql
-- Read with version
SELECT balance, version FROM accounts WHERE user_id = 1;

-- CAS: update only if version has not changed
UPDATE accounts
   SET balance = $1, version = version + 1
 WHERE user_id = 1 AND version = $2;

-- 0 rows affected = conflict → retry
```

```
Session A                     Session B
──────────────────────        ──────────────────────
SELECT balance=300 version=1
                              SELECT balance=300 version=1
                              UPDATE ... WHERE version=1  → 1 row ✓  (version → 2)
UPDATE ... WHERE version=1  → 0 rows  ← conflict!
retry:
SELECT balance=200 version=2
UPDATE ... WHERE version=2  → 1 row ✓  (version → 3)

Final balance: 100, version: 3 ✓
```

**How it protects:** The `version` column is the CAS token. If someone else committed a change between your read and your write, `WHERE version = :old` matches nothing → 0 rows → retry.

**Why ORMs (TypeORM, Hibernate) use this:** no long-held locks. Works across separate autocommit transactions — ideal for HTTP flows where "think time" spans a network round-trip or a user interaction.

---

## Comparison Table

| # | Approach | How it prevents the lost update | Best when | Main cost |
|---|---|---|---|---|
| 1 | **Atomic SQL update** | DB evaluates the expression under a write lock; no app-side read needed | Simple column arithmetic / string ops | Cannot express app logic in SQL |
| 2 | **Pessimistic lock** `FOR NO KEY UPDATE` | Blocks other writers until commit | High contention; correctness is paramount | Blocking; deadlock risk; serialises work |
| 3 | **SERIALIZABLE + retry** | Postgres aborts the loser with 40001; retry reruns from scratch | Complex cross-row / cross-table invariants | Aborts + retries; logic must be idempotent |
| 4 | **Optimistic (version column)** | CAS: update only if version matches; 0 rows = conflict | Low contention; long think-time flows; ORMs | Retries under high contention; extra column |

---

## Mapping to Distributed Case Studies

**Fix 1 (atomic update)** → any single-master DB; trivially safe wherever the DB can express the update as a SQL expression.

**Fix 2 (pessimistic 2PL)** → **Aerospike SC mode**: strict two-phase locking for writes delivers strict serializability. The cost is blocking and write latency tied to the slowest lock holder.

**Fix 3 (SERIALIZABLE/SSI)** → **Aerospike optimistic reads**: validate a read-set at commit, abort + retry on conflict. Also maps to **Cassandra Lightweight Transactions** (Paxos CAS / `IF NOT EXISTS`) — atomic compare-swap at the cost of ~4 round trips.

**Fix 4 (optimistic/version)** → **Cassandra LWT** and **ScyllaDB lightweight transactions**: the `version` column is the CAS token; "0 rows affected" maps to a Paxos PREPARE returning a newer value. **Eventual consistency + LWW** is the escape hatch — if you can tolerate last-write-wins, skip all of the above and let replicas converge on their own.
