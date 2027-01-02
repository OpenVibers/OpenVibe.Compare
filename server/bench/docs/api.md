# The Bench API

JSON under `/api/v1`. Errors are `application/problem+json` with a stable `code`. A person is the `bench_at`
session cookie or a Network user token as a Bearer; a service sends a client-credentials token with `bench.*`
capabilities. A session write must come from bench.openvibe.services itself.

## The registry (stage B1)

| Route | Who | What |
|---|---|---|
| `POST /api/v1/benchmarks` | a person, or `bench.benchmark.write` | Create a benchmark (a draft). |
| `PUT /api/v1/benchmarks/:id` | the same | Save a new draft. A body with `version` edits that version, and is refused (`409 bench.version_frozen`) once a run names it or a run of it was handed to openvibe.codes. |
| `POST /api/v1/benchmarks/:id/versions` | the same | Freeze the working copy into the next immutable version. |
| `POST /api/v1/benchmarks/:id/fork` | the same | Fork a benchmark; the fork records its parent. |
| `POST /api/v1/benchmarks/:id/share` | its owner | `{ visibility: "private" | "unlisted" | "public" }`. `unlisted` returns a new share token once; the old link stops. |
| `POST /api/v1/benchmarks/:id/run` | a signed-in person who may read it | Start it on openvibe.codes: `{ models, harnesses, repeat, confirm?, max_usd? }`. A top cost above $1, or an unknown one, answers `409 bench.confirm_cost` with `cost_estimate_usd` until `confirm: true`. `max_usd` (above 0, at most 1000) is a spending cap checked before anything starts: a top cost (tasks × models × harnesses × repeat × the per-task `limits.usd`) above it is `422 bench.run_over_cap`, a benchmark with no per-task dollar limit is `422 bench.run_cap_unbounded`, a bad value is `400 bench.run_cap_invalid`. Codes stops each task at its own limit; a task's last answer can go a little past it. Codes is handed the version that was checked (`<id>@<version>`), which is not edited in place from then on; a version changed between the check and the start is `409 bench.version_changed`. The same start sent again within a minute (same person, version, choices and cap) answers the first start instead of starting a second run. An `Idempotency-Key` header (1 to 200 visible ASCII characters; a bad one is `400 bench.idempotency_key_invalid`) makes a start sent again after its answer was lost answer the matrix Codes already started (`created: false`) instead of starting a second one. The retry is checked, costed and capped against the version the first start was, and handed to Codes as that version, also after a newer one was frozen. Codes keeps a start's key for a day: the same key sent 23 hours or more after its first start is `409 bench.idempotency_key_expired`, never a new run. The same key with other choices (version, models, harnesses, repeat or `max_usd`) is `409 bench.idempotency_conflict`. Even after a cancel the key answers that start, so use a new key for a new run. |
| `GET /api/v1/benchmarks?kind=&tag=&q=&mine=1` | anyone | The registry; `mine=1` adds the caller's own unlisted and private benchmarks. |
| `GET /api/v1/benchmarks/:id[@version]` | anyone who may read it | One benchmark and its definition. A private benchmark is a 404 except to its owner and the executor; a shared unlisted one needs its link. Holdout tasks are withheld unless the caller holds `bench.run.publish` or owns the benchmark. |

The documents are the published contracts, from `openvibe-contracts`: `bench.benchmark@1` for a benchmark
version, `bench.run@1` for a run. Every contract document is checked against them before it is stored. `private`
is Bench's own stricter form of unlisted: the contract document is frozen as `unlisted`, and the benchmark row's
visibility is what every access check reads.

### Your own prompts

`POST /benchmarks/new` on the site (or the API above) makes a benchmark from 5 to 50 pasted prompts: one per line,
or CSV with an optional expected answer. The default kind is `text.answer`; any existing kind may be chosen. It is
private by default, exports and deletes with the account, and its runs go through the existing openvibe.codes launcher
(the same estimate and confirmation).

