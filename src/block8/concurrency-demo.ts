/**
 * Block 8 — Isolation Levels, Concurrency Control & Distributed Databases
 *
 * Reproduces the lost-update bug and fixes it four ways, each against a real
 * Postgres instance with two concurrent connections so the race is visible.
 *
 * Run:  npx ts-node src/block8/concurrency-demo.ts
 */

import { Pool, PoolClient } from 'pg';

// ─── DB connection ──────────────────────────────────────────────────────────

const pool = new Pool({
  host: process.env.PG_HOST ?? 'localhost',
  port: Number(process.env.PG_PORT ?? 5432),
  user: process.env.PG_USER ?? 'demo',
  password: process.env.PG_PASSWORD ?? 'demo',
  database: process.env.PG_DATABASE ?? 'concurrency_demo',
});

// ─── Helpers ────────────────────────────────────────────────────────────────

/** Reset accounts to balance=300, version=1 between demos. */
async function reset(): Promise<void> {
  await pool.query(
    `UPDATE accounts SET balance = 300, version = 1 WHERE user_id = 1`,
  );
  await pool.query(`DELETE FROM transactions`);
}

async function getAccount(): Promise<{ balance: number; version: number }> {
  const { rows } = await pool.query(
    `SELECT balance, version FROM accounts WHERE user_id = 1`,
  );
  return rows[0];
}

function separator(title: string): void {
  console.log(`\n${'═'.repeat(60)}`);
  console.log(`  ${title}`);
  console.log('═'.repeat(60));
}

function log(session: string, msg: string): void {
  console.log(`  [${session}] ${msg}`);
}

/** sleep ms — used to widen the race window so interleavings are deterministic */
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ─── BUG: Lost Update ────────────────────────────────────────────────────────
//
// Interleaving (both sessions at READ COMMITTED, the Postgres default):
//
//   Session A                     Session B
//   ─────────────────────         ─────────────────────
//   BEGIN
//   SELECT balance → 300
//                                 BEGIN
//                                 SELECT balance → 300   (same snapshot!)
//   -- computes 300-100 = 200
//   UPDATE SET balance = 200
//   COMMIT
//                                 -- also computes 300-100 = 200
//                                 UPDATE SET balance = 200  ← overwrites A!
//                                 COMMIT
//
//   Final balance: 200  (should be 100 — the 100 from session A was lost)

async function demoBug(): Promise<void> {
  separator('BUG: Lost Update at READ COMMITTED');
  await reset();
  console.log('  Setup: balance = 300, two sessions each deduct 100\n');

  const clientA = await pool.connect();
  const clientB = await pool.connect();
  try {
    // Session A: read
    await clientA.query('BEGIN');
    const { rows: rowsA } = await clientA.query(
      `SELECT balance FROM accounts WHERE user_id = 1`,
    );
    const balanceA = rowsA[0].balance;
    log('A', `SELECT balance → ${balanceA}`);

    // Session B: read (same value — READ COMMITTED takes a fresh snapshot per statement)
    await clientB.query('BEGIN');
    const { rows: rowsB } = await clientB.query(
      `SELECT balance FROM accounts WHERE user_id = 1`,
    );
    const balanceB = rowsB[0].balance;
    log('B', `SELECT balance → ${balanceB}  ← same 300!`);

    // Session A: write and commit
    const newBalanceA = balanceA - 100;
    await clientA.query(
      `UPDATE accounts SET balance = $1 WHERE user_id = 1`,
      [newBalanceA],
    );
    await clientA.query('COMMIT');
    log('A', `UPDATE SET balance = ${newBalanceA} → COMMIT`);

    // Session B: write with its stale read and commit — overwrites A
    const newBalanceB = balanceB - 100;
    await clientB.query(
      `UPDATE accounts SET balance = $1 WHERE user_id = 1`,
      [newBalanceB],
    );
    await clientB.query('COMMIT');
    log('B', `UPDATE SET balance = ${newBalanceB} → COMMIT  ← overwrites A!`);

    const { balance } = await getAccount();
    console.log(`\n  Final balance: ${balance}  (expected 100 — 100 was LOST)`);
  } finally {
    clientA.release();
    clientB.release();
  }
}

