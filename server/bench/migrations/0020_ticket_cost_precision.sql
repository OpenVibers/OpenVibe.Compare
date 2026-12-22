-- phase: expand
-- Preserve newly measured positive charges below one microdollar. Old values
-- keep their recorded amounts; any precision already rounded away is unavailable.
ALTER TABLE bench_runs ALTER COLUMN cost_usd TYPE numeric;
ALTER TABLE bench_run_tasks ALTER COLUMN cost_usd TYPE numeric;