The open data: `GET /api/v1/datasets/benchmarks.jsonl` carries every public benchmark, its visible tasks and every
run under it, with no person id. Nothing private or unlisted is ever read there.

## The results

| Route | Who | What |
|---|---|---|
| `POST /api/v1/runs` | a person, or `bench.run.publish` | Publish a run. A service token with `bench.run.publish` makes a **verified** run; a person's token makes a **submitted** one, badged and out of the default rankings. |
| `GET /api/v1/runs/:id` | anyone | One run with its per-task results. `run.document` is the published `bench.run@1` document. For the person who started it on openvibe.codes with `max_usd`, the answer also has `spending`: `{ max_usd, run_cost_usd, spent_usd, runs_reported, runs_expected, runs_cost_unknown }` over the verified runs Codes published under that start's session (`spent_usd` leaves out runs that reported no cost, counted in `runs_cost_unknown`), and is `private, no-store`. `/runs/:id` shows them the same; anyone else gets its 301 to Compare's `/ai`. |
| `GET /api/v1/compare?runs=a,b,c` | anyone | Up to four runs side by side, per task. |
| `GET /api/v1/rankings?benchmark=&metric=score\|value\|speed\|consistency\|tickets&harness=&since=&effort=` | anyone | The rankings for a benchmark. Verified runs only, unless `include_submitted=true`. `metric=tickets` (also `pass_k`, `pass@k`) is the AL8 gate: pass@1, pass^k and cost per solved by model and effort (`effort` filters one). |
| `GET /api/v1/percentile?benchmark=&model=&score=` | anyone | Where a score sits among that model's runs. |

## Whole tickets (AL8, the gate)

`codes.ticket` scores a whole ticket: a goal and its check, run over 3 to 5 trials on each model and effort. A run
is one trial; each task is one ticket, and its score is 100 when the check passed and 0 when it did not. The
results API answers the gate's table:

```
GET /api/v1/rankings?benchmark=bmk_…@1&metric=tickets&effort=high
{
  "rankings": {
    "metric": "tickets",
    "entries": [{
      "model": "deepseek-flash", "effort": "high", "k": 3, "trials": 3, "task_trials": 9, "tickets": 3,
      "pass_at_1": 0.888889,        // share of all (ticket, trial) pairs that passed
      "pass_at_k": 0.666667,        // share of tickets whose every one of k trials passed
      "cost_usd": 0.31, "solved": 3,
      "cost_per_solved": 0.103333,  // every trial's cost ÷ the tickets solved at least once
      "insufficient_trials": false,
      "ran_models": [{ "model": "deepseek-ai/deepseek-flash", "runs": 3 }], // what the runs say actually answered
      "ran_n": 3,                   // how many runs said; a run that did not is never counted as the requested model
      "failed_attempts": 1,         // attempts that crashed or gave no result; null when no task records the mark
      "failed_n": 9,                // tries that carry the mark (true or false); below task_trials, the count is partial
      "latency": {                  // ms per task trial: a ticket's first trial in each session is cold, the rest warm
        "cold": { "n": 3, "unmeasured": 0, "median": 9000, "q1": 8500, "q3": 10500, "iqr": 2000 },
        "warm": { "n": 6, "unmeasured": 0, "median": 1250, "q1": 1125, "q3": 1375, "iqr": 250 }
      },
      "per_ticket": [{ "task_id": "…", "trials": 3, "passes": 3, "pass_at_1": 1, "pass_at_k": true, "cost_usd": 0.1 }]
    }]
  }
}
```

