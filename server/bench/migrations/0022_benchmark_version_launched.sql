-- phase: expand
-- A run handed to openvibe.codes names the version Bench checked (its spending cap and its cost estimate), and Codes
-- reads that version afterwards. launched_at marks a version once a run of it was handed over; from then on it is
-- not edited in place, so Codes runs what was checked. NULL is a version never started that way (every version
-- frozen before this column), which stays editable until a run names it, as before.
ALTER TABLE bench_benchmark_versions ADD COLUMN launched_at timestamptz;
