# Performance

How fast the memory tools are expected to be, how recall quality is measured,
and the rules a change has to meet before it may claim to be faster or better.
Every number here is produced on the developer's machine from committed,
seeded inputs; nothing reads a real memory directory.

## Latency targets

Measured on a warm MCP process (the key already derived, the namespace already
read once), in local mode, at the namespace entry cap of 2,000 entries:

| tool | target |
|---|---|
| `memory_recall` | p50 ≤ 50 ms, p95 ≤ 200 ms |
| `memory_get`, `memory_list` | p50 ≤ 10 ms at any size under the cap |
| MCP `initialize` (Node bundle) | ≤ 150 ms |

On 2026-11-25, a local comparison against main at `335e1aa` used the same
2,000-entry synthetic store, Bun 1.3.11 and 40 warm calls per operation. Times
include the tool implementation, encrypted client and filesystem handler.
The first recall ran once per revision in a fresh process after initialization.

| Operation | Main | Fast-read integration |
|---|---:|---:|
| Warm recall p50 / p95 | 131 / 143 ms | 5.7 / 7.0 ms |
| Warm single-entry get p50 / p95 | 105 / 122 ms | 0.49 / 0.62 ms |
| First recall | 179 ms | 186 ms |

With the same number of notes split evenly between two namespaces on a
loopback HTTP server, 40 warm recalls fetched 80 manifests and zero note
bodies. After a second client edited one note, the next recall fetched two
manifests and one body. Warm p50 / p95 was 5.7 / 6.7 ms with a median health
request of 0.065 ms. A hosted store needs its own network and object-store
measurements.

If a write advances the manifest during a bulk read, the server reconciles
every requested key with the version in the response header. If the delta
client detects that its manifest and fetched bodies describe different
snapshots, it takes one full read before publishing the result to memory
or the offline mirror. The work budgets above apply to stable snapshots.

## Measuring

Every tool result carries its stage timings in the MCP result's `_meta`, under
the key `com.twigpine.openrecall/timings`. A host can read them; a model never
sees them, so measuring costs no context. The stages:

| field | what it covers |
|---|---|
| `fetch` | the client call: transport plus, for a pull, the JSON parse |
| `decrypt` | the AES-GCM pass over every entry the call decrypted |
| `rank` | tokenizing and scoring the corpus (recall), or matching (search) |
| `format` | region selection and output budgeting (recall) |
| `total` | wall time of the whole call |
| `entries`, `bytes` | entries read or scored, and response bytes fetched |

For a recall across parallel namespaces, `fetch` and `decrypt` report the
stages of the longest pull. The entry and byte counts include all scopes.
A single-entry get measures the response bytes and client-side decryption.

With `OPENRECALL_TIMINGS=1` in the MCP server's environment, the same numbers
are also appended to the tool text as a `[timings …]` trailer, for a human
reading a transcript, and written as one JSON line on stderr per call, for the
launcher's log. The stderr line is an allowlisted shape (`TIMING_FIELDS` in
`src/log.ts`): tool name, durations and counts. It carries no namespace, key,
query or content, because it is produced on the client side of the crypto,
where all of those are plaintext.

`openrecall status --timings` runs one cold and eleven warm recalls with a
generic probe against the pinned namespace and prints a per-stage table with
the cold value, the warm median and the warm 95th percentile, followed by the
SLO verdict. The verdict is `PASS` or `FAIL` when every warm sample contains at
least 2,000 entries. Otherwise it reports the smallest measured workload. The recall text itself
is never printed.

## Recall quality harness

`memory_recall` ranks locally with the BM25F ranker in `src/mcp/relevance.ts`,
over an in-process index per namespace that is brought up to date from each
pull's entry fingerprints, so an unchanged entry is never re-tokenized. The
harness in `tests/bench/` is the yardstick a ranker change is judged by; it
calls the ranker as a pure function, which builds a transient index per
query, so its `ms/q` column is the cold cost (tokenize plus score), not the
warm one. The row name `tfidf` is kept for the baseline's sake: it is the
product ranker, whatever it is called.

