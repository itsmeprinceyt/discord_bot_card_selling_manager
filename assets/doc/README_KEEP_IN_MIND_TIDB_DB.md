# README — Keep in mind: TiDB

> Why this file exists: this project was written against MySQL on Aiven and later moved to
> TiDB (TiDB Cloud). TiDB speaks the MySQL protocol and is highly compatible, but it is a
> **distributed** database with a few deliberate behavioural differences. One of them already
> broke production (`/completed` page → `ER_WRONG_ARGUMENTS`, "Incorrect arguments to LIMIT").
> This document collects every TiDB difference that matters for **this** codebase so the next
> person does not have to rediscover them.
>
> Sources: PingCAP docs (MySQL Compatibility, TiDB Limitations, Transaction Overview, FOREIGN KEY,
> Character Set and Collation, Error Codes, TiDB Cloud serverless limitations / limited SQL
> features) plus behaviour observed in this repo. Where something is version-dependent it is
> marked as such — always verify on the actual cluster before assuming.

---

## 1. TL;DR rules

| # | Rule |
|---|------|
| 1 | **Never bind `LIMIT` / `OFFSET` as `?`.** Inline validated integers. `mysql2` sends JS numbers as `DOUBLE` and TiDB rejects that (error 1210). |
| 2 | **Default collation is `utf8mb4_bin` (case-sensitive)**, not MySQL 8's `utf8mb4_0900_ai_ci`. String comparison, `LIKE` and UNIQUE keys behave differently. |
| 3 | **Foreign keys / `ON DELETE CASCADE` are version- and variable-dependent.** Check `SELECT @@foreign_key_checks`; do not rely on cascades for safety. |
| 4 | **Every write is a distributed transaction.** Autocommit-per-row loops (e.g. bulk import) are much slower here than on MySQL. Batch them. |
| 5 | **Assume transient failures can happen** (PD/TiKV timeout, region unavailable, write conflict, schema version). Retry idempotent work with backoff. |
| 6 | **Do not match error message text** — match `errno` / `sqlState`. Many TiDB errors surface as generic `1105 (HY000)`. |
| 7 | **No stored procedures, triggers, events, `FULLTEXT`, `SPATIAL`.** Not supported (Starter/Essential has limited FTS in some regions only). |
| 8 | **`EXPLAIN` output and query plans differ.** Do not port MySQL tuning advice (`optimizer_switch`, index hints, descending indexes) blindly. |
| 9 | **`COUNT(*)` and large `OFFSET` are full scans + discard.** Pagination cost grows with page number. |
| 10 | **Cloud connections are killed after ~30 min** (AWS public endpoint idle timeout is 340 s). Pool must tolerate reconnects. |

---

## 2. The failure we already hit: `LIMIT ? OFFSET ?`

### Symptom

```
code: 'ER_WRONG_ARGUMENTS', errno: 1210, sqlState: 'HY000'
sqlMessage: 'Incorrect arguments to LIMIT'
sql: '... ORDER BY COALESCE(o.completed_at, o.created_at) DESC LIMIT ? OFFSET ?'
```

Only after Aiven (MySQL) → TiDB. The arguments were valid numbers, so the query text looked fine.

### Root cause

- `mysql2`'s `execute()` (server-side prepared statements) encodes **every JavaScript `number`
  as `MYSQL_TYPE_DOUBLE`** — see `node_modules/mysql2/lib/packets/encode_parameter.js`.
- MySQL silently coerces a `DOUBLE` bind into `LIMIT`. TiDB requires the `LIMIT`/`OFFSET`
  argument to be an **integer** datum, so it raises `1210 Incorrect arguments to LIMIT`.
- Nothing was wrong with `page`, `limit` or `offset`; the *wire type* of the parameter was rejected.

### Fix used in this repo (the convention to keep)

Compute validated integers and interpolate them. This is also the pattern already used in
`src/app/api/admin/audit-logs/route.ts`.

```ts
// Bad on TiDB — binds DOUBLE:
`... LIMIT ? OFFSET ?`, [...queryParams, limit, offset]

// Good — literal, validated integers:
const safeLimit = Math.max(1, Math.trunc(limit) || 1);
const safeOffset = Math.max(0, Math.trunc((page - 1) * limit) || 0);
`... LIMIT ${safeLimit} OFFSET ${safeOffset}`, queryParams
```

Fixed in (all four had the same latent bug):

