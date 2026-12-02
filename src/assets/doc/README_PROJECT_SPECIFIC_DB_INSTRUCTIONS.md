# README — Project-specific DB instructions (TiDB)

> **What this file is:** everything about *this* repository that depends on TiDB (and on the
> MySQL → TiDB move this project made). The general, portable rules live in
> [`README_KEEP_IN_MIND_TIDB_DB.md`](./README_KEEP_IN_MIND_TIDB_DB.md) — read that first.
>
> **Split rule:** if a fact would still be true in a brand-new project that happens to use TiDB, it
> belongs in the general file. If it names a table, a file, a route, an incident or a deployment of
> *this* app, it belongs here.

---

## 1. Cluster facts for this project

Record the verified values here; the general file says why each one matters.

| Fact | Value | Verified on |
|------|-------|-------------|
| Provider / tier | TiDB Cloud (Starter-class) | — |
| TiDB version | _fill from `SELECT VERSION()`_ | — |
| Previous engine | MySQL on Aiven | — |
| Region | _fill_ | — |
| `@@collation_server` | _expected `utf8mb4_bin`_ | — |
| `@@time_zone` | _expected `UTC`_ | — |
| `@@tidb_txn_mode` | _expected `pessimistic`_ | — |
| `@@foreign_key_checks` | _must be re-checked — cascades depend on it_ | — |
| App-visible behaviour | TLS 1.2 min in production, pool `connectionLimit: 10` | `src/lib/Database/connection.db.ts` |
| Index-usage statistics | `performance_schema` missing → expect `INFORMATION_SCHEMA.TIDB_INDEX_USAGE` on v8.0+ (see §7) | `src/lib/Database/index.usage.db.ts` |

Until the blanks are filled, treat every collation/FK/timezone statement below as *observed
behaviour*, not a guarantee.

---

## 2. The incident this project already paid for: `LIMIT ? OFFSET ?`

### Symptom

```
code: 'ER_WRONG_ARGUMENTS', errno: 1210, sqlState: 'HY000'
sqlMessage: 'Incorrect arguments to LIMIT'
sql: '... ORDER BY COALESCE(o.completed_at, o.created_at) DESC LIMIT ? OFFSET ?'
```

The `/completed` page broke immediately after the Aiven → TiDB cutover. The arguments were valid
numbers, so the query looked fine.

### Root cause

`mysql2`'s `execute()` encodes every JavaScript `number` as `MYSQL_TYPE_DOUBLE`
(`node_modules/mysql2/lib/packets/encode_parameter.js`). MySQL coerces a `DOUBLE` bind into `LIMIT`;
TiDB requires an integer datum → error 1210. Nothing was wrong with `page`, `limit` or `offset` —
the *wire type* was rejected.

### The convention kept in this repo

Compute validated integers and inline them:

```ts
// Bad on TiDB — binds DOUBLE:
`... LIMIT ? OFFSET ?`, [...queryParams, limit, offset]

// Good — literal, validated integers:
const safeLimit = Math.max(1, Math.trunc(limit) || 1);
const safeOffset = Math.max(0, Math.trunc((page - 1) * limit) || 0);
`... LIMIT ${safeLimit} OFFSET ${safeOffset}`, queryParams
```

This is the same pattern the reference implementation already used in
`src/app/api/admin/audit-logs/route.ts`. It is safe because the values come from `parseInt` plus
clamping — never from raw user text — and `NaN` / negative / zero collapse to `1` / `0`.

Fixed in all four routes that carried the same latent bug:

- `src/app/api/dashboard/accounts/[accountId]/completed/route.ts`  ← the page that failed
- `src/app/api/dashboard/accounts/[accountId]/activity/route.ts`
- `src/app/api/dashboard/accounts/[accountId]/buyers/route.ts`
- `src/app/api/dashboard/accounts/[accountId]/cards/route.ts`

**When adding a paginated route here, copy one of those four, not a MySQL snippet from elsewhere.**

---

## 3. `mysql2` specifics in this codebase