A group with fewer than three trials sets `insufficient_trials: true`; it is not a gate result. A cost, time or
token count the executor did not report is null, never 0, so a total or cost per solved over it is null too; a
median and IQR need three measured times. With `since`, a session that ran a ticket before the cutoff has no cold
trial of it in the window: its kept trials of that ticket are warm; only a stored task the table counts as a trial (a
score, or `failed: true`) started it. On a suite whose tickets carry `added_on`, `since` is a monthly set as for the
other metrics (`since.basis: "tasks"`): only the tickets added in or after that month are scored, and each run's cost,
time and tokens are its sums over them, and its
`models_verified` and `ran` are read from those tickets' `route.task_models` alone: a ticket counts as verified only
when its entry says `verified` and names the model, and a run with no entry for one of them keeps its own
`models_verified` but names no model in `ran_models`. The runner records the model the executor says actually ran as
`route.ran` (null when it does not say, or when the tickets answered with different models) and each ticket's model in
`route.task_models`. The table counts each row's runs under each model that answered them in `ran_models` (most runs
first; a run whose tickets answered with two models counts under both) and how many runs said in `ran_n`: `route.ran`,
else the tickets' models when every ticket named one. Runs stored before the fields, or that did not say, are left
out, not read as the requested model. The runner counts attempts that crashed or gave no result as failed, not solved. The suite file
(`bench.codes-ticket-suite@1`) and the runner are in `fixtures/codes.ticket/` and `scripts/ticket-suite.js`. A suite
runs only when a person passes `--run`; the default models are `deepseek-flash` and `local`, and nothing is
scheduled. Every model but `local` needs `OPENVIBE_EXCHANGE_KEY` (an OpenVibe Exchange key): with `DEEPSEEK_API_KEY`
alone the Codes harness goes straight to api.deepseek.com, which sends no receipt, so the suite and the executor refuse
it before a benchmark is made or a trial runs. A direct `DEEPSEEK_BASE_URL` at OpenVibe's own address (OpenVibe.AI) sends
receipts and runs; a harness that cannot say where the agent goes, or fails while saying, is refused.

The CLI report keeps its current-run measurements in `session_table`, even if `table` is replaced by the published aggregate.

The gate (`--gate-min-pass1`, `--gate-min-passk`, `--gate-max-cost`) adds a minimum-sample warning to each verdict:
`sample: { enough, warnings }`, and `enough_data` for the whole gate in the `--out` report. A row is not enough data
when it has a failed attempt (its cost and time are unknown) or fewer than three measured cold or warm times (no
median to compare); a row without the time split says its times were not recorded. An unknown failure count is not
zero: a row whose `failed_attempts` is null says `failed attempts not recorded`, and one whose `failed_n` is below
`task_trials` says on how many tries the mark was recorded. The CLI prints the warnings on the row's line and
`gate sample: NOT ENOUGH DATA` before the overall line. The warning never turns a verdict into a pass or a fail.
Compare's whole-ticket table runs the same check on these rows and marks such a row `not enough data`.