**What it measures.** `tests/bench/recall-fixture.ts` generates, from a seed, a
corpus of 2,000 (or 10,000) notes in the shape the memory guide prescribes:
160 one-fact notes under `user/`, `feedback/`, `project/` and `reference/`, a
quarter of them as update pairs (an older dated note and a newer note with a
different value), a tenth of the corpus as long notes that repeat a fact's
topic words without holding the fact, the rest short generic notes, and a
`MEMORY.md` index. It generates 205 questions: `lexical` ones that share at
least two content terms with their gold note, `paraphrase` ones that share at
most one, `update` ones whose gold has a superseded sibling, and
`unanswerable` ones that name a topic no note covers using words every note
uses. Three systems answer them with one signature: `tfidf` (the product
ranker, called as a pure function), `substring` (a per-term grep, ties by key,
sees the index as `memory_search` does) and `full` (every entry, the cost
ceiling). The same seed yields the same questions at both sizes, so the
10,000-entry run is the same questions in a bigger haystack.

**How to read the table.** `bun run bench:recall` prints one row per system:

| column | meaning | better |
|---|---|---|
| R@1, R@5, R@10 | share of answerable questions whose gold is in the first 1, 5, 10 results | higher |
| MRR | mean of 1/rank of the gold within the first 10 | higher |
| nDCG@10 | mean of 1/log2(rank+1) of the gold within the first 10 | higher |
| stale | share of update questions where the superseded note ranks above the gold | lower |
| absP | of the questions the system returned nothing for, the share that were unanswerable (`n/a` when it never abstained) | higher |
| absR | of the unanswerable questions, the share the system returned nothing for | higher |
| false | share of all questions answered with something whose first result is not the gold | lower |
| bytes/q | mean plaintext bytes returned per query | cost |
| ms/q | mean wall time per query on this machine | informational |

Measured at commit `ebac262` (seed 1, 2,000 entries, M4 Pro):

```
system        R@1     R@5    R@10     MRR  nDCG@10   stale  absP    absR   false  bytes/q  ms/q
tfidf      0.3778  0.6278  0.6833  0.4930   0.5397  0.4000   n/a  0.0000  0.6683     9798  25.6
substring  0.0389  0.6056  0.6667  0.2934   0.3869  0.5000   n/a  0.0000  0.9659   200115   1.4
full       0.0000  0.0111  0.0167  0.0050   0.0077  0.0250   n/a  0.0000  1.0000   984323   0.0
```

At 10,000 entries the same questions dropped to R@1 0.26 and R@10 0.58 for
that ranker at ~130 ms per query: more notes about a topic bury the short
note that answers it, which is the failure the fixture is built to reproduce.
Neither that ranker nor grep ever abstained; every unanswerable question got
an answer.

Measured with the BM25F ranker and the relevance floor fitted in
`src/mcp/relevance.ts` (same seed, corpus and questions):

```
system        R@1     R@5    R@10     MRR  nDCG@10   stale    absP    absR   false  bytes/q  ms/q
tfidf      0.4389  0.6167  0.6389  0.5234   0.5524  0.5250  0.1702  0.3200  0.3854     6700  24.9
```

