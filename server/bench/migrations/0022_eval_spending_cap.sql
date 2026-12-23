-- phase: expand
-- Private eval runs with an explicit spending cap (plan item 280). Money is kept in whole nano-US-dollars (the unit
-- OpenVibe.AI settles in), so a cap, a remainder and a spend are exact sums, never floating-point drift.
--
--   max_nano       the most the run may spend; NULL is a run without a cap (every run before this migration)
--   spent_nano     what the tasks with a known cost spent (a true 0 is a known 0)
--   held_nano      the ceiling of the task in flight, written before the call is made, so a restart finds it
--   unknown_tasks  tasks whose cost is not known; while any is, the run's spend is not known (never a guessed 0)
--   charge_day     the UTC day whose allowance the run was admitted against; it stays that day past midnight
--   request_key    the caller's Idempotency-Key: a retried start returns the same run, not a second one
--   request_hash   what was asked under that key, so another request under the same key is refused
--   lease_*        the worker that holds a running run; an expired lease lets a restarted worker resume it, and
--                  the token fences off the writes of a worker that lost it
--   receipt_checked_at  when a late receipt was last read for the run: the oldest read goes first, so a run whose
--                  receipt AI cannot give never keeps another run's waiting
ALTER TABLE bench_eval_runs ADD COLUMN max_nano bigint;
ALTER TABLE bench_eval_runs ADD COLUMN spent_nano bigint NOT NULL DEFAULT 0;
ALTER TABLE bench_eval_runs ADD COLUMN held_nano bigint NOT NULL DEFAULT 0;
ALTER TABLE bench_eval_runs ADD COLUMN unknown_tasks integer NOT NULL DEFAULT 0;
ALTER TABLE bench_eval_runs ADD COLUMN charge_day date;
ALTER TABLE bench_eval_runs ADD COLUMN request_key text;
ALTER TABLE bench_eval_runs ADD COLUMN request_hash text;
ALTER TABLE bench_eval_runs ADD COLUMN lease_token text;
ALTER TABLE bench_eval_runs ADD COLUMN lease_until timestamptz;
ALTER TABLE bench_eval_runs ADD COLUMN receipt_checked_at timestamptz;
ALTER TABLE bench_eval_runs ADD CONSTRAINT bench_eval_runs_max_nano CHECK (max_nano IS NULL OR max_nano > 0);
ALTER TABLE bench_eval_runs ADD CONSTRAINT bench_eval_runs_money CHECK (spent_nano >= 0 AND held_nano >= 0 AND unknown_tasks >= 0);
ALTER TABLE bench_eval_runs ADD CONSTRAINT bench_eval_runs_request_key CHECK (request_key IS NULL OR length(request_key) BETWEEN 1 AND 200);
CREATE UNIQUE INDEX bench_eval_runs_request ON bench_eval_runs (eval_id, request_key) WHERE request_key IS NOT NULL;
CREATE INDEX bench_eval_runs_open ON bench_eval_runs (status, lease_until) WHERE status IN ('queued', 'running');