Each task in `POST /api/v1/runs` may carry `failed`: `true` when the attempt crashed, timed out or gave no result,
`false` when it finished. Bench stores the mark with the task and returns it on the task when the run is read back;
it is not part of the `bench.run` document. Any other value is refused, `null` included (leave the field out when
the attempt's outcome was not recorded), and so is `failed: true` with a score above 0. `failed_attempts` counts the
marked tasks of the stored runs; a `failed: true` task counts even when its score is null, as a failed attempt and a
trial that did not solve the ticket. Tasks published without the mark (older runs, imports) are not counted either
way, and when none has it the count is null. `scripts/ticket-suite.js --publish`
sends the mark for every task.

## Voting without signing in

A person who has not signed in may still judge a pairwise round (`human_pairwise` kinds only). There are two ways in,
and both are capped.

**On Bench's own pages.** `/showcase/round/:id` (and `POST /api/v1/showcase/rounds/:id/vote`) hands the visitor a
random opaque id in a signed, httpOnly cookie (`bench_anon`). The id says nothing about the visitor, and the cookie
is signed with a server secret, so a client cannot mint a new voter id at will. Bench never stores the address: the
per-address cap counts a hash of it, salted per day, so two days of addresses cannot be linked.

**Relayed by a first-party service.** A service that may relay sends its own service token (with
`bench.judgement.cast`) and the header `X-OV-Voter: anon:<opaque id it derived from its own cookie>`. Only a service
on the allow-list may relay: `BENCH_ANON_RELAY_SERVICES` (default `design`). The relay's own daily total is capped
apart from the per-voter cap.

| Route | Who | What |
|---|---|---|
| `GET /api/v1/judgements/next?kind=` | a person, an anonymous voter (cookie), or a relaying service (`X-OV-Voter`) | The next ready round of that kind the caller has not judged and did not start, blind, with two entries a rating counts (two named models, not one model twice); a round without such a pair is skipped. A signed-in person keeps the old answer (`200` with `pair: null` when there is nothing); an anonymous voter gets `204` when there is nothing to judge. |
| `POST /api/v1/rounds/:id/judgements` | a person, a service with `bench.judgement.cast`, or a relaying service with `X-OV-Voter` | The vote. A relayed vote is a `human_pairwise` vote of the anonymous voter the header names. |
| `POST /api/v1/showcase/rounds/:id/vote` | a person, or an anonymous voter (the cookie) | The vote from Bench's own page, on the pair `GET /api/v1/showcase/rounds/:id` shows (the first two entries a rating counts). `a` and `b` name the entry ids the voter saw; a vote on any other pair is `409 bench.pair_changed`. |
| `GET /api/v1/boards/:kindId?voters=people\|anon` | anyone | The board of the signed-in votes alone, or of the anonymous votes alone. Every board says how many votes of each kind of voter it holds (`voters`). |

What is stored is never the opaque id: the judgement carries `voter_kind` `anon` and the hash of the id, in the same
column a person's id would use. One vote per voter per round, and a creator never judges their own round, follow from
that. The open dataset never carries a voter id.

Every cap answers the same way: `429` with the code `bench.limit_anon` and the detail "Sign in to keep voting today".

| Cap | Environment variable | Default |
|---|---|---|
| One anonymous voter, per day | `BENCH_ANON_VOTER_PER_DAY` | 30 |
| One address (a salted hash of it, salted per day), per day | `BENCH_ANON_IP_PER_DAY` | 60 |
| One relaying service, per day | `BENCH_ANON_RELAY_PER_DAY` | 3000 |
| Every anonymous vote on the site, per day | `BENCH_ANON_GLOBAL_PER_DAY` | 20000 |
| The services that may relay | `BENCH_ANON_RELAY_SERVICES` | `design` |
| Signed-out voting on or off | `BENCH_ANON_ENABLED` | on |
| The secret the cookie is signed with | `BENCH_ANON_SECRET` | the OAuth client secret |

## The daily rounds

Bench makes one round per design kind per day, at one fixed UTC hour, on its own budget. It is off until the owner
turns it on (`BENCH_DAILY_ROUNDS`), and it never starts under the drill. The prompts come from a curated list of
about twenty per kind (`server/bench/daily-prompts.js`), and the two models of every round come from the pool the
ordinary rounds use. A kind whose share of the day's budget is gone is skipped, and what the day spent is written
down in `bench_daily_rounds`.

| Setting | Environment variable | Default |
|---|---|---|
| The job on or off | `BENCH_DAILY_ROUNDS` | off |
| The job under the drill (the tests) | `BENCH_DAILY_ROUNDS_IN_DRILL` | off |
| The UTC hour of the day | `BENCH_DAILY_ROUNDS_HOUR_UTC` | 8 |
| What the day's rounds may cost | `BENCH_DAILY_BUDGET_USD` | 1.00 |
| What one round is assumed to cost | `BENCH_DAILY_ROUND_ESTIMATE_USD` | 0.05 |

## The forty showcase tasks

Bench seeds forty public showcase tasks at boot, four or five in each of the nine showcase kinds
(`server/bench/seed-tasks.js`). Seeding adds a missing prompt and leaves the rest alone, one seeder at a time; it
makes no round and spends nothing. Only the seeder's own rows count: another account's task with the same prompt, or
its benchmark with the same title, does not stop the public one. A showcase benchmark that is already frozen keeps its
version. A private kind's round (live.clip) is never a showcase pair: `/api/v1/showcase/rounds/:id` and its vote
answer `404` for it.

`GET /api/v1/showcase/tasks` (anyone) lists the forty with how near each is to a side-by-side vote: `pairs` (finished
rounds with two good outputs from two different named models, not daily rounds: the pairs list's own rule; a round of one
model twice is neither counted nor linked), their `votes` and the `newest_round_id`.
`in_bench: false` means Bench has no public task with that prompt. That is not the same as a task with no pairs.
The totals per kind come in `kinds`; a failed read answers `500`, never an empty list.
Compare draws this list at `/ai/tasks`, where `/showcase` and `/gallery` now go; each task with a pair links to
`/showcase/round/<newest_round_id>`, the vote page, which is not redirected.

## live.clip: OpenVibe.Live's AI clip picks

`live.clip` is a **private** kind: Live submits the clips its picker made (or chose not to make) and Bench compares
them blind, against another policy's pick for the same recording. Bench never makes clips itself, and the kind never
appears in the public kind list, a board, the gallery, the open dataset or the vote dump.

Only Live's service token submits to it (`service:live`), and only for the recordings that token is granted.

| Route | Who | What |
|---|---|---|
| `POST /api/v1/kinds/live.clip/tasks` | Live's service token | A task for one recording. It is never public. |
| `POST /api/v1/tasks/:id/rounds` | Live's service token | The round. It spends no AI and takes none of the site's daily round budget. |
| `POST /api/v1/rounds/:id/entries` | Live's service token | One clip, or one abstention. |
| `GET /api/v1/kinds/live.clip/policies` | Live's service token | What each picker did: entries, abstentions, cost, wins, ties, losses, both-bad votes and the accept rate. |

An entry's payload is typed, and only the typed fields are kept:

```json
{
  "source":   { "recording_id": "vod_5021", "start_ms": 60000, "end_ms": 90000, "language": "ja", "genre": "irl" },
  "playback": { "url": "https://openvibe.media/c/1234?exp=…&sig=…", "expires_at": "2026-11-03T12:00:00.000Z" },
  "policy":   { "selector": "auto-clip", "version": "2026-11-02", "models": ["qwen3-vl-4b"] },
  "title":    "The cat walks onto the keyboard",
  "cost_usd": 0.002
}
```

`end_ms` must be after `start_ms`, the clip 5 to 180 seconds long, `playback.url` an `https` address and
`playback.expires_at` a time still to come. The `policy` is pinned on the entry when it is stored and is never
rewritten. An **abstention** is a valid entry — the picker saw nothing worth clipping — and carries no `playback`, a
`reason` instead, and `abstained: true`.

**Which recordings a service may submit for.** The grant is the service token's `ns` claim, the same namespace list
OpenVibe.Media reads: the namespace of a recording is `rec:<recording_id>`. A token holding `ns: ["rec:vod_*"]` may
submit for the recordings whose id starts with `vod_`; `rec:*` (or `*`) is every recording. A token that names no
namespace is authorised for **none**: the check fails closed, so an entry for a recording the submitter was never
granted is refused with `bench.clip_source_denied` and nothing is stored.

**The playback is for a voter only.** It is never in a round read, only in the pair a voter is given
(`GET /api/v1/judgements/next?kind=live.clip`, the MCP `bench.next_pair` tool) and on the battle page, and never once
`expires_at` has passed: an expired clip is shown as expired and its link is not served.

**The pair is blind until the vote.** Each side of a voter's pair is only `{ abstained, playback }` (or
`playback_expired: true`): no policy, models, title, recording, start or end, and no abstention reason, since any of
them says which picker chose it. The names open after the vote: on `/battle/revealed/:id` (a `403` until that person
has voted) and in the round read of a person who judged the round. A clip round is never in the gallery
(`/api/v1/gallery`, even with `?kind=live.clip`), the showcase (its list, its round read and its vote, by id too),
the pick or a model's summary (`/api/v1/models/:model`), and a clip battle has no embed and no share card.

