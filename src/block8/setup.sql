-- Block 8 practice task schema
-- Run once before the demo: psql -U demo -d concurrency_demo -f setup.sql

DROP TABLE IF EXISTS transactions;
DROP TABLE IF EXISTS accounts;

CREATE TABLE accounts (
    user_id  BIGINT PRIMARY KEY,
    balance  INTEGER NOT NULL,
    version  INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE transactions (
    transaction_id BIGINT PRIMARY KEY,
    user_id        BIGINT REFERENCES accounts(user_id),
    amount         INTEGER
);

INSERT INTO accounts (user_id, balance) VALUES (1, 300);

-- Verify
SELECT * FROM accounts;