- `src/app/api/dashboard/accounts/[accountId]/completed/route.ts`  ← the page that failed
- `src/app/api/dashboard/accounts/[accountId]/activity/route.ts`
- `src/app/api/dashboard/accounts/[accountId]/buyers/route.ts`
- `src/app/api/dashboard/accounts/[accountId]/cards/route.ts`

Why interpolation is safe here: the values are derived from `parseInt` plus clamping, never from
user text, and every `NaN` / negative / zero case collapses to `1` / `0`. **Never** interpolate a
raw `searchParams` value this way.

### If you ever want placeholders back

`mysql2` >= 3.24 exposes typed parameters that send an integer wire type instead of `DOUBLE`:

```ts
import { TypedParameter } from "mysql2";
// ... LIMIT ? OFFSET ?
[...queryParams, TypedParameter.BIGINT.unsigned(safeLimit)]
```

That is the lever to try if the inlined-literal style is ever a problem — do not "fix" a LIMIT
failure by casting inside SQL (`LIMIT CAST(? AS UNSIGNED)`) or by using `query()` instead of
`execute()` just for this.

### Also check

`query()` (text protocol) is **not** affected: the escaper inlines numbers as literals. The bug
only appears with `execute()` + `?` in `LIMIT`/`OFFSET`. Anywhere you copy pagination SQL from
another project, re-check this.

---

## 3. `mysql2` + TiDB parameter rules

| Topic | Behaviour |
|-------|-----------|
| `execute()` numbers | Sent as `DOUBLE`. Fine for `WHERE`/`SET`, **fatal for `LIMIT`**. |
| `undefined` parameter | `mysql2` throws `TypeError: Bind parameters must not contain undefined` before touching the DB. |
| `multipleStatements: true` | Required by our migration runner; works on TiDB but only for `query()` — never for `execute()`. |
| `Date` objects | `mysql2` formats using the client's `timezone` option (default `local`). TiDB Cloud runs in UTC. Prefer passing UTC strings for comparisons, as `cleanupOldCompletedOrders()` already does. |
| Prepared statements | Session-scoped; with `connectionLimit: 10` this is fine. TiDB also supports server-side prepared statements — keep using `execute()` for `WHERE` params. |
| Multi-result sets | `query()` with `multipleStatements` returns nested arrays; migrations rely on this. |

---

## 4. Collation and case sensitivity — the silent behaviour change

| | MySQL 8 (Aiven) | TiDB |
|---|---|---|
| Default charset | `utf8mb4` | `utf8mb4` (same) |
| Default collation | `utf8mb4_0900_ai_ci` | **`utf8mb4_bin`** |
| `'ABC' = 'abc'` | true | **false** |
| `LIKE '%abc%'` | case-insensitive | **case-sensitive** |
| `lower_case_table_names` | 0 (Linux) / 1 (Windows) | **only `2`**, table names case-insensitive on lookup |

What this means for this repo:

- Tables here do **not** declare a collation, so they inherited the server default. On Aiven that
  was `utf8mb4_0900_ai_ci` / `utf8mb4_general_ci`; on TiDB it is `utf8mb4_bin`.
- UNIQUE keys therefore changed meaning: `uq_card_code_account`, `uq_buyer_discord_account`,
  `uq_accounts_user_name`. On MySQL, `Card` and `card` collided; on TiDB they are two distinct
  rows. Data that previously could not exist can now be inserted — and existing rows may need a
  case-insensitive de-duplication audit.
- `LIKE` filters (`buyers.discord_id`, `cards.card_code`, `audit_logs`) are now case-sensitive.
  The routes compensate by passing both `%search%` and `%search.toUpperCase()%`; that only works
  because card codes are uppercase. A lower/mixed-case value will not match.
- `ORDER BY` on text follows binary order now (relevant if any UI sorts strings).

Recommendations:

1. Decide the intended semantics and make it explicit in the schema, e.g.
   `card_code VARCHAR(255) NOT NULL COLLATE utf8mb4_general_ci` (or `utf8mb4_0900_ai_ci`, which
   TiDB accepts, but verify your version behaves identically before depending on it).
2. Or normalise in the app: store a canonical `card_code_normalized` / `discord_id` column and
   compare on that. Do not mix the two approaches.
3. After the switch, run a duplicate check against the unique keys, e.g.
   `SELECT LOWER(card_code), account_id, COUNT(*) FROM cards GROUP BY 1,2 HAVING COUNT(*) > 1;`

---

## 5. Foreign keys and `ON DELETE CASCADE`