## Model-variant evidence (P6)

P6 records measured throughput, TTFT and cold-start evidence per **exact model id**, grouped into variant families.
It is Bench's evaluation evidence for a placement: Bench still never runs inference, and nothing here starts a run.
The whole surface is behind `BENCH_VARIANT_EVIDENCE` and is **off** by default; with the flag off these routes do not
exist (a 404 with `route.not_found`).

An exact id is the D3 form `<org>/<model>[:<quant>]@<revision>`, and the quant and the revision are optional:

```
qwen/qwen3-9b-abliterated:q4_k_m@3f2a1c9
qwen/qwen3-9b-abliterated:q4_k_m
qwen/qwen3-9b-abliterated@main
qwen/qwen3-9b-abliterated
```

The **family** is `<org>/<model>`, so the four ids above are one family with two quants and two revisions.

| Route | Who | What |
|---|---|---|
| `GET /api/v1/variant-families` | anyone | Every family: its exact ids (variants), quants, revisions and sample counts. |
| `GET /api/v1/variant-families/:family` | anyone | One family; `:family` is URL-encoded (`qwen%2Fqwen3-9b-abliterated`). |
| `GET /api/v1/variant-evidence` | anyone | Every exact id's evidence; `?family=` filters one family. |
| `GET /api/v1/variant-evidence/:exactId` | anyone | One exact id; `:exactId` is URL-encoded. |
| `POST /api/v1/variant-evidence` | a service token | Record one observation from a pinned round or an authenticated run. |

