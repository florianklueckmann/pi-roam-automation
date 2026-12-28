# Isolated execution validation

Validated on 2026-12-28 against the repository's pinned npm dependencies:
Pi Roam 1.11.0 and Node 26.15.1, Linux arm64. No private Pi implementation imports
or changes to the installed Pi are required.

## Checks

- `npm run check`: TypeScript, Biome and `pi-roam plugin check`.
- `npm test`: server, provider-context, Durable lifecycle, migration and timing tests.
  Test files run serially because concurrent real-server startup overloaded the small
  test host and caused an original short-timer test to time out. That test passed in
  isolation; the complete serial suite is the final acceptance run.
- `npm run test:page`: make/settings/result rendering, read-only access and existing UI tests.
- `git diff --check`: whitespace validation.

Final acceptance results:

| Command | Result |
| --- | --- |
| `npm run check` | Passed: TypeScript, Biome (46 files), plugin check with no findings |
| `npm test` | 46 passed, 0 failed/cancelled, 1 optional screenshot test skipped (47 total) |
| `npm run test:page` | 13 passed, 0 failed/skipped |
| `git diff --check` | Passed |

The full serial server suite took approximately 615 seconds on the test host; the final
component suite took 27 seconds. The screenshot-generation test requires `CHROMIUM_BIN`
plus `AUTOMATION_SHOTS`, which were not configured; component tests do not require them.

## Behavioral evidence

- Provider requests, not model assertions, prove that main-chat and previous-run
  markers are absent from later isolated contexts. Provider session identities differ.
- Main's conversation identity/transcript remains unchanged. Storing a report does
  not schedule a reporting turn in main.
- Real server dispatch exercises legacy-main behavior, explicit mode changes,
  schedule-tool forwarding and result retrieval. Provider-context/error cases separately
  invoke the actual worker execution boundary using the public in-process test harness.
- SQLite-backed lifecycle tests reopen worker storage at creation/delivery/settlement/
  cleanup boundaries and assert no duplicate user input or lost saved result.
- A paused manual occurrence survives server restart. Concurrent Run now requests
  reuse the pending occurrence rather than creating a second execution.
- Real SQLite migration starts from the shipped automations-table schema. Existing
  tasks/timing/request identity stay intact and execution defaults to main.
- Existing migration tests exercise actual process termination at migration boundaries.
- Move/privacy tests hold destination execution pending after a source failure and
  inspect both timing and agent-tool responses. A mutation restoring the broken
  provenance check in a temporary plugin copy fails at the intended privacy assertion.
- Cleanup fault tests inject a lost cancellation reply and terminal-looking report
  without stop acknowledgement, including a server restart. The occurrence gate remains
  closed until stop is acknowledged. Separate archival-failure injection proves that
  optional cleanup is bounded and does not replace a saved successful result.

## Reviews

Two review rounds with GPT-6.1 Sol, high reasoning; no third round.

Round 1 requested changes for three issues: source-error provenance on moving an
automation, premature release of the cancellation gate, and unbounded optional
archival that could mask a successful result.

Round 2 approved the fixes with no remaining blockers for the documented scope. The
reviewer independently reran the cleanup, privacy and migration regressions, including
the conservative unknown-provenance migration correction.

## Limits and deployment

This validates the implementation against test providers, not an external live-model
repository check after installation. The existing installation and daily monitor were
not changed during development. Deployment and explicitly opting that monitor into
`execution: "isolated"` are separate steps.

The first version shows the latest result, retains historical execution transcripts,
inherits model/location from the source session, and has no automatic Discord delivery
for isolated results. Unknown historical error provenance is hidden rather than guessed.
See the README for timeout, cancellation, move and archival semantics.