- TiDB supports `FOREIGN KEY` only from **v6.6.0** and it became **GA in v8.5.0**.
- Enforcement is controlled by `foreign_key_checks`. **Older releases default it OFF**; current
  docs describe the default as ON. It is version-dependent — always check:

```sql
SELECT @@foreign_key_checks, @@version;
```

- If it is `OFF`, `ON DELETE CASCADE` / `RESTRICT` are **parsed but not enforced**: deleting an
  account leaves orphaned `buyers`, `cards`, `orders`, `audit_logs` rows behind — silently.
- Even when ON, TiDB's FK implementation has restrictions: no FK on partitioned tables, on
  `TEXT`/`BLOB` columns, or on virtual generated columns, and the child/parent columns must have
  matching types, charsets and collations plus an index on the parent side.

This repo defines cascades in `src/lib/Database/Dump/LATEST_SCHEMA.sql` (`fk_accounts_user`,
`fk_buyers_account`, `fk_cards_account`, `fk_orders_account`, `fk_orders_buyer`, `fk_orders_card`,
`fk_audit_user`, `fk_audit_account`). Rule of thumb: **do not make application correctness depend
on them.** If a delete path must clean children, delete children explicitly inside the same
transaction.

---

## 6. Transactions and locking

- Pessimistic transactions have been the default since TiDB **3.0.8** — good news, because the
  repo relies on `SELECT ... FOR UPDATE` for queue/edit integrity
  (`buyers/[buyerId]/route.ts`, `orders/[orderId]/undo/route.ts`).
- Still verify per cluster: `SELECT @@tidb_txn_mode;` → expect `pessimistic`.
- Transaction size limits: **row ≤ 6 MiB** (`txn-entry-size-limit`) and **transaction ≤ 100 MB**
  (`txn-total-size-limit`). Batch big inserts.
- Optimistic mode (if ever enabled) additionally caps statements per transaction (5000 when auto
  retry is on) — another reason to prefer pessimistic.
- TiDB Cloud Starter/Essential: **a transaction cannot last longer than 30 minutes**. Never hold a
  transaction across an external API call or user interaction.
- No advisory locks: MySQL's `GET_LOCK` / `RELEASE_LOCK` are not implemented. Check any function
  with `SHOW BUILTINS`. Use a DB row (`SELECT ... FOR UPDATE`) or Redis if you need a lock.
- `SELECT ... SKIP LOCKED` is **not supported**. `FOR UPDATE NOWAIT` support is version-dependent.
- Cross-region/large scans inside a transaction risk `9006 GC life time is shorter than
  transaction duration`.

### Autocommit-per-row is expensive

Each autocommit statement is its own distributed transaction (2PC). The bulk-import route
(`orders/bulk-import/route.ts`) inserts/updates row-by-row with `pool.execute` and no transaction:
that is N round trips + N commits to TiKV. It works, but on TiDB it is dramatically slower than on
Aiven. If it becomes a problem: chunk the input (e.g. 200–500 rows), open one transaction per
chunk, use multi-row `INSERT`, and respect the 100 MB / 6 MiB limits.

---

## 7. Unsupported MySQL features — never rely on these

From PingCAP's compatibility matrix:

- Stored procedures and functions, triggers, events, user-defined functions
- `FULLTEXT` indexes (Starter/Essential supports them only in some AWS regions; self-managed and
  Dedicated parse but cannot use them)
- `SPATIAL` / GIS functions, data types and indexes
- Character sets other than `ascii`, `latin1`, `binary`, `utf8`, `utf8mb4`, `gbk`, `gb18030`
- Optimizer trace, XML functions, X-Protocol, column-level privileges, `XA` syntax
- `CREATE TABLE ... AS SELECT`
- `CHECK TABLE`, `CHECKSUM TABLE`, `REPAIR TABLE`, `OPTIMIZE TABLE`, `HANDLER`
- `CREATE TABLESPACE`, `SELECT ... INTO @variable`, `SELECT ... INTO OUTFILE` (Cloud)
- **Descending indexes** (`CREATE INDEX ... (col DESC)`): parsed, but no descending index is
  built. `ORDER BY col DESC` still works (reverse scan).
- `SKIP LOCKED`, lateral derived tables, `JOIN ... ON subquery`
- InnoDB-only knobs: `optimizer_switch` is read-only and has no effect; index hints are parsed
  but do not promise MySQL plans; `ENGINE=InnoDB` metadata is cosmetic.

`CHECK` constraints: the syntax is supported, but enforcement is **off by default** (enable with
`SET SESSION tidb_enable_check_constraint = ON`, v7.2.0+). Do not use `CHECK` for correctness —
validate in the application.

