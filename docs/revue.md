# The review — 8 August 2026

A snapshot, taken at `9b02f8d` (version 0.4.21), one week after the first
commit. It measures the code against `CHARTE.md` and says what is holding, what
is breaking, and what is missing. It amends nothing: where the code and the
charter disagree, this document only names the disagreement — settling it is a
separate act.

References are to **files and symbols, not line numbers**. The review was
written while `Workspace.tsx` was being rewritten under it; anything anchored to
a line would have been wrong within the hour.

**A working set was in flight at the time**: about 1200 uncommitted lines,
including a rewrite of the workshop that introduces `SLOTS = 2`, a
`Slot = { id, mode: "frame" | "run" }` replacing the `running`/`framing` pair,
and a watcher component per thread. Several findings below are being addressed
by that work; they are recorded against `9b02f8d` all the same, because the
reasons they existed are worth keeping.

---

## Where things stand

136 commits, 42 000 lines — 27 000 TypeScript, 15 000 Rust. For a week of work
the quality is high, and the review found no rot: no `any`, no `@ts-ignore`, no
`TODO` marker anywhere in either language, atomic writes on every state file,
and not one risky panic outside tests.

The gap is not in the craft. It is that **the two first invariants of the
charter are not held by the code**, that one of the seven objects has no
implementation at all, and that nothing automated verifies any of it.

## What holds

Worth naming, because a review that only lists faults misdescribes the project.

**The Rust side is sound.** Every lock goes through `held()` — a deliberate,
documented bypass of poisoning, so a panic degrades to a log line instead of
cascading. Every state write goes through `fsx::write_atomic`. Windows Job
Objects (`jobs.rs`) mean a hard kill of the app still reaps its children.
`projects.rs` copies an unparseable registry to `.bak` before falling back,
rather than overwriting it.

**The situation block is the charter working.** `situation.rs` assembles twelve
derived blocks at the head of every turn and stores none of them, exactly as §3
demands — it cannot go stale because it is never written down.

**The MCP timeout workaround is real engineering.** The engine cuts a tool call
at about 63 s whatever we announce. `runs.rs` answers before the cut with an
identifier, clamps its own wait five minutes below the client's ceiling,
distinguishes interrupted from timed-out from detached, and races cancellation
at 25 ms resolution — with the 0.4.19 incident that caused it written down on
site.

**The catalogue is exact.** 555 leaf keys in `en.ts`, 555 in `fr.ts`, no missing
key, no extra, no mismatched placeholder.

**The release script remembers.** Truncated notes, a `-replace` that silently
never fired, an upload order that must not change, a history fetched from the
live bucket so a second machine cannot truncate the changelog: six failures, all
encoded in the script that suffered them.

---

## What breaks

### 1. A task can be `en_cours` forever, and nothing can undo it

The identity of the running task lives in a `useState` in the workshop, never on
disk. The subscription target is derived from it; so is the pickup that files
the result.

On reload the variable returns to `null`, the workshop subscribes to `MAIN`
instead of the task's own thread, and the pickup guard short-circuits on every
render from then on. The file still says `en_cours`, written at launch. Nothing
reconciles it — `vigil` knows the previous session died and only logs it.

What makes this worse than a stale flag is that **every exit is closed**:

- the card offers no delete for a task in `en_cours`;
- `task_start` refuses to restart it — *« {id} tourne déjà »*;
- worse, the same scan refuses **every other** task — *« une exécution à la
  fois »*, so one zombie freezes the whole board for the agent;
- but the board's own guard is the in-memory one, now `null`, so a human can
  still launch a second task. The board and the MCP server disagree about
  whether the project is busy, and the board is the one that is wrong.

The same shape exists a second time in `Preview.tsx`, in the retouch loop: a
reload between `task_set_state` and `task_set_result` — a window one full agent
turn wide — abandons the subtask identically. Notably, that same file *does*
recover its session from the files; the pattern was understood and simply not
applied here.

The fix is implied by the code that already exists: derive the running task from
the list, which is reloaded on `tasks://changed` anyway, and reconcile orphans
at startup. This is what the in-flight `Slot` rewrite is doing.

### 2. Two locks held across slow work

Both in `services.rs`, and both are the trap §10 says was already paid for twice.