// ─── FIX 1: Atomic Update ───────────────────────────────────────────────────
//
// Replace the app-side read-compute-write with a single SQL expression:
//   UPDATE accounts SET balance = balance - 100 WHERE user_id = 1
//
// Why it's safe: Postgres evaluates `balance - 100` *inside* the UPDATE
// statement, which takes a row-level write lock on the target row for its
// duration.  The second session's UPDATE waits for the first to commit, then
// re-reads the now-committed balance, so it sees 200 and writes 100.
//
// When it isn't enough: whenever the new value requires app-side logic the DB
// can't express — e.g. "read today's exchange rate from an external API and
// convert balance to EUR".  The DB can't fetch the rate; you need a read back
// in the app, which reintroduces the race.

async function demoFix1AtomicUpdate(): Promise<void> {
  separator('FIX 1: Atomic SQL Update');
  await reset();
  console.log('  Both sessions: UPDATE accounts SET balance = balance - 100\n');

  const clientA = await pool.connect();
  const clientB = await pool.connect();
  try {
    // Fire both updates "simultaneously" — B's UPDATE will wait for A's lock
    const [resA, resB] = await Promise.all([
      (async () => {
        await clientA.query('BEGIN');
        log('A', 'UPDATE balance = balance - 100 (takes write lock)');
        await clientA.query(
          `UPDATE accounts SET balance = balance - 100 WHERE user_id = 1`,
        );
        await sleep(50); // hold lock briefly so B queues
        await clientA.query('COMMIT');
        log('A', 'COMMIT');
        return 'A done';
      })(),
      (async () => {
        await sleep(10); // ensure A grabs lock first
        await clientB.query('BEGIN');
        log('B', 'UPDATE balance = balance - 100 (blocks — waiting for A)');
        await clientB.query(
          `UPDATE accounts SET balance = balance - 100 WHERE user_id = 1`,
        );
        await clientB.query('COMMIT');
        log('B', 'COMMIT (unblocked after A committed, saw 200, wrote 100)');
        return 'B done';
      })(),
    ]);
    void resA;
    void resB;

    const { balance } = await getAccount();
    console.log(`\n  Final balance: ${balance}  (expected 100 — correct!)`);

    console.log(`
  Why safe: The UPDATE statement holds a row-level write lock while executing.
  B's UPDATE queues, then re-evaluates balance (200) after A commits → writes 100.

  Limitation: if new value needs app logic (e.g. currency conversion via API),
  you must read balance back into the app — and the race reappears.`);
  } finally {
    clientA.release();
    clientB.release();
  }
}

// ─── FIX 2: Pessimistic Row Lock ────────────────────────────────────────────
//
// SELECT ... FOR NO KEY UPDATE acquires a row-level lock that:
//   • blocks other writers and other FOR UPDATE / FOR NO KEY UPDATE holders
//   • does NOT block INSERT of rows with a FK referencing this row
//       (because it doesn't lock the PRIMARY KEY itself)
//
// FOR UPDATE (stronger) DOES block FK inserts — the trap.
//
// Postgres row lock modes, weakest to strongest:
//   FOR KEY SHARE    — blocks FOR UPDATE / FOR NO KEY UPDATE (not others)
//   FOR SHARE        — blocks FOR UPDATE / FOR NO KEY UPDATE
//   FOR NO KEY UPDATE — blocks FOR UPDATE / FOR NO KEY UPDATE / FOR SHARE
//   FOR UPDATE       — blocks everything including FK inserts
//
// A plain `UPDATE` of a non-key column takes FOR NO KEY UPDATE internally.
// Manual `SELECT FOR UPDATE` grabs the strongest lock needlessly.