| Topic | Where / what |
|-------|--------------|
| `execute()` numbers | Sent as `DOUBLE` — fatal in `LIMIT`, fine in `WHERE`/`SET` |
| `multipleStatements: true` | Required by `migration.runner.db.ts`; only ever used with `query()` |
| Multi-result sets | `query()` + `multipleStatements` returns nested arrays; migrations rely on that |
| `Date` objects | Formatted with the pool's `timezone` (default `local`); the cluster runs UTC |
| `TypedParameter` | Available in `mysql2` ≥ 3.24 — the escape hatch if inlined literals ever become a problem |

Date handling precedent: `cleanupOldCompletedOrders()` compares `completed_at` against an explicit
UTC string instead of a JS `Date`. Follow that shape for any new comparison.

---

## 4. Collation: what changed inside this schema

The tables do **not** declare a collation, so they inherited the server default. On Aiven that was
`utf8mb4_0900_ai_ci` / `utf8mb4_general_ci`; on TiDB it is `utf8mb4_bin`.

Consequences for this app:

- **UNIQUE keys changed meaning**: `uq_card_code_account`, `uq_buyer_discord_account`,
  `uq_accounts_user_name`. On MySQL `Card` and `card` collided; on TiDB they are two distinct rows.
  Data that could not previously exist can now be inserted, and existing rows may need a
  case-insensitive de-duplication audit.
- **`LIKE` filters are now case-sensitive** (`buyers.discord_id`, `cards.card_code`, `audit_logs`).
  Card codes are stored **lower-case** (`orders` and `orders/bulk-import` both call
  `.toLowerCase()` before insert), so matching on the raw column only works for a lower-case
  search term. `/completed` therefore folds both sides: `LOWER(c.card_code) LIKE ?` with a
  lower-cased pattern. Never upper-case the search term — on `utf8mb4_bin` it cannot match.
- **`ORDER BY` on text follows binary order** now, which matters if any UI sorts strings.

Decisions still open (pick one, do not mix):

1. Declare the intended collation in the schema, e.g.
   `card_code VARCHAR(255) NOT NULL COLLATE utf8mb4_general_ci`.
2. Or normalise in the app: add `card_code_normalized` / `discord_id_normalized`, put the unique
   index there, and stop relying on `LIKE` against raw values.

Duplication audit to run after any further migration or bulk import:

```sql
SELECT LOWER(card_code) AS cc, account_id, COUNT(*)
FROM cards GROUP BY cc, account_id HAVING COUNT(*) > 1;

SELECT LOWER(discord_id) AS dd, account_id, COUNT(*)
FROM buyers GROUP BY dd, account_id HAVING COUNT(*) > 1;
```

---

## 5. Foreign keys and cascades in this schema

Cascades are declared in `src/lib/Database/Dump/LATEST_SCHEMA.sql`: `fk_accounts_user`,
`fk_buyers_account`, `fk_cards_account`, `fk_orders_account`, `fk_orders_buyer`, `fk_orders_card`,
`fk_audit_user`, `fk_audit_account`.

On TiDB they are **not dependable**: FK support only exists from v6.6.0 (GA in v8.5.0) and enforcement
follows `@@foreign_key_checks`, whose default has changed across releases.

```sql
SELECT @@foreign_key_checks, @@version;
```

If it is `OFF`, deleting an account leaves orphaned `buyers`, `cards`, `orders`, `audit_logs` rows —
silently. **No delete path in this app may assume the cascade ran.** Delete children explicitly in
the same transaction.

Restrictions that will bite if FKs are ever relied on: no FK on partitioned tables, on `TEXT`/`BLOB`,
or on virtual generated columns; parent/child columns must match type, charset and collation, and the
parent side needs an index.

---

## 6. Transactions and locking, as used here

- `SELECT ... FOR UPDATE` is used for queue/edit integrity in `buyers/[buyerId]/route.ts` and
  `orders/[orderId]/undo/route.ts`. This works because TiDB defaults to pessimistic transactions
  (since 3.0.8). Re-check with `SELECT @@tidb_txn_mode;` after any cluster change.
