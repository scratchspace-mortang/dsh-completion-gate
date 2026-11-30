# dsh-completion-gate

Completion Gate is a DeepSeek Harness plugin that tracks a changed file when the session's file tools also name it, resolves each tracked file to the repository that owns it, and sends the model at most one advisory message per user prompt and at most one non-credential advisory per session per hour. A stop inside the hour stays silent and holds its advisory facts, which speak at the first prompt-eligible stop at or after the hour, while a credential-carrying advisory bypasses the hour and speaks at once. It is a reminder, not a check: it executes no test, build, lint, recipe, or probe, and it believes what the model reports about its own work.

The plugin also keeps the Premature Stop Guard, which recovers a natural stop that clearly leaves work pending by scheduling a fresh follow-up turn.

---

## Why this plugin exists

A session often starts in one folder and works in another. The starting folder may be a scratch directory, the DSH home, or repository A while the real work happens in repository B. A completion gate that resolves one project root from the starting folder verifies the wrong tree in that case: the work in B is invisible or is judged by A's checks.

The earlier design also ran verification itself. It detected test, build, lint, and typecheck commands, executed them, generated temporary probes, and judged completion from their output. That put a plugin in charge of code execution the owner did not ask it to perform.

The operator decided two things. The model runs verification, not the gate. And the gate believes the model's report of what it ran. What the gate records is a set of completion commitments: which changed files belong to this session, which code files were reviewed, which changed files were demonstrated in real use, whether changed documentation was checked, and the state of every verification item the session committed to.

Completion Gate is advisory. It never refuses a write, never blocks a tool call, and never stops a turn from ending. A register or attest always applies what it can and reports the rest as warnings, including an unseen root, an unknown item, and a corrupt catalog; it never refuses the model's own call. It can waste a reminder when its rules are wrong, and that is the whole cost of a mistake.

---

## Core behavior

1. The gate reads the host's turn-scoped change record. The record comes from `@deepseek-ai/dsh-workspace-changes`, which snapshots the working tree at turn start and turn end and diffs the two snapshots.
2. The scanner keeps a listed path only when a root-session `write`, `edit`, or mutating `str_replace_editor` call also names it, then resolves that path to the repository that owns it. A shell-only change is not tracked.
3. The gate merges the result into one ledger per session per repository.
4. When the model tries to end the turn, the gate speaks at most once for that user prompt. The message lists what each repository still owes. A repository with nothing unfinished contributes nothing.

Repository discovery walks `.git` entries on the filesystem and starts no process. The gate starts Git only to read a nested repository's HEAD and to resolve the local exclude file.

### The repository scanner

For each changed path, the scanner walks up from the file, or from the recorded directory itself, and takes the nearest ancestor that contains a `.git` entry as the owning repository root. A nested repository or submodule is therefore its own repository. A path outside every repository falls back to the session's workspace root, which is also where its catalog lives.

A file is listed once per repository. When a later turn changes the same file again, its one entry is refreshed rather than duplicated. A changed path that is a directory, such as a moved submodule pointer, is treated as a file entry keyed by the nested HEAD.

### Per-session ledger

All completion state is held per session and in memory. For every repository the session has seen, the gate stores:

- the changed files with their current content keys;
- each file's claim, reviewed state, and demonstrated state;
- the state of each catalog item, including items this session marked unrelated;
- the attestation, bound to a digest of the changed paths and their content keys;
- whether the repository was already introduced to the session.

A host restart loses all of it. The next session is introduced to each repository again, and the catalog remains on disk. Session disposal forgets the session. Nothing is written to a workspace-level completion file.

---

## Claims

A changed file starts unclaimed. The model claims it as its own or rejects responsibility for it, and either answer is stored without a check.

- `mine` puts the file in this session's completion obligations.
- `not-mine` removes it from those obligations.
- unclaimed keeps the file on the list and keeps the gate speaking.

Claims are per session. When two sessions change the same file, each session judges it independently.

