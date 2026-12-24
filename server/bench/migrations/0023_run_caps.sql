-- phase: expand
-- The spending cap a person set when they started a benchmark run on openvibe.codes (server/bench/launch.js), kept
-- with the session Codes answered with. Codes names every run it publishes back with that session, so a run's page
-- can show its owner what the start has spent against the cap. A start without a cap, and every start before this
-- table, has no row: the page then says nothing about a cap rather than guessing one.
CREATE TABLE IF NOT EXISTS bench_run_caps (
    session text COLLATE "C" PRIMARY KEY,
    subject text COLLATE "C" NOT NULL,
    benchmark_id text COLLATE "C" NOT NULL,
    benchmark_version integer NOT NULL,
    max_usd numeric NOT NULL CHECK (max_usd > 0),
    runs integer NOT NULL CHECK (runs > 0),
    created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS bench_run_caps_subject ON bench_run_caps (subject);