**`stop_of` holds the supervisor across the kill.** The guard returned by
`held(&sup.running)` in an `if let` scrutinee lives until the end of the block,
so `kill_tree` — `taskkill /T /F` plus `child.wait()` — runs with every
conversation's supervisor locked. The correct form appears two functions higher
up, applied to the lost-race child; this one was missed. It is a one-line fix:
bind the removal before the `if let`.

**`status_of` holds two locks across TCP probes.** It takes `running` and
`exits`, then calls `port_answers` — a 150 ms connect timeout — once per service
inside the map, and reaches for a third lock while holding both. The UI polls it
every 2.5 s and `wait_ready` re-enters it every 200 ms for up to ten minutes.
For that whole window, starting, stopping and listing block on a dead port.

### 3. The boot overlay can black out the application permanently

`index.html` installs `error` and `unhandledrejection` handlers that paint a
full-screen panel. Its comment calls it a development safety net, but **there is
no environment guard**, and nothing ever hides it again — `show()` sets
`display: block` and there is no path back.

Meanwhile several `void invoke(...)` calls carry no `.catch`, including one on
every external link click in every rendered agent message. The most consequential
is the permission response in `acpStream`, which clears the local state *before*
knowing the round trip succeeded: a failure there leaves the agent blocked with
no trace on screen.

### 4. Framing never reaches the disk

`grasp`, `touch`, `proof` and `unsure` are defined in Rust and in TypeScript,
rendered by `TaskDetail`, and present in **none of the 27 task files**. Either
framing is almost never used, or the fields are lost on the way to `en_cours`.
Both readings matter, and only one of them is a bug — worth an hour to find out
which, because the answer decides whether the understanding screen is a feature
or a decoration.

### 5. The smaller ones

- **`ask` outlives its own transport.** It waits 1800 s; `MCP_TOOL_TIMEOUT` is
  set to 900 000 ms. A question unanswered for fifteen minutes is cut by the
  engine, and the channel is only cleaned up when the wait finally returns.
- **`String(e)` instead of `errorText(e)`** in about forty places. The helper
  exists precisely so a JSON-RPC error object does not render as
  `[object Object]`, and the store says so in a comment; the components do not
  use it.
- **A commit failure kills the queue in silence.** The switch goes off — which
  the code deliberately makes a signal — but the reason reaches `console.error`
  only. This is §7 unheld in our own house: a state changed, and nothing says
  what it now expects.
- **`transcript_write` is synchronous on the main thread**, serialising
  transcripts already past 300 KB, at every turn end.
- **The shipped dependency tree is not reproducible.** `vendor/` is ~100 npm
  packages inside the installer, gitignored, with its lockfile untracked, and
  `release.ps1` never installs frozen. Two builds of one version can differ.
- **Non-Windows leaves orphans.** `jobs::adopt` is a no-op there and `kill_tree`
  has no process-group path, so a crash orphans the whole agent subtree. Known
  and noted in the code.

---

## The charter, measured against the code

| Object | State |
|---|---|
| **Task** | **Implemented**, richly — 19 fields, one file each, in the repository |
| **Situation** | **Implemented** — missing only *focus*, and the line that tells the human what the agent actually holds |
| **Understanding** | **Implemented**, and bypassable — see below |
| **Proof** | **Partial** — the fields exist, the automatic loop does not |
| **Domain** | **Partial** — a label and a lens; `paths` is parsed and read by nothing |
| **Decision** | **Absent** — the only object with no code at all |
| **Workbench** | **Absent**, and owned as such by `ordonnanceur.md` |

Three of these are not gaps but **silent contradictions**, and those are the ones
that matter, because the charter's own rule is that we amend it rather than work
around it.

**Invariant 1 is routed around by the feature that ships switched on.** The
queue picks the first task in `en_attente` and calls `run`, never `frame`. "No
task runs without validated understanding" is the first invariant, and the
default path skips it. Either the chain passes through framing, or the charter
gains an exception saying why it does not.

**Invariant 2 rests on the agent's word.** Nothing runs a build or a check
before a task closes, and the code says so itself: *« une tâche qui se déclare
finie en ayant cassé le build passe pour un succès »*. The supervisor already
knows how to run `build` and `check`; the brick exists and is not wired to the
chain.