Review is a second state on every changed file. Every file starts unreviewed. The attestation marks the code files it lists and the documentation files it covers as reviewed. A rejected file leaves the review obligation with the claim. A claimed code file that stays unreviewed, or a changed documentation file the session has not rejected and not checked, keeps the gate speaking.

Demonstration is the state above review. A review is only a reading, so a claimed file that was reviewed and has no run behind it is unfinished too: the gate asks for the change to be exercised where it is used, and names the file as reviewed but not demonstrated. A demonstration is recorded in `demonstrated_files` as the path plus a note naming the command that ran and its output, and the note is printed with the file. A demonstration with an empty note is dropped and named as a warning, and a file listed there that the same attestation does not also cover as reviewed stays undemonstrated, because a run of code nobody read is not evidence about the code a reviewer read. The strongest state a file reaches is "reviewed and demonstrated", and the panel and the report show that note beside the file. The gate cannot tell a real command from prose, so the note is what a later reader has to judge.

---

## The verification catalog

Each repository carries a small catalog at `.dsh/verification.json`. It holds the verification items a session committed to run, so a later session can read it, adopt the items that fit, register what it adds, and leave its own comments behind.

```json
{
  "version": 1,
  "items": [
    {
      "id": "unit-tests",
      "name": "Unit tests",
      "proves": "The scanner resolves paths and the tracker keeps one entry per file.",
      "command": "npm test",
      "addedAt": "2026-11-08T04:00:00.000Z",
      "updatedAt": "2026-11-08T04:00:00.000Z"
    }
  ]
}
```

Each item has a name, a required `proves` comment stating what passing it establishes, and an optional command for reproducibility. The `id` is a stable slug derived from the name when the item is created and is kept across updates. Registering an item with an existing name replaces its `proves` comment, keeps its id, and sets its command: an omitted command removes the stored one.

The command field is documentation. The gate never runs it.

The catalog is operator-readable knowledge, not execution input. The gate reads it, merges into it, and never executes anything it contains.

Before writing a catalog, the gate adds the two exact catalog paths `.dsh/verification.json` and `.dsh/verification-archive.json` to that repository's local exclude file once, when Git can resolve one, and removes any older whole-directory `.dsh/` line. Only those two files are hidden; other `.dsh/` files stay visible. The tracked `.gitignore` is never edited. A repository without Git gets its catalog and no exclusion.

A catalog that cannot be read is reported. A register preserves it by renaming it to `verification.json.broken-<stamp>` and writing a new catalog beside it, naming the backup in the result's problems. A register also writes into any existing directory the session names, whether or not this turn's record has reached that root, and reports a root that is missing or is not a directory as a problem instead of refusing; it writes nothing only when no valid item is given. Stale items updated more than two days ago move to `verification-archive.json` (archive first), and the register result names the archived ids; an archive that cannot be read or written is reported and leaves those items in the active catalog, and a duplicate that cannot be reconciled stays in both files. An item is only judged against the catalog the repository holds at that moment.

### Item states

- `passed`: the model ran the item and it passed.
- `assumed`: the model did not run it and gave a reason. The reason is required. The report always shows an assumed item as a promise, not a pass.
- `unrelated`: the item does not bear on this session's work. It is left out of the advisory message so it does not nag this session again. The mark survives a reopening, and the status report still lists the item. The system prompt no longer asks for this mark; an unstated item is history.
- unstated: the item is history. It does not obligate the session unless the session adopts it. The advisory summary counts these items as history, and a failed item is simply not marked passed.

---

## Attestation

One attestation call covers one repository. The model calls the `completion_gate` tool with `action: "attest"` and these fields:

- `repository_root`: the repository to attest. It does not have to be a repository this session has changed: an unseen root is accepted and reported as a repository with no changed file yet. A missing root uses the session workspace root with a warning.
- `claims`: one entry per changed file, with `path` and `decision` set to `mine` or `not-mine`. A `path` may be an exact path, a prefix ending in `/` or `\` (every filed path under that directory), or a pattern ending in `*` (every filed path whose resolved path starts with the stem before the `*`). The entry's decision applies to every filed path the value matches; several paths are several entries. A group value expands only over paths already filed this session and files nothing new, so an exact value is the route that files a path that has no filed record. A claim may instead be a batch entry `{ "before_commit": "<name>", "decision": "not-mine" }`. A claim is a `path` entry or a `before_commit` entry, never both, and a `before_commit` entry takes no decision other than `not-mine`.
- `reviewed_code_files`: the changed code files the session claims as its own and has reviewed. Each value accepts the same exact, prefix, or pattern form as a claim path and covers every filed path it matches.
- `docs_checked`: true when the session checked every changed documentation file it has not rejected for staleness, bloat, and conflicting information.
- `demonstrated_files`: one entry per changed file the session demonstrated in real use, with `path` and a `note` of what was run, where it ran, and what it showed. The `path` accepts the same exact, prefix, or pattern form and the note applies to every filed path it matches. An entry with an empty note is dropped and named as a warning, and the rest of the call applies.
- `adopted_files`: the changed files another session (a dispatched child writer) wrote that this session adopts as its own. Each value accepts the same exact, prefix, or pattern form and adopts every filed path it matches. Claiming such a file `mine`, or covering it with a review or a demonstration, without listing it here still applies, and the repository report names it as written by another session and not adopted; a file this session wrote itself needs no entry. The adoption is recorded on the file and survives until the repository reopens.
- `adoptedChildIds`: child session ids to adopt in this attest. Naming a child adopts every path that child wrote in any turn, without listing each path; explicit `adopted_files` still work. A path another session also wrote still needs that session's adoption, and a `not-mine` rejection never adopts. An unmatched id adds no coverage.
- `items`: one state per catalog item, with `id` and `state` set to `passed`, `assumed`, or `unrelated`. An assumed item also carries a `reason`. An item may also carry `name`, `proves`, and `command`; only `id`, `state`, and `reason` are relevant, so the call still succeeds with a warning naming the fields it ignored, in the form `attest went through, but only id, state, and reason were relevant on items, so <fields> were ignored.` Any other key is dropped from that item with a warning, and the item state still applies. The catalog item's `command` is capped at 4000 characters when a verification item is registered; on an attest item it is ignored along with `name` and `proves`.
- `summary`: an optional free-text note.
- `verbose`: false by default. With `verbose: false` the returned report is compact: grouped paths are counted as `N paths matched by <value>` and `before_commit` batches as `N paths rejected by before_commit <name>`, with one hint line `For the full per-path list, call the completion_gate tool with action attest and verbose true.` With `verbose: true` every filed path is listed. Only `attest` takes `verbose`; the `status` action and the `/gate` and `/gate-status` commands stay compact.

Grouping is the same rule in `claims`, `adopted_files`, and `demonstrated_files` (and `reviewed_code_files`). A group and an exact entry that name one filed path are ambiguous: the overlap is named as a warning and the first entry wins, so the call still applies. A `before_commit` entry clears to `not-mine` every filed path whose last committed change is strictly before the resolved commit, and keeps the paths that commit itself changed and paths carrying an uncommitted change; a name that cannot resolve to a commit, or a repository whose history cannot be read, is named as a warning and left out while the rest of the call applies. A `before_commit` batch and an exact path claim naming the same filed path report the overlap, and the first claim wins.

A claimed file is a code file when its path is not documentation by the extension and basename rule. Every claimed code file must appear in `reviewed_code_files`. Every claimed file that is reviewed should also appear in `demonstrated_files`, documentation files included, because the change should be proven in use and not only read. A reviewed file that does not appear there is not refused; it is named as a problem until the next attestation lists it. Every changed file starts unreviewed and undemonstrated, a file the latest attestation does not cover stays unreviewed, and a file whose run that attestation does not repeat is undemonstrated again, because only the latest attestation counts.

A malformed entry or an unknown argument never stops the call: it is named as a warning, the part that would corrupt state is left out, and every other part of the call is stored. The result reports `pass: false` whenever anything was left out or the repository still owes work, and names each problem in `blockers`. The problems cover a path that is not a changed file, an item id that is not in the catalog, a changed file it cannot read, and a nested repository with no readable HEAD. A path with no filed record names that condition and tells the model to check the spelling and the path. In a claim it states that editing the file will not create a filed record and no action on that path helps; in a review, demonstration, or adoption entry for a path the claim route can file under the selected repository (a file on disk, or a tracked deletion) it names the claim route instead, with a decision of mine or not-mine, as the action that files the path; for a path the claim route files under a different root (another repository, or the fallback working directory when the path has no owning repository) it names that root as the correct attest target instead, while for a path the claim route cannot file (no file on disk and no tracked file behind the name, such as a typo) it takes the same no-action wording as a claim; the wording never suggests touching a file to force a record. A well-formed call that leaves work undone is stored and returns the remaining problems, so the model can correct it and attest again. The gate never verifies the claims, never checks whether a command ran, and never compares the report with tool events.

Attestation is the last action of a turn by instruction. Code that changes after it is handled by reopening, not by asking the model to attest mid-turn.

### Reopening

At every evaluation, the gate refreshes the content key of every changed file it knows in a repository and recomputes the repository digest. When the digest differs from the attested digest, the repository reopens.

A reopening clears every file claim, every reviewed state, every demonstrated state, and every item state except an item marked unrelated, and it drops the attestation. The report then says the attestation is stale, and the model must claim, review, demonstrate, and attest again.

Reopening is bounded by the change source. A path the host record omits cannot reopen anything, which is one of the accepted limits below.

---

## The advisory message

The gate speaks only when the model tries to end a turn, and at most once per user prompt. A non-credential advisory speaks at most once per session per hour: the first advisory speaks at once and starts the hour, and a later prompt inside the hour stays silent and holds its advisory facts, which speak at the first prompt-eligible stop at or after the hour. The one-per-prompt bound still applies first, so a prompt never sees two messages. An advisory that carries a credential hit is exempt from the hour: it speaks at once in any prompt and restarts the hour. Facts the hour held speak merged with the at-hour stop's own facts, latest wins, and a repository that completed before its held facts spoke is labelled historical, not present unfinished work.

The message covers every repository the session has touched that still has unfinished work. A repository appears with its label and root, the changed files grouped by claim, the code files not yet reviewed, the reviewed files not yet demonstrated, the documentation check when it is missing, the catalog items the session stated with their state, and whether the attestation is missing, stale, or current. An item marked unrelated is left out. When unstated items exist, the message lists the stated items and then prints `Unstated catalog items: N (history; no action required unless adopted).`; at zero it omits that line. The advisory has no full catalog list; the status report carries that reading list. A repository seen for the first time in this session gets one introduction paragraph that names the repository, points at its catalog, and asks the model to register the verification it will run. The introduction appears once.

The message is delivered with `agent.steer`, which queues one more model step in the same turn before the turn boundary commits. It never blocks a write or a tool call. After that one steer the gate sends no further message for that prompt, and non-credential advisories additionally wait for the hour, with held facts delivered at the first prompt-eligible stop at or after it.

The message says it is advice and names the next action: read the catalog, register what is missing, claim or reject every file, review every changed code file the session claims, check every changed document it has not rejected, demonstrate the change in real use, then honestly attest. It never says BLOCKED and never claims a check failed.

A new real user message re-arms the advisory. The gate's own steer, the premature-stop recovery, and a changed change set do not. A prompt inside the hour re-arms the prompt bound but not the hour: the facts it produces are held until the hour comes due.

### When the change set cannot be determined

The gate reports an undetermined change set, in one short message under the same one-per-prompt rule, when:

- the recorder service is absent;
- the session is known to be excluded from recording;
- an announced record cannot be read;
- the record is truncated;
- the turn exceeds the changed-file bound.

An ended session the recorder covers with no announcement is read as unchanged and produces no message. The host's silent failure cases stay an accepted false-negative limit.

### Security-scan hits

When the security scan is enabled, the message also reports added-line security-rule hits for the turn. A hit is advice about the diff, not a claim the model can answer. It rides the one message for the prompt, and a hit recorded after that message waits for the next user prompt. Only the rule message is shown, never the matched text. A changed file whose added lines could not be read is named so the scan's gap is visible.

### The Premature Stop Guard

The plugin keeps the Premature Stop Guard. When a model naturally stops while its own latest output says work is pending, the guard schedules a fresh follow-up turn with `agent.followup`. Recovery is bounded by `prematureStopMaxContinuations`, so repeated recovery turns cannot loop forever.

The guard is separate from the advisory. It reads the model's stop text, not changed files, and it never blocks.

---

## Settings

Six settings remain.

| Key | Default | Meaning |
| --- | --- | --- |
| `enabled` | `true` | Master switch for repository tracking, premature-stop recovery, and the advisory message. |
| `gateSubagents` | `false` | Include subagent stop boundaries. Off is recommended because the recorder does not record subagent sessions. |
| `preventPrematureStops` | `true` | Recover a natural stop that clearly says work is still pending by scheduling a fresh follow-up turn. |
| `prematureStopMaxContinuations` | `3` | Safety cap across one consecutive premature-stop recovery chain, from 0 to 20. |
| `securityScan` | `true` | Scan the turn's added lines for high-confidence credential and unsafe-code patterns. |
| `maxChangedFiles` | `500` | Safety bound on the changed-file inventory, from 10 to 5000. A turn over the bound is reported as an incomplete change set. |

The saved settings file uses schema version 2. A schema-1 file is ignored and the profile configuration applies until the next save. The settings file path is not returned to the browser.

The machine-check keys, the recipe keys, the temporary-verifier key, the command timeout, the stored-output bound, custom checks, the attestation toggle, the changed-workspace toggle, the TODO-marker key, and the nudge limit are gone. The mode selection is gone because the gate is advisory only.

---

## Commands

### `/gate` and `/gate-status`

Show the session report: every repository this session changed, with each file's claim and reviewed and demonstrated state, the catalog items and their states, the attestation state, and the remaining problems. When a repository has unstated catalog items, the report prints `Unstated catalog items: N (history; no action required unless adopted).` before the full catalog reading list, and omits that line when the count is zero. Neither command starts a check.

### `/gate-reset`

Clears this session's claims, item states, attestations, and premature-stop bookkeeping. No repository, catalog, or file is touched.

### `completion_gate` tool

The tool has three actions.

- `register` writes items into one repository's catalog and returns the catalog path, the item ids, and whether Git will ignore the catalog. It starts no check.
- `attest` records one repository's claims, reviews, demonstrations, documentation check, and item states, then returns that repository's report. It starts no check.
- `status` returns the per-repository report for the session. It starts no check and sends no message.

`repository_root` is optional on both actions. It falls back to the session working directory with a warning, and any existing directory is accepted, including one this session has not changed.

Example attest call:

```json
{
  "action": "attest",
  "repository_root": "/home/wilder/dsh-test/dsh-completion-gate",
  "claims": [
    { "path": "README.md", "decision": "mine" },
    { "path": "lib/index.js", "decision": "mine" }
  ],
  "reviewed_code_files": ["lib/index.js"],
  "demonstrated_files": [
    { "path": "lib/index.js", "note": "Ran the suite and the panel in a fresh session; both showed the new state." },
    { "path": "README.md", "note": "Ran the documented command; it printed the new field." }
  ],
  "docs_checked": true,
  "items": [
    { "id": "unit-tests", "state": "passed" },
    { "id": "manual-smoke", "state": "assumed", "reason": "The CLI has no entry point to smoke test in this environment." }
  ]
}
```

---

## Control Center

Open **Settings → Completion Gate**.

The panel edits the six settings and shows the runtime state: one row per session, one block per repository with claim counts, every changed file's claim with its reviewed and demonstrated state, catalog item states, and whether the attestation is current, stale, or missing. It also shows the pending repository count.

`Save settings` applies changes immediately and persists them across `dsh web` restarts. `Reset to profile defaults` removes the saved overlay and returns to the active profile's configuration.

The conversation header shows a compact status:

```text
Gate · 2 pending
Gate · off
```

---

## Important limits

### Accepted limits of the change recorder

The recorder is the source of truth, and it has limits the gate cannot fix.

- A session's snapshot covers the repository that holds its working directory. A changed path is tracked only when a root-session `write`, `edit`, or mutating `str_replace_editor` call also names it. A shell-only change is not tracked, and a file in a sibling repository is listed only when a file tool edits it.
- Ignored paths are listed only when a file tool captures them.
- A path already dirty at turn start is part of the baseline and is not listed.
- Nested repositories and submodules are listed as their directory path, so their inner files are unseen. A moved HEAD is seen.
- A nested repository whose HEAD cannot be read is named at the stop. When it has a previously read HEAD, that value stands in, its attestation stays current for the recorded commit, and the gate says it could not check the current commit. When it has never been read, its claim still applies, its review and demonstration are left out with a warning, and the file stays unreviewed until the HEAD reads again.
- A missing record after a turn ends is read as no change. The host also writes no record when recording fails, when the turn-start baseline fails, and when the turn has no tool result. The gate cannot tell those cases apart.
- A session's record is author-blind. A listed file may have been written by another process or another session. The model's claim or rejection is the attribution, and the gate believes it.
- A subagent session is not recorded at all. With `gateSubagents` enabled, the child reports an undetermined change set.
- A dispatched child's retained credited record is kept until the parent attests. A known loss of that record is named in status as a warning with coverage unknown. A record loss the gate cannot detect leaves coverage unknown in the same way, and status names that state instead of reading the filed set as clean.
- The gate believes the model, so a false claim is accepted by design.
- Reopening sees only the paths the recorder lists. A change it omits cannot reopen an attestation.
- A host restart loses session claims and attestations. The catalog survives in the repository.
- A turn that changes more files than `maxChangedFiles` is reported in the advisory as an incomplete change set, because the complete set cannot be determined.

These limits are stated here rather than hidden. A wrong limit can cost a reminder; it cannot block a session.

### Recovery uses a fresh turn

The Premature Stop Guard uses `agent.followup`, not `agent.steer`. The follow-up lets the naturally stopped turn close and wakes a new turn with the unfinished-work instruction.

---

## Interaction with model failover / Phoenix

Completion Gate is session scoped, not model scoped. When a provider fails and a replacement model continues the same session, the session's ledger stays as it was: the same changed files, claims, reviews, item states, and attestation.

If the replacement model changes code, the recorded content changes and the repository reopens on the next evaluation, so the attestation cannot cover the old tree. `gateSubagents: false` is recommended with autonomous failover and team orchestration, so child jobs are not asked to report a change set the recorder does not cover.

---

## Installation

1. Extract or clone the source repository to a permanent local directory.
2. Add that source directory to the DSH Web profile.
3. Restart DSH Web.

Example from the parent directory containing the plugin source:

```powershell
dsh plugin --profile web add .\dsh-completion-gate
dsh web
```

Then open **Settings → Completion Gate** and review the defaults.

No dependency installation is required by this plugin.

## Updating

Replace the plugin source with the newer source revision and restart `dsh web`.

UI-saved settings are stored separately from the plugin source, so replacing the source directory does not reset operator preferences. Use **Reset to profile defaults** when you want the new profile defaults instead.

---

## Privacy and security

- The settings API accepts same-origin browser requests only.
- UI-saved settings are persisted host-side, and the persistence path is not returned to the browser.
- Reports name repository roots and changed file paths because the model needs them to do the work.
- Security-scan hits name the rule and the count, never the matched text.
- The catalog is a knowledge file, not an execution input.

See [SECURITY.md](SECURITY.md) for the concise security model.

---

## License

MIT. See [LICENSE](LICENSE).