Length normalization is what moved R@1 and MRR: a one-fact note now beats a
long note that repeats its topic words. The floor is what moved abstention
and the false-answer rate: 8 of the 25 unanswerable questions come back
empty, where none did. It also costs R@10: 12 paraphrase questions whose gold
sat inside a ten-way tie on one shared word (a person's name) are now
withheld, because that is the same lexical shape as an unanswerable question
and no floor tells them apart. `stale` moved the wrong way for a reason the
fixture makes visible: the newer note of each update pair carries an extra
"replaces the earlier note" sentence, and a length-normalizing ranker prefers
the shorter, older one; both rankers are recency-blind, and the tiebreak on
`updatedAt` that fixes this is a later change.

**The preregistered rule.** `tests/bench/recall-baseline.json` holds the
numbers the committed ranker produces for the committed seed and corpus
digest and ordered question digest, with `minEffect: 0.02`.

- A change may claim an improvement only when a metric moves by at least
  `minEffect` in the better direction.
- A change may not move any quality metric the wrong way by `minEffect` or
  more. `tests/recall-bench.test.ts` enforces this for `tfidf` and blocks
  `bun run verify` when it fails. It also requires `tfidf` to beat
  `substring` on MRR.
- The baseline is updated only by `bun run bench:recall --update-baseline`,
  committed in a reviewed diff next to the change that justifies the new
  numbers. A fixture change bumps `GENERATOR_VERSION` and regenerates both the
  baseline and `recall-questions.jsonl` (`--write-questions`) in the same
  diff. CI checks the generator version and both digests.

Per-question weight is about 0.005 on the answerable metrics and 0.04 on the
unanswerable ones, so `minEffect` is roughly four lexical questions or half an
unanswerable one. The harness is deterministic, so a number that moved is a
ranker that moved.

The CLI times each system with independent preparation state in forward and
reverse order. It prints both raw samples and their mean.

**Budget.** The blocking test runs the 2,000-entry corpus only, scored once at
collection time: about six seconds on an M4 Pro, nearly all of it the ranker
at ~26 ms per query over 205 questions. The 10,000-entry corpus belongs to the
script (`--size 10000`, about thirty seconds) and is never run in `bun test`.
If the blocking test ever exceeds eight seconds on the development machine,
the fallback is a deterministic every-other subset of the questions in the
test with the full set in the script, not a smaller corpus.

## Claiming a latency improvement

A performance change states its numbers in the PR body, from `status
--timings` or from the benchmark scripts, before and after, on the same machine
and the same store. Timings are single-machine medians and are compared only
against the same machine's baseline.

## Release scorecard

The paired evaluator runs two npm archives over MCP stdio under Node. One evaluator
generates both inputs and scores both responses. The primary pilot measure counts
how often the first five visible results supply every required fact under the
4,000-character cap. Each fact has an allowed source key in a frozen synthetic
project snapshot. A second project contains conflicting values under the same key.
Empty results and errors stay in the denominator. For an incomplete response the
reader fetches visible keys in rank order until it has the evidence or exhausts
the list. The report counts those reads and their elapsed tool time.

The scorecard also reports first and top-five key retrieval for all 205 existing
diagnostic queries, stale-above-current within the visible five, abstention,
response bytes, initialization and local recall latency. The five evidence
scenarios form a development pilot. A tied pair on all five has a zero-width
empirical bootstrap interval. Generalization requires independent held-out tasks.
One local timing session per archive is descriptive. Fresh-agent outcomes and
synced-store timings need their own experiments.

With dependencies installed and both commits available in Git, run the following
from the evaluator checkout. Use a new output directory on each run.

```sh
bun scripts/release-bench/run.ts "$REF_TGZ" "$REF_SHA" "$CANDIDATE_TGZ" "$CANDIDATE_SHA" "$OUT"
bun scripts/release-bench/run.ts validate "$OUT/scorecard-v1.json" "$CANDIDATE_TGZ" "$CANDIDATE_SHA"
```

To prepare a local archive, run `bun install --frozen-lockfile`, `bun run build`
and `npm pack --ignore-scripts --pack-destination "$DEST"` in a clean checkout
of each product revision. A self-comparison uses the same archive and SHA twice.
The JSON retains per-query responses and timings, archive and lockfile hashes,
fixture identity and evaluator digest. Compare history under a changed evaluator
by replaying both archives. Keep earlier reports under their original versions.

Release PRs produce a preview. The release verification job repacks the tagged
commit, measures it against the preceding stable npm version below the candidate
and the v0.3.0 anchor, and uploads the candidate tarball with both reports.
Coincident references run once. Publication revalidates the reports, ships the
measured tarball and checks npm's SHA-512 integrity. GitHub release assets retain
the first JSON and Markdown measurements. A parser error, cross-project fixture
disclosure, invalid follow-up read, or missing or incompatible scorecard fails
the gate. The existing deterministic ranker regression test still runs in verify.