async function demoFix2PessimisticLock(): Promise<void> {
  separator('FIX 2: Pessimistic Row Lock — FOR NO KEY UPDATE vs FOR UPDATE');
  await reset();

  // ── Part A: FOR NO KEY UPDATE keeps second session blocked ──────────────
  console.log('  Part A: FOR NO KEY UPDATE — second writer blocks until commit\n');

  const clientA = await pool.connect();
  const clientB = await pool.connect();
  try {
    await clientA.query('BEGIN');
    const { rows } = await clientA.query(
      `SELECT balance FROM accounts WHERE user_id = 1 FOR NO KEY UPDATE`,
    );
    log('A', `SELECT ... FOR NO KEY UPDATE → balance = ${rows[0].balance}  (lock acquired)`);

    let bUnblocked = false;

    const bPromise = (async () => {
      await sleep(20); // ensure A has lock
      await clientB.query('BEGIN');
      log('B', 'SELECT ... FOR NO KEY UPDATE → BLOCKING (A holds lock)');
      // This blocks until A commits
      const { rows: rb } = await clientB.query(
        `SELECT balance FROM accounts WHERE user_id = 1 FOR NO KEY UPDATE`,
      );
      bUnblocked = true;
      const newBal = rb[0].balance - 100;
      await clientB.query(
        `UPDATE accounts SET balance = $1 WHERE user_id = 1`,
        [newBal],
      );
      await clientB.query('COMMIT');
      log('B', `Unblocked! Saw balance = ${rb[0].balance}, wrote ${newBal} → COMMIT`);
    })();

    await sleep(80); // hold lock, B is queued
    const newBalA = rows[0].balance - 100;
    await clientA.query(
      `UPDATE accounts SET balance = $1 WHERE user_id = 1`,
      [newBalA],
    );
    await clientA.query('COMMIT');
    log('A', `COMMIT (balance → ${newBalA})`);
    void bUnblocked;

    await bPromise;
    const { balance } = await getAccount();
    console.log(`\n  Final balance: ${balance}  (expected 100 — correct!)`);
  } finally {
    clientA.release();
    clientB.release();
  }

  // ── Part B: FOR UPDATE trap — blocks FK insert ──────────────────────────
  console.log('\n  Part B: FOR UPDATE trap — blocks INSERT into transactions\n');

  const clientC = await pool.connect(); // holds FOR UPDATE lock
  const clientD = await pool.connect(); // tries FK insert
  try {
    await clientC.query('BEGIN');
    await clientC.query(
      `SELECT balance FROM accounts WHERE user_id = 1 FOR UPDATE`,
    );
    log('C', 'SELECT ... FOR UPDATE (locks primary key — strongest lock)');

    // clientD tries to INSERT a transaction referencing accounts(user_id=1)
    // The FK check must verify accounts row exists → needs at least FOR KEY SHARE
    // FOR UPDATE blocks even that → INSERT hangs
    let insertResolved = false;
    const insertPromise = (async () => {
      await sleep(20);
      log('D', 'INSERT INTO transactions … (FK check blocks on FOR UPDATE!)');
      await clientD.query(
        `INSERT INTO transactions (transaction_id, user_id, amount)
         VALUES (1, 1, 50)`,
      );
      insertResolved = true;
      log('D', 'INSERT committed (only after C released FOR UPDATE)');
    })();

    await sleep(100); // prove D is blocked
    if (!insertResolved) {
      log('C', 'D is blocked. Releasing FOR UPDATE now...');
    }
    await clientC.query('COMMIT');
    log('C', 'COMMIT (FOR UPDATE released)');
    await insertPromise;
  } finally {
    clientC.release();
    clientD.release();
  }

  // ── Part C: FOR NO KEY UPDATE does NOT block FK insert ──────────────────
  console.log('\n  Part C: FOR NO KEY UPDATE — FK insert proceeds without blocking\n');
  await pool.query(`DELETE FROM transactions`);

  const clientE = await pool.connect();
  const clientF = await pool.connect();
  try {
    await clientE.query('BEGIN');
    await clientE.query(
      `SELECT balance FROM accounts WHERE user_id = 1 FOR NO KEY UPDATE`,
    );
    log('E', 'SELECT ... FOR NO KEY UPDATE (does NOT lock primary key)');

    await sleep(20);
    log('F', 'INSERT INTO transactions … (FK check only needs KEY SHARE → proceeds!)');
    await clientF.query(
      `INSERT INTO transactions (transaction_id, user_id, amount)
       VALUES (2, 1, 50)`,
    );
    log('F', 'INSERT committed immediately — no blocking');

    await sleep(50);
    await clientE.query('COMMIT');
    log('E', 'COMMIT');

    console.log(`
  Why: FOR UPDATE locks the primary key itself. Any FK check on the child table
  must acquire FOR KEY SHARE on the parent row — which conflicts with FOR UPDATE.
  FOR NO KEY UPDATE leaves the key unlocked, so FK checks proceed unimpeded.`);
  } finally {
    clientE.release();
    clientF.release();
  }
}