- Transaction budget: row ≤ 6 MiB, transaction ≤ 100 MB, and ≤ 30 minutes on the current tier.
  No route here may hold a transaction across a Discord API call or a file read/write.
- **Known slow path:** `src/app/api/dashboard/accounts/[accountId]/orders/bulk-import/route.ts`
  inserts/updates row-by-row with `pool.execute` and no transaction. That is one distributed commit
  per row, so it is far slower here than it was on Aiven. It works; if it becomes a bottleneck,
  chunk the input (200–500 rows), open one transaction per chunk, and use multi-row `INSERT` while
  respecting the limits above.
- No advisory locks (`GET_LOCK` is unimplemented in this build) and no `SKIP LOCKED` — do not add
  either to the queue logic.

---

## 7. Migration and index bootstrap in this repo

| Piece | Behaviour on TiDB |
|-------|-------------------|
| `src/lib/Database/migration.runner.db.ts` | Splits scripts client-side, honours `DELIMITER`, runs statements one-by-one via `query()`. DDL implicitly commits, so a failing migration leaves partial state — keep every migration idempotent. |
| `src/lib/Database/create.index.db.ts` — `setupIndexes()` | In **development** it drops and recreates every index on every boot. Against the cloud cluster that is a pile of online DDL + Request Units: set `manualSkipIndexing = true` when a dev server points at TiDB Cloud. |
| `src/lib/Database/index.usage.db.ts` — `reportIndexUsage()` | Portable audit. Probes `performance_schema` → `CLUSTER_TIDB_INDEX_USAGE` → `TIDB_INDEX_USAGE` → MariaDB `INDEX_STATISTICS`, then falls back to structural duplicate/prefix analysis when the server has no statistics (e.g. TiDB < 8.0). Never throws, every query is time-boxed, and `INDEX_USAGE_REPORT=off` disables it. |
| `src/lib/Database/connection.db.ts` — `ensureDatabaseExists()` | `CREATE DATABASE` / `SHOW DATABASES LIKE ?` work, but the cloud user has no `SUPER`: `SET GLOBAL ...` is refused, session scope only. |
| `src/lib/Database/migration.table.db.ts` | Uses `TIMESTAMP DEFAULT CURRENT_TIMESTAMP`, which relies on `explicit_defaults_for_timestamp = ON` (always ON in TiDB). Keep declaring defaults explicitly. |
| `src/lib/Database/Index/Indexing.ts` | The index list that must exist on the cluster too — verify after every migration (§9). |

Same-column-twice `ALTER`s are rejected by TiDB; split them. `AUTO_INCREMENT` cannot be added to an
existing column nor restored once removed.

---

## 8. Schema notes and the slow queries

- `id VARCHAR(40)` ULIDs and `ENUM` columns are fine on TiDB. Be careful when altering enum value
  lists (effectively add-only) — strict mode rejects unknown values, and the app already sends only
  allowed ones.
- **`/completed` ordering:** `ORDER BY COALESCE(o.completed_at, o.created_at) DESC` cannot use an
  index, so the whole filtered set is sorted. If it becomes slow, add a stored generated column:

```sql
ALTER TABLE orders
  ADD COLUMN completed_sort_at DATETIME
  AS (COALESCE(completed_at, created_at)) STORED,
  ADD INDEX idx_orders_account_sort (account_id, completed_sort_at DESC);
```

  (TiDB ignores `DESC` when building the index; it is still usable in both directions.)

- **List endpoints** here all run a count query plus a page query; `COUNT(*)` is a full scan on TiDB.
  Buyers and cards are already cached in Redis — keep that, and cap the maximum page for the rest.
  Deep offsets scan-and-discard, so switch to keyset pagination if users ever page far.
- **Search endpoints** (`LIKE '%term%'` on buyers/cards/audit logs) cannot use an index and now also
  scan across regions. Keep them paginated and cached.
