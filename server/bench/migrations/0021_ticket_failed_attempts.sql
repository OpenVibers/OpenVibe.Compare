-- phase: expand
-- CMP-02: a ticket trial can be a failed attempt (the agent crashed, timed out or gave no result). Bench keeps that
-- mark with each stored task result so the tickets ranking can count failed attempts for runs read back from here.
-- NULL means the publisher did not say, which is not the same as "it did not fail"; the ranking then reports no
-- count rather than a false 0. It is Bench's own field beside the bench.run document, like held_out.
ALTER TABLE bench_run_tasks ADD COLUMN failed boolean;