// ─── FIX 3: SERIALIZABLE + Retry ────────────────────────────────────────────
//
// At SERIALIZABLE Postgres uses Serializable Snapshot Isolation (SSI): it
// tracks read/write dependencies between transactions and aborts the one that
// would create a cycle (serialization anomaly), returning SQLSTATE 40001:
//   "ERROR: could not serialize access due to concurrent update"
//
// The aborted transaction MUST be retried — otherwise you've just traded
// corrupt data for random errors.  Retries are only safe if the transaction
// is idempotent (Block 5).
//
// Note: in this specific case (two writers, same row) Postgres actually detects
// the conflict at the UPDATE statement level (not at COMMIT) and returns 40001
// to the transaction that tries to update after the other has already committed.

async function demoFix3Serializable(): Promise<void> {
  separator('FIX 3: SERIALIZABLE Isolation + Retry');
  await reset();
  console.log('  Both sessions at SERIALIZABLE; the loser gets 40001 and retries\n');

  async function deductWithRetry(
    sessionName: string,
    delayBeforeWrite: number,
  ): Promise<void> {
    let attempt = 0;
    while (true) {
      attempt++;
      const client = await pool.connect();
      try {
        // BEGIN ISOLATION LEVEL is the correct way — SET TRANSACTION before BEGIN is a no-op
        await client.query('BEGIN ISOLATION LEVEL SERIALIZABLE');

        const { rows } = await client.query(
          `SELECT balance FROM accounts WHERE user_id = 1`,
        );
        const balance = rows[0].balance;
        log(sessionName, `attempt ${attempt}: SELECT balance → ${balance}`);

        await sleep(delayBeforeWrite);

        const newBalance = balance - 100;
        await client.query(
          `UPDATE accounts SET balance = $1 WHERE user_id = 1`,
          [newBalance],
        );
        await client.query('COMMIT');
        log(sessionName, `attempt ${attempt}: COMMIT (balance → ${newBalance})`);
        return; // success
      } catch (err: unknown) {
        await client.query('ROLLBACK').catch(() => {});
        const pgErr = err as { code?: string; message?: string };
        if (pgErr.code === '40001') {
          log(
            sessionName,
            `attempt ${attempt}: ROLLBACK — serialization failure (40001), retrying...`,
          );
          // retry immediately (real code adds backoff)
        } else {
          throw err;
        }
      } finally {
        client.release();
      }
    }
  }

  await Promise.all([
    deductWithRetry('A', 50), // A writes after 50ms
    deductWithRetry('B', 20), // B writes after 20ms — likely wins the race
  ]);

  const { balance } = await getAccount();
  const ok = balance === 100;
  console.log(`\n  Final balance: ${balance}  (expected 100 — ${ok ? 'correct!' : 'WRONG'})`);
  console.log(`
  How: Postgres SSI tracks that both sessions read the same row and both tried
  to write it.  The second commit (or write, for same-row conflicts) fails with
  SQLSTATE 40001.  The retry loop re-runs the whole transaction from scratch.

  Cost: aborts + retries under high contention; retried logic must be idempotent.
  Serializable without a retry loop is a bug — you turn lost updates into errors.`);
}

// ─── FIX 4: Optimistic Concurrency (version column) ─────────────────────────
//
// Read (balance, version).  In the UPDATE predicate include AND version = :read_version.
// If another writer committed in the meantime, version has changed → 0 rows affected.
// Treat 0 rows as a conflict and retry.
//
// Unlike pessimistic locking this works across separate autocommit statements —
// ideal for long "think-time" flows where holding a lock for seconds is unacceptable.
// ORMs (Hibernate, TypeORM) implement this pattern with @Version columns.
//
// Drawback: under high contention many transactions abort and retry; the "winner"
// can starve repeated losers.  In that regime, pessimistic locking is cheaper.