---

## 8. DDL and this repo's migration/index bootstrap

- All supported DDL is **online** in TiDB. `CREATE INDEX` does not block reads/writes, but it is a
  real distributed job: on TiDB Cloud it consumes Request Units and can take a while on big tables.
- `ALGORITHM={INSTANT,INPLACE,COPY}` and `LOCK=...` are only assertions — they do not change the
  algorithm.
- You cannot change the same column/index twice in one `ALTER TABLE` (MySQL allows some of these;
  TiDB errors with `Unsupported operate same column/index`).
- Some type changes are rejected (`Unsupported modify column: type ...`). Recreate + copy instead.
- Cannot add/remove/`AUTO_INCREMENT`-toggle freely: `AUTO_INCREMENT` cannot be added to an
  existing column, and once removed it cannot be restored.
- Dumped MySQL DDL often carries `ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`
  and `DEFINER=...` — strip `DEFINER`, and verify the collation actually exists on your cluster.
- Migration runner (`src/lib/Database/migration.runner.db.ts`) splits scripts client-side, honours
  `DELIMITER`, and executes statement-by-statement with `query()`. DDL implies an implicit commit,
  so a failing migration leaves partial state — same as MySQL, but on TiDB the DDL you already ran
  is already public. Keep migrations idempotent (`IF NOT EXISTS`, guarded `ALTER`).
- `setupIndexes()` in `create.index.db.ts`: in **development** it drops and recreates every index on
  every boot. Against a TiDB Cloud instance that is a pile of online DDL + RUs — set
  `manualSkipIndexing = true` when pointing a dev server at the cloud cluster.
- `logUnusedIndexes()` joins `performance_schema.table_io_waits_summary_by_index_usage`. In TiDB
  **most `performance_schema` tables return empty results**, so the "unused index" report is
  meaningless here (it is wrapped in try/catch, so it just logs nothing). Do not act on it.
- `CREATE DATABASE` / `SHOW DATABASES LIKE ?` (used by `ensureDatabaseExists()`) work, but on TiDB
  Cloud the user usually has **no `SUPER`**: `SET GLOBAL ...` is refused, only session scope works.

---

## 9. Types, limits, defaults

| Item | TiDB limit / default |
|------|----------------------|
| `VARCHAR` | max 16383 characters |
| `CHAR` | max 255 characters |
| `TEXT` / `BLOB` | max 65535 bytes each |
| `VARBINARY` | max 65535 bytes |
| Single row | 6 MiB (`txn-entry-size-limit`, tunable) |
| Index | ≤ 3072 bytes, ≤ 16 columns |
| Columns per table | 1017 (default) |
| Indexes per table | 64 (default) |
| Partitions | 8192 |
| Identifiers | 64 characters |
| `AUTO_INCREMENT` | unique + increasing per server, **not contiguous**; hotspot risk. `AUTO_RANDOM` for big tables. |
| `explicit_defaults_for_timestamp` | always `ON`. Declare `DEFAULT` explicitly; the MySQL `TIMESTAMP` auto-NULL/auto-init magic is not available. |
| `TIMESTAMP` range | 1970–2038 (use `DATETIME` for anything beyond) |
| SQL mode | includes `ONLY_FULL_GROUP_BY`, `STRICT_TRANS_TABLES`, `NO_ZERO_DATE`, `NO_AUTO_CREATE_USER` — same strictness you had on MySQL 8 |

Notes for this schema: `id VARCHAR(40)` ULIDs and `ENUM` columns are fine. TiDB supports `ENUM`,
but be careful when altering enum value lists (add-only) and remember strict mode rejects invalid
values — the app already sends only the allowed values.

---

## 10. Query planning and performance

- `EXPLAIN` / `EXPLAIN FOR` output format, content and privileges differ from MySQL. Plans are
  built by the TiDB cost model across regions; a missing index shows up as `TableFullScan` plus a
  coprocessor task list.
- `COUNT(*)` is a real scan (no InnoDB metadata shortcut). Every list endpoint here runs a count
  query plus a page query. On big tables, cache counts (Redis is already used for buyers/cards)
  or cap `pages`.
- Large `OFFSET` is `LIMIT n OFFSET m` = scan and discard `m` rows. For deep pagination switch to
  keyset pagination: `WHERE sort_at < ? ORDER BY sort_at DESC LIMIT 100`.
