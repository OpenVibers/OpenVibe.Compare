# Changelog

## Unreleased

- **A benchmark start takes an Idempotency-Key (plan 276).** `POST /api/v1/benchmarks/:id/run` reads the header and
  hands Codes a key made from it, the person and their choices. Bench gives up on Codes after 15 seconds and answers
  `502` while Codes may already have started the matrix; the same start sent again with its key now gets that matrix
  back instead of a second set of tasks on the person's keys. Bench keeps the keyed start (`bench_run_starts`,
  migration 0028, exported and erased with the person) before it asks Codes, so a retry after a newer version was
  frozen is checked, costed and capped against the version the first start was, is handed to Codes as that version and
  keeps its cap under it; it no longer answers `422` for a version with more tasks or a higher limit, nor marks the
  newer version launched. The same key with other choices (a raised or cleared cap too) is `409
  bench.idempotency_conflict`, and the same key 23 hours or more later, when Codes no longer keeps it, is `409
  bench.idempotency_key_expired`: neither starts a second matrix. A bad key is `400 bench.idempotency_key_invalid`
  before anything reaches Codes. Without a key nothing changes, and the run form sends none: Codes' ten-minute match of the same request
  covers it and does not answer a run the person cancelled.

- **A ticket suite refuses deepseek-flash without the Exchange (CMP-02).** `DEEPSEEK_API_KEY` alone sent the Codes
  harness straight to api.deepseek.com, which sends no OpenVibe receipt, so every deepseek-flash trial scored 0. The
  executor now asks the harness where its deepseek agent goes and refuses anything but the Exchange before it clones;
  `ticket-suite.js --run` refuses the same before a benchmark is made or a trial runs, and names
  `OPENVIBE_EXCHANGE_KEY`. A direct `DEEPSEEK_BASE_URL` at OpenVibe.AI sends receipts and still runs; a harness that
  fails while saying where the agent goes (even without a message) is refused. An executor that fails now exits 1
  with its reason on stderr, so the suite counts a failed attempt instead of an ordinary 0.

- **The gate warns when a row is not enough data (CMP-02).** Each gate verdict now carries `sample`
  (`enough`, `warnings`) and the gate carries `enough_data`. A row with a failed attempt, or with fewer than three
  measured cold or warm times, is marked as not enough data; the CLI adds `not enough data (…)` to the row's line
  and prints `gate sample: NOT ENOUGH DATA` before `gate: PASS`/`gate: FAIL`. It is a warning: verdicts, `ok` and
  the exit code are unchanged. A row whose failed count is unknown (no try marked) or partial (`failed_n`, new on
  the tickets row, below `task_trials`) is not enough data either, and Compare's whole-ticket table marks the same rows.

- **The tickets table says which model actually ran (CMP-02).** Each row of `/api/v1/rankings?metric=tickets` (and the
  runner's own table and CLI line) adds `ran_models`, the runs counted by the model their `route.ran` names (or, when
  a ticket fell back to another model and `ran` is null, each model the tickets named), and `ran_n`, how many runs
  said. A run that did not say, or was stored before the runner recorded it, is not counted as
  the requested model. Compare's Whole tickets table shows it as "Model that ran".

