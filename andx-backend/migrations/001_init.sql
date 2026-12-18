-- 001_init: durable indexer state. All amounts/nonces are NUMERIC(78,0) (uint256 fits: 2^256 < 1.2e77).
-- Namespace = (chain_id, contract) on every table, so a redeploy / other chain never mixes data.

CREATE TABLE checkpoint (
  chain_id          BIGINT      NOT NULL,
  contract          TEXT        NOT NULL,
  deployment_block  BIGINT      NOT NULL,
  block_number      BIGINT      NOT NULL,           -- last fully committed block
  block_hash        TEXT        NOT NULL,
  total_liability   NUMERIC(78,0) NOT NULL DEFAULT 0 CHECK (total_liability >= 0),
  chain_head        BIGINT      NOT NULL,           -- last head seen from RPC (heartbeat, not part of data consistency)
  head_seen_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  status            TEXT        NOT NULL DEFAULT 'ok' CHECK (status IN ('ok','stale')),
  stale_reason      TEXT,
  synthetic         BOOLEAN     NOT NULL DEFAULT FALSE, -- TRUE only for the isolated perf fixture; live indexer refuses it
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (chain_id, contract)
);

-- Canonical headers only. Orphaned headers are deleted during rollback.
CREATE TABLE blocks (
  chain_id     BIGINT NOT NULL,
  contract     TEXT   NOT NULL,
  number       BIGINT NOT NULL,
  hash         TEXT   NOT NULL,
  parent_hash  TEXT   NOT NULL,
  PRIMARY KEY (chain_id, contract, number),          -- one canonical block per height
  UNIQUE (chain_id, contract, hash)                  -- target of events FK; also O(1) "is this hash canonical?"
);

CREATE TABLE events (
  chain_id          BIGINT NOT NULL,
  contract          TEXT   NOT NULL,
  block_hash        TEXT   NOT NULL,
  transaction_hash  TEXT   NOT NULL,
  log_index         INTEGER NOT NULL,
  block_number      BIGINT NOT NULL,
  transaction_index INTEGER NOT NULL,
  kind              TEXT   NOT NULL CHECK (kind IN ('deposit','withdrawal')),
  owner             TEXT   NOT NULL,
  recipient         TEXT,
  amount            NUMERIC(78,0) NOT NULL CHECK (amount > 0),
  nonce             NUMERIC(78,0),
  -- event identity includes blockHash: same tx replayed in a replacement block is a DIFFERENT event row
  PRIMARY KEY (chain_id, contract, block_hash, transaction_hash, log_index),
  FOREIGN KEY (chain_id, contract, block_hash) REFERENCES blocks (chain_id, contract, hash) ON DELETE CASCADE,
  CHECK ((kind = 'deposit' AND recipient IS NULL AND nonce IS NULL) OR (kind = 'withdrawal' AND recipient IS NOT NULL AND nonce IS NOT NULL))
);

-- History: equality on (chain, contract, owner) then ordered scan on the cursor tuple, newest first.
-- Serves `WHERE owner=$ AND (block_number,transaction_index,log_index) < ($,$,$) ORDER BY ... DESC LIMIT n`
-- with no sort step (verified by EXPLAIN in evidence/load/explain-history.txt).
CREATE INDEX events_owner_order_idx
  ON events (chain_id, contract, owner, block_number DESC, transaction_index DESC, log_index DESC);
-- Rollback: find events above an ancestor block quickly.
CREATE INDEX events_block_idx ON events (chain_id, contract, block_number);

CREATE TABLE accounts (
  chain_id BIGINT NOT NULL,
  contract TEXT   NOT NULL,
  owner    TEXT   NOT NULL,
  balance  NUMERIC(78,0) NOT NULL DEFAULT 0 CHECK (balance >= 0),
  nonce    NUMERIC(78,0) NOT NULL DEFAULT 0 CHECK (nonce >= 0),
  PRIMARY KEY (chain_id, contract, owner)
);

-- Durable retry metadata for the in-memory IndexedPriorityQueue (the queue is only an index of this table).
CREATE TABLE retry_jobs (
  id          TEXT PRIMARY KEY CHECK (id ~ '^[A-Za-z0-9:_-]{1,80}$'),
  chain_id    BIGINT NOT NULL,
  contract    TEXT   NOT NULL,
  from_block  BIGINT NOT NULL,
  to_block    BIGINT NOT NULL,
  attempts    INTEGER NOT NULL DEFAULT 0,
  due_ms      BIGINT NOT NULL,
  priority    SMALLINT NOT NULL DEFAULT 0 CHECK (priority BETWEEN 0 AND 9),
  state       TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','dead')),
  last_error  TEXT,
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