- Ordering by an **expression** cannot use an index:
  `ORDER BY COALESCE(o.completed_at, o.created_at) DESC` (the /completed query) forces a sort of
  the whole filtered set. If it gets slow, add a stored generated column plus an index:

```sql
ALTER TABLE orders
  ADD COLUMN completed_sort_at DATETIME
  AS (COALESCE(completed_at, created_at)) STORED,
  ADD INDEX idx_orders_account_sort (account_id, completed_sort_at DESC);
```

(the `DESC` part is ignored by TiDB, the index is still usable both ways)

- `LIKE '%term%'` can never use an index on either engine, but on TiDB it also scans across
  regions — keep search endpoints paginated and cached.
- `ANALYZE TABLE` **rebuilds** statistics and is much heavier than in MySQL. Never run it in a
  request path or on a schedule inside the app.

---

## 11. Connections, TLS and TiDB Cloud quotas

Current config in `src/lib/Database/connection.db.ts`: SSL `minVersion: TLSv1.2` in production,
`connectionLimit: 10`, `waitForConnections: true`, `multipleStatements: true`.

Keep in mind:

- TiDB Cloud **requires TLS** (the pool already sets `ssl`). `rejectUnauthorized` stays default
  (`true`) — the cluster gateway uses a public CA.
- Starter/Essential: up to **400 concurrent connections** (5000 with a spending limit). Our 10 is
  fine.
- Connections may be terminated after ~30 minutes; the AWS public endpoint also has a **340 s idle
  timeout** and keeps no TCP keep-alive. Mitigate with `enableKeepAlive: true`, a modest
  `idleTimeout` / `maxIdle`, and code that tolerates `PROTOCOL_CONNECTION_LOST` / `ECONNRESET` —
  `mysql2`'s pool retries by creating a new connection, but in-flight queries fail.
- `waitForConnections` + `queueLimit: 0` means requests queue instead of erroring when saturated;
  watch request latency before raising `connectionLimit`.
- Starter/Essential has a monthly RU quota: once exhausted, **new connections are refused** until
  the quota resets or is raised. That surfaces as a connection error, not a SQL error.
- No VPC peering (public/private endpoint only), no backups/restores, no changefeeds, no DM, no
  audit logging on Starter. Do not build features that need them.

---

## 12. Errors, retries, logging

| Code | Meaning | Retry? |
|------|---------|--------|
| 1210 | `Incorrect arguments to LIMIT` — non-integer bind (see §2) | no, fix the SQL |
| 9001 | PD server timeout | yes, with backoff |
| 9002 | TiKV server timeout | yes |
| 9003 | TiKV server is busy | yes |
| 9004 | Resolve lock timeout (heavy contention) | yes |
| 9005 | Region unavailable | yes |
| 9006 | GC lifetime shorter than transaction | no, shorten the transaction |
| 9007 | Write conflict | yes — retry the **whole** transaction |
| 8022 | Transaction commit failed and rolled back | yes, safe to retry the transaction |
| 8027 | Schema version outdated (DDL in flight) | yes, retry the statement |
| 8028 | Schema changed during the transaction | yes, restart the transaction |
| 1213 | Deadlock | yes, retry the transaction |
| 1062 | Duplicate entry | no — handle as a business case |
| 1105 | Generic `HY000` "unknown error" — TiDB hides many internals here | depends; check the message |

Rules:

1. Log `err.code`, `err.errno`, `err.sqlState` and `err.sql` — never only `err.message`. TiDB often
   reports `ER_UNKNOWN_ERROR` / `1105` where MySQL had a specific code.
2. Retries must be **outside** the transaction (start a fresh transaction) and only for
   idempotent work — or guard them with a request id.
3. Do not retry `1210`, `1062`, `1054`, `1146` — those are bugs in the query.
4. Existing routes log via `console.error("<route> failed:", err)`. Keep that shape; it is what
   makes the Aiven → TiDB differences visible in the log.

---

## 13. Moving/restoring data: MySQL → TiDB checklist

1. Dump with `--no-tablespaces --set-gtid-purged=OFF --no-create-db` (`mysqldump` 8.0 options);
   the plain `mysql` client is fine for replay. `--skip-definer` only exists in `mysqlpump`, so strip
   `DEFINER=` manually if the dump has it.
2. Remove from the dump: `DEFINER=...`, `FULLTEXT`/`SPATIAL` indexes, stored procedures, triggers,
   `CREATE TABLESPACE`, MySQL-only collations the target does not know.