- **A clip pair is blind until the vote.** A voter's `live.clip` pair (the API, the MCP tool and the battle) carried
  each clip's policy, models, title, start and end, and an abstention's reason, so the picker was named before the
  vote. It now carries only the clip, or that the picker abstained. `/battle/revealed/:id` opened the names to a voter
  who had not voted yet; it now answers `403` "Vote first" until they have, for every kind. `GET
  /api/v1/pick?kind=live.clip` listed the clip rounds and their models to anyone; a private kind is now refused there
  by name, as the gallery and the showcase round read and vote already do (#297), and a clip battle has no
  `/embed/battle/:id`. `GET /api/v1/models/:model` listed a clip's entries, with the recording, the picker and the
  signed playback, to anyone; a model's summary now leaves private kinds out.

- **A local ticket trial can pass again.** Since the AL8 gate (#256) a trial passes only when the model that
  answered is verified, and that check read only OpenVibe receipts, which the operator's own local server (llama.cpp,
  vLLM, Ollama) never sends: every `local` trial scored 0 even when its check passed. On the local lane only, a reply
  with no `x_openvibe` is now credited to the model its own `model` field names, so a match with
  `OPENVIBE_CODES_MODEL` (or `local`) is verified and a different model is a fallback. Routed replies and the
  deepseek-flash lane still need the full receipt.

- **A run reads back its tasks in the order it sent them.** The tasks are read `ORDER BY created_at, id`, but all of a
  run's tasks were written within one millisecond, and ULIDs made in one millisecond are random among themselves, so a
  run could come back with its tasks (and their marks) shuffled. The task ids are now sorted before they are handed out
  and the tasks share one time.

- **The ticket executor reports what ran, and what it does not know (CMP-02).** `scripts/ticket-executor.js` now
  prints `resolved_model`, the exact model OpenVibe says answered: the `x_openvibe.resolved_model` of the agent's
  model replies, read as they pass (the OpenVibe.Codes harness's events carry only the requested name). It prints only
  when every answered call had a verified receipt and the same valid disclosure that agrees with its offer; a call
  without one, two calls that differ, an alias, or a label that is not a non-blank string leave it null (unknown), and
  it never prints as `[object Object]`. An agent that timed out, could not
  start, ended without a result or ended in an error (`is_error`, or any subtype but success) prints `failed: true`
  with null `ms`, `tokens` and `turns` instead of 0, and a null `cost_usd` unless every call's cost was measured, so
  a failed attempt no longer reads as free and instant. A trial that cannot run at all (a refused route, bad input,
  a failed clone) prints the same `failed: true` line with null cost, time and tokens, and still exits 1. The ticket
  runner keeps those nulls as unknown.

- **Stored runs keep the failed-attempt mark (CMP-02).** A task in `POST /api/v1/runs` may say `failed: true` or
  `false`; Bench stores it (migration 0021, a nullable column) and returns it on the task, so
  `/api/v1/rankings?metric=tickets` counts `failed_attempts` for runs read back from the database instead of
  reporting null. A `failed: true` task with no score still counts, as a failed attempt and an unsolved trial. An
  explicit `failed: null` is refused (leave it out instead). The ticket CLI sends the mark when it publishes. A run
  without the mark still reads as not recorded.

- **Ticket trials measure cost and time honestly (CMP-02).** The ticket runner no longer writes 0 for a cost, time
  or token count the executor did not report: it stays null, so a crashed trial cannot make a model look free or
  fast, and the run's total and cost per solved are null over it. An attempt that threw, printed no result or says
  `failed: true` counts as not solved and as a failed attempt (`failed_attempts`); `route.ran` is the model the
  executor says actually ran, else null. The ticket table adds `latency.cold` (each ticket's first trial in each session; with `since`, none for a session
  that ran the ticket before the cutoff, counting only stored tasks the table counts as trials; on dated tickets `since` scores
  only the tickets added in that month, with each run's cost, time and tokens summed over them and its model evidence read from them alone: an entry that names no model clears no failure, and a run without
  an entry for each of them names no model) and
  `latency.warm` (the repeats), each with n, median, quartiles and IQR, which need three measured times.

- **The matchmaker for battles.** A battle no longer takes a random finished round and always puts its first entry on
  side A. Every pair of every candidate round is now scored by what the vote is worth — `p(1-p) × (wA + wB)`, where
  `p = 1 / (1 + 10^((rB - rA) / 400))` is the chance the board gives the first side and `w` the width of each
  model's interval — and the pair the board knows least about is the one asked. A model the board has never rated, or
  has fewer than 20 games for, counts as the board's widest interval at its median, so a new entrant is asked early
  without drowning the rest; two models of one family (openai, anthropic, google, deepseek, qwen, meta, mistral, xai,
  zhipu, moonshot) do not meet while another family is in the round; and the two sides are put in a random order, the
  order shown being the order recorded in `bench_battle_seen`, so the ratings can correct for the position. The
  candidates are read in two queries instead of one per round, and a private kind's clip payload is fetched only for
  the two entries that are shown.
- **Whole tickets, the gate (AL8).** A new kind, `codes.ticket`, scores a whole ticket — a goal and a typed check
  in `agent.goal@1`'s shape, with a token/turn/minute budget and a no-progress limit — over 3 to 5 trials per model
  and effort. A run is one trial; a task's score is 100 when the check exited 0 and 0 when it did not, and the
  check's test patch is applied only after the worker stops, so the merged pull request's own test grades the work.
  `GET /api/v1/rankings?benchmark=…&metric=tickets&effort=…` (also `pass_k`, `pass@k`) reports pass@1, pass^k (every
  one of k trials passed) and cost per solved by model and effort, with the per-ticket rows. The first suite
  (`fixtures/codes.ticket/openvibe-merged-2026-11.json`) holds twelve small tickets from merged OpenVibe pull
  requests across Bench, Codes, AI, Actor, Exchange, Report and Network; each goal is the change in words and each
  check is the pull request's own test. `scripts/ticket-suite.js` prints the plan and runs only with `--run`; the
  default models are `deepseek-flash` and `local`, and nothing is scheduled.
- **Provider fidelity (B5).** `GET /api/v1/fidelity` publishes, for every measured open-weight model offer, the
  score of the fixed public objective set (`fidelity-2026-11-09.v1`: ten objective items, a deterministic check each,
  no judge), with n, its 95% Wilson interval and the model it was compared on. `POST /api/v1/fidelity/plan` is the
  dry run: every call, the own-page price estimate and whether it fits the owner's daily cap. `POST
  /api/v1/fidelity/run` runs one bounded pass; every call goes through OpenVibe.AI's normal generate path, pinned to
  the exact offer, with a durable idempotency key per prompt and week. Off by default (`BENCH_FIDELITY=1`), daily
  capped, and a weekly due-based job when on. The objective set is public at `GET /api/v1/fidelity/objective-set`;
  answers are never stored, only which item passed.
- **The 18+ board (`chat.willing`).** A new adult kind and `GET /api/v1/boards/chat.willing`, marked `adult: true` on the board and every row. It reads OpenVibe.AI's measured refusal and hedge rates (n and Wilson intervals) on the published 60-prompt lawful adult set, plus the abliteration tax for each declared base/abliterated pair: the same objective set on both, with the score difference and its Newcombe interval. A non-willingness type on the adult kind is refused; when AI cannot answer, the board says the measurements are unavailable and invents no rows.
- **Every Eval Ever (B2).** Bench imports the public EEE datastore (`github.com/evaleval/every_eval_ever`,
  `evaleval/EEE_datastore`) as *external* results: the model (joined by Report's rule — maker prefix and a date or
  channel suffix dropped), the harness and its version, the task and its version, few-shot, the metric, the score,
  the source link and the licence. A record whose licence does not allow redistribution is dropped and counted.
  The rows live in `bench_eee_records` and are served by `GET /api/v1/external/records` with `external: true`; they
  never enter Bench's ratings, boards or medians. A weekly, resumable, bounded job (`BENCH_EEE_SYNC`) imports them.
  Bench's own public runs are exported as EEE `evaluation_run` records at `GET /api/v1/datasets/eee` (JSONL, paged;
  per-sample scores at `/api/v1/datasets/eee/runs/:id.samples.jsonl`).
- **Two more harnesses (B7).** HF lighteval and Stanford HELM results join Inspect AI, Harbor, the
  lm-evaluation-harness and promptfoo. Every import keeps the harness name and version, each task's version, the
  few-shot and the seed on the run.
- **The public pages moved to OpenVibe.Report's AI section (2026-11-08).** `/`, `/docs`, `/benchmarks`, `/models/*`, `/compare` and the other page routes answer `301` to `https://openvibe.report/ai` counterparts; the API, MCP, render origin, badges and embeds stay on bench.openvibe.services. New public reads feed Report: `GET /api/v1/runs`, `/api/v1/overview` (with every public model and its last run) and `/api/v1/models/:model/summary` (per-benchmark and per-task medians, cost, recent runs). `/api/v1/benchmarks` now carries each benchmark's runs and last run.
- **The Exchange arena (`chat.arena`).** A new kind, and a first-party API only OpenVibe.Exchange may call:
  `POST /api/v1/arena/rounds` builds a round from two answers the Exchange already has, and
  `POST /api/v1/arena/rounds/:id/votes` records the person's own `human_pairwise` judgement from
  `X-OV-Subject`. The service owns the round, so the person can vote on it; a second vote is 409 and the round
  is revealed. The arena's rounds skip a person's daily quota and have their own daily cap.
- **Task-category ratings.** A judgement now also updates the task's `task_class` category (code, writing, chat,
  reasoning, translation, analysis) beside `all` and the voter kind, and `GET /api/v1/boards/:kindId?category=…`
  reads it. A category board lists only the models that played in it.

## 0.1.0 — 2026-10-28

- OpenVibe.Bench v1: the shared AI benchmark and comparison engine (plan 2026-10-28 §4.12).
- Fifteen kinds seeded from code; pinned, reproducible rounds; blind pairwise judgements with one vote per person per round and no vote on your own round.
- Elo, pareto and cost boards; open dataset per kind without voter ids; private evals (free daily cap, no charging in v1).
- MCP endpoint (`POST /mcp`) and events outbox (`bench.round.finished`, `bench.judgement.recorded`, `bench.rating.changed`).
