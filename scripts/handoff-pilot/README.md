# First-response handoff pilot

This experiment evaluates the decision after a single OpenRecall lookup. The
capture program pushes the synthetic corpus into a disposable encrypted store.
Both packaged builds receive copies of the same encrypted data. The MCP client
asks each frozen question verbatim at limit five. A fresh Codex or Claude CLI
session receives the question and the complete rendered response. The host gets
no answer key, fixture files, conversation history or follow-up reads.

The primary agent outcome requires the exact value and allowed source key for
every requested field. For the five insufficient-evidence scenarios it requires
an empty facts array. A separate metric credits an appropriate abstention when
a build misses a fact that existed in storage. Invalid JSON, tool use, timeouts
and launch errors stay in the denominator. Only an optional outer JSON code fence
is stripped. Case, whitespace and Unicode normalization apply to values. Extra
prose fails the strict output contract. The retrieval measure checks whether
the permitted passages expose each required value with token boundaries.

There are five scenarios in each of six classes. Each scenario uses a distinct
subject and belongs to the synthetic corpus constructed for this pilot. Both
hosts see the same subjects, giving 30 paired cases per host. One session per
condition means some answer differences arise from model sampling. The report
identifies such changes on identical rendered responses.

## Run

Use Bun, the supported Node runtime, and the Codex and Claude CLIs with their
usual signed-in accounts. Install the repository's locked dependencies. Prepare
two npm tarballs as described in `docs/performance.md`. Choose an empty results
directory. The two host commands use account quota, up to 60 fresh invocations
each. To smoke-test, add a final argument of `2` to either host command. Raising
the limit later continues with the next unattempted pairs.

```sh
bun scripts/handoff-pilot/capture.ts "$REF_TGZ" "$CANDIDATE_TGZ" "$OUT/snapshot.json"
bun scripts/handoff-pilot/hosts.ts "$OUT/snapshot.json" "$OUT/sessions" codex
bun scripts/handoff-pilot/hosts.ts "$OUT/snapshot.json" "$OUT/sessions" claude
bun scripts/handoff-pilot/report.ts "$OUT/snapshot.json" "$OUT/sessions" "$OUT"
```

Each host starts in an empty directory. Codex uses an ephemeral session and a
read-only sandbox. Claude disables tools and session persistence. The model
identifiers, CLI versions, invocation flags, deadline, snapshot and protocol
digests are recorded in each host's manifest. Host order alternates across
scenarios, with opposite starting builds on the two hosts. Completed calls are
retained across restarts. A `.started` file with no outcome marks an interrupted
attempt and prevents a duplicate paid invocation. Investigate it before any
new run. The reporter rejects incomplete pairs and mismatched inputs.

The first recorded run used Codex CLI 0.173.0 and Claude Code 2.1.336. Its
case mix and grading were frozen before either model ran. Use a new snapshot
and directory after any protocol change. To replay an old report, check out
the benchmark commit recorded with those results.

The December 4 pilot scorecard uses evaluator commit `bcac056`. That run retained
three Codex execution errors. The CLI represented a startup advisory as an error
item even on a successful turn. The current launcher suppresses that advisory
and its parser recognizes it before turn start. Replay the December 4 files
with the original commit to preserve the original grading and protocol digest.