3. Restore schema first, then data. If FKs are enforced on the target, either load parents before
   children or set `SET SESSION foreign_key_checks = 0;` for the session (GLOBAL is refused for
   normal Cloud users).
4. Re-verify the things collation decided for you: unique keys (`uq_accounts_user_name`,
   `uq_card_code_account`, `uq_buyer_discord_account`, `uq_order_buyer_card`), case-variant rows,
   and `LIKE` search behaviour.
5. Verify auto-increment state, `PRIMARY KEY`s, and that every index in `Index/Indexing.ts` exists
   (`SELECT index_name FROM information_schema.statistics WHERE table_schema = DATABASE() AND
   table_name = ?`).
6. Confirm session defaults on the new cluster: `@@sql_mode`, `@@time_zone`, `@@collation_server`,
   `@@foreign_key_checks`, `@@tidb_txn_mode`, `@@version`.
7. Sanity-check date logic after the move: `SELECT NOW(), @@time_zone;` — the 6-month cleanup
   (`cleanupOldCompletedOrders`) compares `completed_at < <UTC string>`, which is only correct if
   the server timezone is UTC.
8. Re-run the app's hot pages (`/completed`, `/cards`, `/buyers`, activity) and watch for 1210,
   9007 and 8027 in the logs.

---

## 14. Verification cheat sheet

```sql
-- cluster identity / defaults
SELECT VERSION(), @@version_comment;
SELECT @@collation_server, @@collation_database, @@sql_mode, @@time_zone;
SELECT @@tidb_txn_mode, @@foreign_key_checks, @@autocommit;

-- does this cluster support FK enforcement?
SHOW CREATE TABLE orders;

-- index inventory (what Indexing.ts is supposed to guarantee)
SELECT table_name, index_name, GROUP_CONCAT(column_name ORDER BY seq_in_index) AS cols
FROM information_schema.statistics
WHERE table_schema = DATABASE()
GROUP BY table_name, index_name
ORDER BY table_name, index_name;

-- case-variant duplicates that MySQL used to block but TiDB does not
SELECT LOWER(card_code) AS cc, account_id, COUNT(*)
FROM cards GROUP BY cc, account_id HAVING COUNT(*) > 1;
SELECT LOWER(discord_id) AS dd, account_id, COUNT(*)
FROM buyers GROUP BY dd, account_id HAVING COUNT(*) > 1;

-- is a function available at all?
SHOW BUILTINS LIKE 'GET_LOCK';
```

---

## 15. Where TiDB-touching code lives

| File | Why it matters |
|------|----------------|
| `src/lib/Database/connection.db.ts` | pool config, TLS, `ensureDatabaseExists()` (`SHOW DATABASES LIKE ?`, `CREATE DATABASE`) |
| `src/lib/Database/init.db.ts` | single-init pool + migrations |
| `src/lib/Database/migration.runner.db.ts` | client-side SQL splitting, `DELIMITER`, per-statement `query()` |
| `src/lib/Database/migration.table.db.ts` | `TIMESTAMP DEFAULT CURRENT_TIMESTAMP` — relies on `explicit_defaults_for_timestamp` |
| `src/lib/Database/create.index.db.ts` | dev-mode drop/recreate of every index; `performance_schema` usage stats (empty on TiDB) |
| `src/lib/Database/Index/Indexing.ts` | the index list that must exist on TiDB too |
| `src/lib/Database/Dump/LATEST_SCHEMA.sql` | FK cascades that may not be enforced; no explicit collation |
| `src/app/api/admin/audit-logs/route.ts` | the original "inline LIMIT/OFFSET" reference implementation |
| `src/app/api/dashboard/accounts/[accountId]/{completed,activity,buyers,cards}/route.ts` | paginated queries fixed for TiDB |
| `src/app/api/dashboard/accounts/[accountId]/orders/bulk-import/route.ts` | autocommit-per-row writes — slow on TiDB |

---

## 16. Quick mental model

MySQL on a single box: one process, one storage engine, local transaction, cheap commits,
collation chosen by the server, cascades enforced.

TiDB: SQL layer (stateless) + PD (metadata/TSo) + TiKV (sharded regions, Raft). Every commit is a
distributed 2PC that takes a TSO timestamp, plans are cost-based across regions, DDL is online
(it does not lock the table for writes), and the defaults were chosen for a distributed system
(binary collation, online DDL, no procedures/triggers, integer-typed LIMIT). Most "TiDB broke my
app" cases are one of four things: parameter/wire types, collation, cascade assumptions, or
long/oversized transactions.

