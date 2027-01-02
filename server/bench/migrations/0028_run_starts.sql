-- phase: expand
-- A benchmark start sent with an Idempotency-Key (server/bench/launch.js), kept from the moment it is handed to
-- openvibe.codes, before Codes answers: a retry whose first answer was lost is checked against the version the first
-- start was checked against (not one frozen since) and handed to Codes as that start again. `slot` is a hash of the
-- person, the benchmark and their key; `request` is the key Codes was handed, which names the choices, so the same key
-- with other choices is refused rather than started. Codes answers a key again for a day only: a later retry is
-- refused, never started anew. The caller's own key text is not kept. Exported and erased with the person.
CREATE TABLE IF NOT EXISTS bench_run_starts (
    slot text COLLATE "C" PRIMARY KEY,
    subject text COLLATE "C" NOT NULL,
    benchmark_id text COLLATE "C" NOT NULL,
    benchmark_version integer NOT NULL,
    request text COLLATE "C" NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS bench_run_starts_subject ON bench_run_starts (subject);