- **Dates:** the 6-month cleanup (`cleanupOldCompletedOrders`) compares `completed_at < <UTC string>`.
  That is only correct while the cluster timezone is UTC — verify with `SELECT NOW(), @@time_zone;`
  after any cluster change.

---

## 9. Verification checklist for this project

Run after a migration, a cluster upgrade, or any suspicious behaviour:

```sql
-- unique keys that collation changed the meaning of
SELECT table_name, index_name, GROUP_CONCAT(column_name ORDER BY seq_in_index) AS cols
FROM information_schema.statistics
WHERE table_schema = DATABASE() AND non_unique = 0
GROUP BY table_name, index_name
ORDER BY table_name, index_name;

-- case-variant duplicates the old collation used to block
SELECT LOWER(card_code) AS cc, account_id, COUNT(*) FROM cards
GROUP BY cc, account_id HAVING COUNT(*) > 1;
SELECT LOWER(discord_id) AS dd, account_id, COUNT(*) FROM buyers
GROUP BY dd, account_id HAVING COUNT(*) > 1;
```

1. Every index listed in `src/lib/Database/Index/Indexing.ts` exists on the cluster.
2. Session defaults: `@@sql_mode`, `@@time_zone`, `@@collation_server`, `@@foreign_key_checks`,
   `@@tidb_txn_mode`.
3. `SELECT NOW(), @@time_zone;` matches UTC — otherwise `cleanupOldCompletedOrders()` is wrong.
4. Hot pages still work: `/completed`, `/cards`, `/buyers`, activity. Watch the logs for `1210`,
   `9007` and `8027`.
5. `orders/bulk-import` still completes within its expected budget.

---

## 10. Where the TiDB-touching code lives

| File | Why it matters |
|------|----------------|
| `src/lib/Database/connection.db.ts` | Pool config, TLS, `ensureDatabaseExists()` |
| `src/lib/Database/init.db.ts` | Single-init pool + migrations |
| `src/lib/Database/migration.runner.db.ts` | Client-side SQL splitting, `DELIMITER`, per-statement `query()` |
| `src/lib/Database/migration.table.db.ts` | `TIMESTAMP DEFAULT CURRENT_TIMESTAMP` behaviour |
| `src/lib/Database/create.index.db.ts` | Dev-mode index drop/recreate; calls the portable audit |
| `src/lib/Database/index.usage.db.ts` | Portable index audit: usage statistics from any supported source + structural redundancy |
| `src/lib/Database/Index/Indexing.ts` | Index list that must also exist on TiDB |
| `src/lib/Database/Index/README.md` | Notes on the index convention |
| `src/lib/Database/Dump/LATEST_SCHEMA.sql` | FK cascades that may not be enforced; no explicit collation |
| `src/app/api/admin/audit-logs/route.ts` | Reference implementation of inlined LIMIT/OFFSET |
| `src/app/api/dashboard/accounts/[accountId]/{completed,activity,buyers,cards}/route.ts` | Paginated queries fixed for TiDB |
| `src/app/api/dashboard/accounts/[accountId]/orders/bulk-import/route.ts` | Autocommit-per-row writes — slow on TiDB |

---

## 11. Open questions / to-do

- [ ] Decide collation strategy (§4): schema-level `COLLATE` or normalised columns.
- [ ] Fill the cluster-facts table (§1) with real values from §4 of the general file.
- [ ] Confirm `@@foreign_key_checks` and, if `OFF`, list the delete paths that need explicit child
      cleanup (`accounts`, `buyers`, `cards`, `orders`).
- [ ] Decide whether `orders/bulk-import` gets chunked transactions.
- [ ] Re-check `ORDER BY COALESCE(...)` performance before adding the generated column.

---

## 12. History

| Date | Change |
|------|--------|
| — | Aiven (MySQL 8) → TiDB Cloud migration; `/completed` broke with `1210`. |
| — | Four paginated routes fixed to inline validated `LIMIT`/`OFFSET`. |
| — | This file split out of `README_KEEP_IN_MIND_TIDB_DB.md`; that file is now the portable, project-agnostic booklet. |
