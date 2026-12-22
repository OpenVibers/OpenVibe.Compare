-- phase: expand
-- Data honesty for Bench entries (review #258 (4)): an Arena answer whose cost or time Exchange did not report is
-- stored as NULL (unknown), not as a measured $0 or 0 ms. The columns keep their default, so an older writer that
-- leaves them out is unchanged; only an explicit NULL is now accepted.
ALTER TABLE bench_entries ALTER COLUMN cost_usd DROP NOT NULL;
ALTER TABLE bench_entries ALTER COLUMN ms DROP NOT NULL;