A write is accepted only from a service token, never from a person, an anonymous caller or a model's own agent:

- **A pinned round** (`source.kind: "round"`, `source.id: "brd_…"`) needs `bench.entry.create`. The round must be
  `finished` and carry its receipt; a queued or failed round is refused.
- **A run** (`source.kind: "run"`) needs `bench.run.publish`. A Bench run (`brn_…`) must be `verified`; a Run job
  (`job_…`) or AI run (`run_…`) is recorded as an authenticated run. A submitted run is refused.
- A token whose identity names the model (for example `agent:qwen/qwen3-9b-abliterated`) is refused with
  `bench.self_rating`: a model never rates itself.

```json
{
  "exact_id": "qwen/qwen3-9b-abliterated:q4_k_m@3f2a1c9",
  "source": { "kind": "round", "id": "brd_0123456789ABCDEFGHJKMNPQRS" },
  "measured_at": "2026-11-04T10:00:00.000Z",
  "sample_count": 120,
  "success_count": 118,
  "timeout_count": 2,
  "ttft_p50_ms": 210,
  "ttft_p95_ms": 480,
  "prefill_tokens_per_s": 1420,
  "decode_tokens_per_s": 86.5,
  "cold_start_ms": 5300
}
```

A rate may be sent instead of its count (`success_rate`, `timeout_rate`, each 0 to 1); it is converted with the
sample count. `sample_count` is required. Every other number is optional, and a missing one stays `null` — it is never
guessed or filled in from the family or another revision.

The read returns the observations and their totals. The newest observation's metrics are also on the variant for
convenience, and `observations` keeps each source's own numbers:

```json
{
  "evidence": {
    "exact_id": "qwen/qwen3-9b-abliterated:q4_k_m@3f2a1c9",
    "family": "qwen/qwen3-9b-abliterated",
    "quant": "q4_k_m",
    "revision": "3f2a1c9",
    "sample_count": 120,
    "success_rate": 0.983333,
    "timeout_rate": 0.016667,
    "confidence": {
      "level": "high",
      "sparse": false,
      "samples": 120,
      "minimum_samples": 10,
      "success_rate": { "estimate": 0.983333, "lower": 0.9412, "upper": 0.9965 }
    },
    "metrics": { "ttft_p50_ms": 210, "ttft_p95_ms": 480, "decode_tokens_per_s": 86.5 },
    "ttft_p50_ms": 210,
    "ttft_p95_ms": 480,
    "provenance": { "kind": "round", "id": "brd_…", "receipt": "…" },
    "observations": [ { "sample_count": 120, "metrics": { "…": "…" }, "provenance": { "…": "…" } } ]
  }
}
```

`confidence.level` is `sparse` under 10 samples, `low` from 10, `moderate` from 30 and `high` from 100;
`sparse: true` is always explicit. The success and timeout intervals are Wilson bounds. A rate across several
observations is returned only when every observation counts that outcome; a missing count is not a zero.

**Private sets stay private.** The evidence table has no prompt, output, payload or transcript column, the write
ignores any such fields, and the read routes never join a task, benchmark or entry. The only text in a row is an
exact id, a family, and the id of the round or run that produced it.

## The boards: ranks, categories, the Index and the holdout

`GET /api/v1/boards/:kindId?type=elo` returns the fit, not just the Elo updates: each row carries `elo`, its
`ci_lower`/`ci_upper` rating interval, and `rank`/`rank_lo`/`rank_hi` — the 95% rank interval from the same bootstrap.
The board also carries:

| Field | What it holds |
|---|---|
| `categories` | One board per task category with at least 30 games: `{ category, games, rows }`, each row fitted the same way. A category below the floor is left out. `?category=<slug>` answers for one category alone. |
| `index` | The OpenVibe Index per model: `{ weights, rating_anchor, benchmark_count, benchmarks[], rows[] }`. Each row is `{ subject, index, n_components, weight_sum, components[] }`; `index` is null when fewer than two components exist. |
| `holdout` | `{ available, held_out_tasks, rows[] }`; each row is `{ subject, public_n, public_score, holdout_n, holdout_score, gap }`, with a null gap when either side has no scores. |

The open dataset (`/api/v1/datasets/:kindId.jsonl`) also emits `type: "category"`, `type: "index"` and
`type: "holdout"` lines, and its rating lines carry the rank interval. The formulas, the 0.5/0.5 weights and the
30-game floor are in [index.md](index.md).

## Provider fidelity (stage B5)

| Route | Who | What |
|---|---|---|
| `GET /api/v1/fidelity` | anyone | The latest measurement of every offer: `score` (pass rate), `n`, `interval` (95% Wilson), `compared_to`, `measured_at`, `prompt_set`. Cached 60 seconds. |
| `GET /api/v1/fidelity/objective-set` | anyone | The fixed public set (`fidelity-2026-11-09.v1`): every prompt and the deterministic check it is graded by. |
| `POST /api/v1/fidelity/plan` | operator token | The dry run: each offer, its calls, the own-page price estimate and whether it fits the daily cap. Spends nothing. |
| `POST /api/v1/fidelity/run` | operator token | One bounded pass. Refused with `fidelity.disabled` until `BENCH_FIDELITY=1`; capped by `BENCH_FIDELITY_DAILY_CAP_USD` and `BENCH_FIDELITY_MAX_CALLS`. |
| `GET /api/v1/fidelity/status` | operator token | Whether the switch is on and the last pass's state. |

The measurement asks every enabled provider of an open-weight model the same ten objective items, answers only, and
grades each answer with a published exact/JSON/regex check. A provider that quantizes, truncates the context or
serves another checkpoint answers fewer correctly; that is the number beside its price. A caller never sees a rank
or a winner. Scores travel to OpenVibe.AI with `GET /api/v1/exchange/market` / `catalog` as each offer's `fidelity`
field (null when unmeasured). The dry run and the cap are the owner's switch: fidelity is off by default.

