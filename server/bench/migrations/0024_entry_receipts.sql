-- phase: expand
-- Plan 275: an entry's model receipt (what was asked for, what OpenVibe.AI reported answered) is kept in its own column,
-- written only by Bench's own generation. The route is caller data (a submitter, or a release before this one, wrote it
-- verbatim), so receipt keys found there prove nothing and are dropped on read. NULL means no receipt: unverified.
ALTER TABLE bench_entries ADD COLUMN receipt jsonb;