async function demoFix4OptimisticConcurrency(): Promise<void> {
  separator('FIX 4: Optimistic Concurrency (version column)');
  await reset();
  console.log('  Both sessions read (balance, version); winner of UPDATE keeps its write;\n  loser sees 0 rows affected and retries.\n');

  async function deductOptimistic(sessionName: string, delayBeforeWrite: number): Promise<void> {
    let attempt = 0;
    while (true) {
      attempt++;

      // Each SELECT is its own autocommit transaction — simulates an ORM "load entity"
      const { rows } = await pool.query(
        `SELECT balance, version FROM accounts WHERE user_id = 1`,
      );
      const { balance, version } = rows[0];
      log(sessionName, `attempt ${attempt}: SELECT balance=${balance} version=${version}`);

      await sleep(delayBeforeWrite); // simulate "think time" / app logic

      const newBalance = balance - 100;
      // CAS: only update if version hasn't changed since we read
      const result = await pool.query(
        `UPDATE accounts
            SET balance = $1, version = version + 1
          WHERE user_id = 1 AND version = $2`,
        [newBalance, version],
      );

      if (result.rowCount === 1) {
        log(sessionName, `attempt ${attempt}: UPDATE succeeded (version ${version} → ${version + 1})`);
        return;
      } else {
        log(sessionName, `attempt ${attempt}: 0 rows affected — version changed, retrying...`);
        // back-off would go here in production
      }
    }
  }

  await Promise.all([
    deductOptimistic('A', 60), // A "thinks" for 60ms — likely loses first race
    deductOptimistic('B', 20), // B "thinks" for 20ms — likely wins first race
  ]);

  const { balance, version } = await getAccount();
  console.log(`\n  Final balance: ${balance}, version: ${version}  (expected 100, version 3 — correct!)`);
  console.log(`
  Why ORMs use this: no long-held locks. The version column is the CAS token.
  Works across separate autocommit statements — ideal for HTTP request/response
  flows where the "think time" spans a network round-trip or user interaction.

  Cost: under high contention, repeated losers starve; version column adds a
  byte to every row and an extra predicate to every update.`);
}

// ─── Main ────────────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  console.log('Block 8 — Concurrency Control Demo');
  console.log('Connecting to Postgres...');
  // quick connectivity check
  await pool.query('SELECT 1');
  console.log('Connected.\n');

  try {
    await demoBug();
    await demoFix1AtomicUpdate();
    await demoFix2PessimisticLock();
    await demoFix3Serializable();
    await demoFix4OptimisticConcurrency();

    separator('Summary');
    console.log(`
  Approach              | Prevents lost update by         | Best when              | Main cost
  ──────────────────────┼─────────────────────────────────┼────────────────────────┼──────────────────────
  1. Atomic SQL update  | DB evaluates expr under write   | Simple arithmetic on   | Can't express app
                        | lock; no app-side read needed   | single column          | logic in SQL
  2. Pessimistic lock   | FOR NO KEY UPDATE blocks other  | High contention;       | Blocking; deadlock
     (FOR NO KEY UPDATE)| writers until commit            | safety is paramount    | risk; serialises work
  3. SERIALIZABLE + SSI | Postgres aborts the loser with  | Complex cross-row/     | Aborts + retries;
     retry              | 40001; retry reruns transaction | table invariants       | retries need idempotency
  4. Optimistic version | CAS: UPDATE only if version     | Low contention; long   | Retries under high
     column             | matches; 0 rows = conflict      | think-time flows; ORMs | contention; extra column

  Mapping to distributed case studies:
  ─────────────────────────────────────
  Fix 1 (atomic update)     → any single-master DB; trivially safe, works everywhere the
                              DB can express the update as a SQL expression.
  Fix 2 (pessimistic 2PL)   → Aerospike SC mode: strict two-phase locking for writes gives
                              strict serializability; the price is blocking and linearizable
                              write latency tied to the slowest lock holder.
  Fix 3 (SERIALIZABLE/SSI)  → Aerospike optimistic reads: validate a read-set at commit,
                              abort + retry on conflict; maps to Cassandra lightweight
                              transactions (Paxos CAS / IF NOT EXISTS) for atomic compare-swap.
  Fix 4 (optimistic/version) → Cassandra LWT and ScyllaDB lightweight transactions: the version
                              column IS the CAS token; "0 rows affected" maps to Paxos PREPARE
                              returning a newer value.  Eventual consistency + LWW is the
                              "don't distribute the invariant" escape hatch: if you can tolerate
                              last-write-wins, skip all of the above and let replicas converge.
`);
  } finally {
    await pool.end();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