## The older API

Bench also serves kinds, tasks, rounds, entries, judgements, the boards, the models, the open dataset and the private
evals. Those are the round-based engine; the registry above is the versioned, forkable set the platform grows on.
See `/docs` on the site for the live list.

### A private eval's spending cap

`POST /api/v1/evals/:id/run` takes an optional `max_usd` (above 0, at most 1000): the most the run may spend. Money is
kept in whole nano-dollars (the unit OpenVibe.AI settles in), so a cap, a remainder and a spend are exact.

- **Before every task**, the first included, the run works out the task's ceiling: the pinned offer's published price
  per million tokens in AI's market feed times an upper bound of its tokens (one per UTF-8 byte of the system prompt
  and the task, plus 64 for the template, and the kind's `max_tokens` out). The task starts only while what the run
  spent plus that ceiling stays within the cap; otherwise it is `skipped: "spending_cap"` and the next, smaller task
  may still fit. An offer with no published price (or none pinned) is not started under a cap: `"price_unknown"`.
- **The hold is durable.** The ceiling is written down as the run's `held_usd` before the call is made; each call
  carries the idempotency key `<run id>_<task index>`. A worker that stops or dies leaves the run under a lease; the
  next worker resumes it, sends a task that was in flight under the same key (AI replays it: one charge) and never
  repeats a finished task. A task in flight with no ceiling (written down before the run had a cap) or in a run that
  must stop now (the allowance gone) is admitted like a new task first; when it may not start it is not resent and
  its first send's cost is `unknown` (`not_resent`). A worker that lost its lease can no longer write.
- **Receipts are typed.** A task's `cost` is `known` (one well-formed amount; a true 0 is a known 0; a failed call
  counts the cost it reports; a request AI refused with a 4xx costs a known 0) or `unknown` with a `cost_reason`
  (`not_reported`, `malformed`, `ambiguous` when two cost fields disagree, `no_answer` when the answer was lost,
  `resend_refused` when a task resent after a restart is refused, `not_resent` when it was not resent: its first send
  may have run). An
  unknown cost ends a capped run (`"cost_unknown"`), and a task that cost more than its ceiling ends it too
  (`"ceiling_exceeded"`). While any cost is unknown the run's `spent_usd` is `null`, never the smaller known part.
- **Late receipts** are read again from AI without starting anything; once AI has a final, well-formed cost it is
  added to the run's spend exactly once (`reconciled: "late_receipt"`), and a final run with no usable cost stays
  unknown (`"final_unknown"`). The run read least recently goes first, so one AI cannot answer for never holds up
  another. A run from before the spending cap (no `charge_day`) has `spent_usd: null` and `cost: "unknown"`: its spend
  was not recorded.
- **Retries.** An `Idempotency-Key` header (MCP: `idempotency_key`) makes a retried start return the run it started
  (`Idempotent-Replayed: true`); another request under the same key is `409 bench.idempotency_conflict`. The cap and
  the key are checked before anything is created, so a refused MCP call leaves no eval behind.

`BENCH_EVAL_FREE_USD_PER_DAY` is a person's free private evals per UTC day, in dollars; `0`, the default, is off. Set,
every run is capped at what is left of it and a run is refused with `429 bench.eval_spend_limit` once it is gone. A
run counts against the day it was admitted on (`charge_day`), past midnight too: an open run holds its whole cap, a
finished one what it spent, or its cap while a cost is unknown. A run admitted while the allowance was off and claimed
or resumed after it was turned on is capped at what is left then (what it spent already counts); a run admitted under
the allowance keeps its cap if it is turned off. A run the release before this one left running is not taken over.
Nothing is charged past it: paid private evals wait for the owner's prices. Public voting is untouched and stays free.
The owner's account export carries their eval runs with what each may spend, spent and held.
