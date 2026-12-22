-- phase: expand
-- Private eval runs with an explicit spending cap (plan item 280). A run may carry the most it may spend in US
-- dollars; the worker stops starting tasks before the run could pass it, and writes down what the run spent.
--
-- Both columns stay nullable: a NULL cap is a run without a cap (every run before this migration), and a NULL spend is
-- "not known" (still queued, or a task whose cost the AI did not report), never a spend of 0.
ALTER TABLE bench_eval_runs ADD COLUMN max_usd numeric(12, 6);
ALTER TABLE bench_eval_runs ADD COLUMN spent_usd numeric(12, 6);
ALTER TABLE bench_eval_runs ADD CONSTRAINT bench_eval_runs_max_usd CHECK (max_usd IS NULL OR max_usd > 0);
ALTER TABLE bench_eval_runs ADD CONSTRAINT bench_eval_runs_spent_usd CHECK (spent_usd IS NULL OR spent_usd >= 0);