**Integration is not always a human act.** In chained mode the commit is made by
the machine. The *state* transition stays human, so this is arguable rather than
plainly wrong — but §4 says "always", and the cost-asymmetry test ("we automate
what a single click undoes") is exactly the argument that would settle it.

And one link still missing, already named in the notes: **task → fork**. Both
halves exist — `session/fork` measured at a tenth of write price, and a task
launch that now opens its own thread — but the launch opens a *fresh* thread, so
the measured inheritance is not used by the workshop. This is the best
effort-to-payoff item on the board.

---

## What to do, in order

1. **Derive the running task from the files**, and reconcile orphans at startup.
   Two windows carry the bug. (In flight.)
2. **Wire task → fork.** The framing already happened in a thread; forking it for
   execution is the brick the notes have been asking for, and it pays on every
   task.
3. **Wire the automatic proof.** Run the declared `check` after the turn, before
   `a_valider`; red sends the agent back. This is invariant 2, and it is what
   takes the human off the critical path.
4. **Decide what the queue does about framing** — route it through, or write the
   exception into the charter. Not deciding is the only bad option.
5. **Give memory a destination.** The smallest possible version: a project-level
   `decisions.md` with a budget that refuses rather than degrades, fed by the
   `decisions` field that tasks already carry. Promotion without a destination
   will stay a dead gesture.
6. **The two lock fixes.** A line each.

---

## The instruments we don't have

The project already invented its own genre: the small check that encodes a
lesson someone paid for. `check-hooks.mjs` exists because the same hook-after-
return bug shipped three times; `check-tracks.mjs` because one unbreakable path
in a `1fr` track widens the whole window. That is the right shape, and the list
below stays inside it rather than importing cathedrals.

- **Wire up the harnesses that already exist.** Six `try-*.ts` files test six
  `lib/` modules, each exiting non-zero on failure — and nothing runs them.
  `scripts/` is not even in the `tsc` include, so they are not type-checked
  either. One line in `build` closes both.
- **Run `cargo test`.** Five tests exist. Nothing has ever invoked them.
- **`check-i18n.mjs`** — French string literals in TSX outside the catalogue, and
  hardcoded `toLocaleString("fr-FR")`. The catalogue is perfect; the leaks are in
  the code around it, concentrated in `Workspace.tsx` and `Preview.tsx`.
- **`check-catch.mjs`** — forbid `String(e)` in a catch where `errorText` exists,
  flag `void invoke(` with no `.catch`. Two regexes, two whole classes of defect.
- **ESLint with one rule: `react-hooks`.** There are already seven
  `eslint-disable-next-line react-hooks/exhaustive-deps` comments disabling a
  linter that isn't installed — pure decoration — and the zombie bug lives inside
  one of those effects.
- **A minimal CI**: build, the two checks, `cargo test`. The macOS runner has been
  proposed three times; a Windows job can exist before it.
- **Track `vendor/package-lock.json`** and install frozen at release.

## What the tool could learn from itself

This is where the architecture pays, because the data is already on disk and
nothing reads it.

- **The domain drift detector** (§3) wants measurements, not meaning — and
  `Task.touch` is captured on every closed task and never aggregated once. It is
  a statistics script before it is a feature.
- **The accumulated test list.** Every closed task carries its `À vérifier` items
  as checkboxes in its file. Aggregated, they are the project's human regression
  harness. That is a view, not new data.
- **`usage.jsonl` is written and read by nothing.** Cost per task, per thread,
  fresh thread versus fork: that is the measurement that would settle item 2
  above by evidence, which is how this project prefers to settle things.
- **Release notes derived, not written.** `history.json` plus the tasks closed
  between two versions already contain them.
- **The periodic audit as a task.** The "En attente — révisé le 2026-08-05" block
  in the notes is exactly this document's format, kept by hand. It could be a
  recurring task instead of a ritual.

---

## Two asides

`.claude/settings.local.json` runs agents in `bypassPermissions`. On one
developer's machine that is a choice; alongside a hundred unaudited vendored
packages it is a choice worth having made knowingly.

`dist-release/` holds 29 installers, about 242 MB, and nothing prunes it.
