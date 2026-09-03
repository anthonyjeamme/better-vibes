# Usage

What the tool spends, and how we know.

Screen: top-left menu → **Usage**. Code: `src-tauri/src/usage.rs`,
`src-tauri/src/plan.rs`, `src/components/Consumption.tsx`.

The modal carries **two things of different natures**, separated by a rule, and
confusing them would be the worst possible reading:

- at the top, **what's left of the Claude plan** — the whole account, every
  project and the terminal included, asked over the network (§9);
- below it, **what this project cost** — a local fact, read from disk, final (§2
  to §8).

---

## 1. Why this screen is allowed to exist

Charter §4 forbids measuring activity — “messages sent, tasks launched, agents
busy” — because a tool that congratulates you for launching a lot trains you to
launch a lot. The rule that makes this screen legitimate fits on one line, and
it must be held strictly:

> **We measure the machine, never the person.**

Tokens and dollars are properties of the **tool**, not anyone's performance. And
§9 already explicitly demands measuring rather than assuming. The operational
boundary:

- **allowed** — what was *consumed*: tokens, cache, cost, share by origin;
- **forbidden** — what was *produced*: a daily total, a series, a
  week-on-week comparison, a “you did better than last time”. A number that goes
  up becomes a score again.

A corollary of form: **the cost is shown nowhere else.** No counter in the title
bar, no badge, no notification. You go there when you want to know, never
because it hailed you.

### The quota is an exception, and here's why

The plan's quota (§9) is shown **permanently**, in the side panel under the
notes. That isn't a breach of the rule above; it's that it doesn't belong to the
same category:

> **Cost is a measurement. A quota is a situation.**

Cost says what has been *spent* — a running total that goes up, so a score
waiting to happen. A quota says what is *left before work stops*: a state of the
world, exactly like “the API is stopped” or “port 3000 is taken”, and charter §3
puts facts like those in plain sight. The question it answers — *can I keep
going?* — is asked while working, not afterwards.

The test that separates the two: **you gain nothing by driving a quota down.**
You don't optimise it, you hit it. A number you can't try to beat isn't a score.

The guard rails that come with it, and that keep it tenable:

- **no colour until the service says so.** The alert comes from `severity`,
  never from a threshold we'd have invented;
- **nothing shows if there is nothing certain to say.** No empty frame, no
  permanent failure message — the panel disappears, and the explanation is in
  the modal for whoever goes looking;
- **no polling.** No timer: we re-read when someone looks, with a one-minute
  cache. A panel that gets agitated every day teaches you to ignore it (§3).

**Known, to be improved: re-reading is manual.** Nothing refreshes on its own —
opening the window, changing mode, opening the modal, or the panel's button. So
a window left open for three hours shows the value from three hours ago, while
the agents keep spending. It's the panel's most awkward limitation, since it is
permanently on screen.

The remedy will **not** be a timer — *the moment isn't deduced from the clock*
(§4). Two triggers are enough, and both already exist:

- **the end of an agent turn** (`acp.onTurnEnd`) — the only instant at which the
  quota really moved;
- **the window regaining focus** — the resumption threshold, where the displayed
  value is most likely to be stale.

The one-minute cache stays useful behind them: it absorbs a burst of turns.

*This paragraph is proposed as an amendment to charter §4; it isn't integrated
there yet.*

---

## 2. The four origins

A token doesn't mean the same thing depending on who asked for it. And the
distinction isn't read in the same place for each — that's this module's central
trap.

| origin | what it is | where it's decided |
|---|---|---|
| `terminal` | Claude Code on the command line, outside this tool | the **line**'s `entrypoint` |
| `conversation` | a column — an exchange, someone is on the other side | `entrypoint` + the session registry |
| `execution` | the `MAIN` thread: task resolution, a session, a question asked about a log. Nobody answers, you don't come back to it | same, entry `kind: work` |
| `tool` | throwaway agents — breakdown, titling, commit grouping, capture resolution | **our own registry** (§4) |

The dividing line real use demanded: **`conversation` on one side, all the rest
of the background work on the other.** `execution` and `tool` are two
backgrounds of different natures — one is work that was asked for, the other is
what the tool burns to keep itself standing.

Rust names those four origins and stops there: the wording is the client's job
(§3), which is what lets the screen speak French or English without the
accounting knowing.

---

## 3. Origin is read line by line, never file by file

**That's the bug we paid for, and it was a thousand dollars of wrong.**

A thread adopted from the resume picker (`acp_adopt`) continues an existing
session file. So the file holds both: three thousand answers typed in the
terminal, then ours after them. Measured on this repository:

```
attributing the file to its current owner
   conversation        3,448 answers    $1,030.58     ← wrong
   outside better-vibes  168 answers       $36.54

attributing each line to its entrypoint
   terminal            3,596 answers    $1,053.64
   conversation           20 answers       $13.49     ← right
```

The session registry says what **our share** of a thread is for; it says nothing
about what was in it before us.

---

## 4. Throwaway agents erase their trace — we harvest first

`acp::oneshot` starts an agent, asks a question, kills the process, **then
deletes the session file**. That is deliberate: a one-off analysis has no
business in the list of things we offer to resume.

An unintended consequence: their cost was **permanently invisible**. We were
deleting the evidence. Yet those are exactly the spends nobody ever watches go
by, since they have no interlocutor.

So `oneshot` takes a `label` — the one piece of information the caller has and
we can't guess — and harvests the usage just before erasing, into
`.better-vibes/usage.jsonl`, append-only, one line per model and per agent:

```json
{"at":"…","label":"breakdown","model":"claude-sonnet-5","messages":3,
 "input":12,"write_5m":0,"write_1h":39346,"read":0,"output":415}
```

Labels in place: `breakdown` (tasks.rs), `captures` (tasks.rs), `title`
(conversations.rs), `services` (services.rs), `commits` (git.rs).

**That file is git-ignored**, and it is the exception in `.better-vibes/`, where
everything else is work and goes with the project (§6). The three other origins
are read from Claude Code's storage, which stays on the machine; versioned, the
ledger would be the only one to travel, and after a clone the note would show
everyone's throwaway agents and nothing else — a partial total that reads as a
total. The price is that a fresh clone starts its history at zero: the ledger is
a machine's spend, not the project's.

> **When you add a call to `oneshot`, give it its label.** Without one the spend
> exists, goes out unnoticed, and nobody will ever know where it came from.

---

## 5. The prices

A hard-coded table in `usage.rs` (`price_of`), in dollars per million tokens.
It's an accepted debt: prices change without warning us. We pay it rather than
show raw tokens, because *“better for less”* is the project's thesis and a
thesis can't be checked in a unit you don't pay in.

| family | input | output |
|---|---|---|
| `claude-fable-*`, `claude-mythos-*` | 10 | 50 |
| `claude-opus-*` | 5 | 25 |
| `claude-sonnet-*` | 3 | 15 |
| `claude-haiku-*` | 1 | 5 |

The cache is billed as a multiple of the model's **input** rate:

| | multiplier |
|---|---|
| read | ×0.1 |
| write, 5 min cache | ×1.25 |
| write, 1 h cache | ×2 |

The two durations are distinguished when the file gives them
(`usage.cache_creation.ephemeral_{5m,1h}_input_tokens`), otherwise the total
goes at the short rate — underestimating a spend beats inventing one.

**A model missing from the table is counted and named, never estimated at the
neighbour's rate**: a wrong number costs more than a missing one, because you
don't know it's wrong. The screen flags it with an asterisk and a line.

The computation is done **per model before being summed**. Adding up the tokens
of several models and then applying one rate would give an average price that is
nobody's.

---

## 6. The number that carries the thesis

Cost alone says nothing. Beside it, the screen shows **what those same tokens
would have cost without cache** — all as fresh input. It's the only number that
says what the cache earns, and it's the reason the screen exists.

On this repository, at 1 August 2026: $1,045 real against $7,773 uncached, that
is **86.6% avoided**, with 98.8% of the input served from cache.

---

## 7. Incremental reading

Session files only grow at the end. We keep in memory, per file, the byte where
we stopped and the running total already computed; so reopening doesn't re-read
the twenty-eight megabytes already counted.

Two rules that go with it:

- **we only consume whole lines.** The file may be being written; what we leave
  behind will be re-read on the next pass;
- **a file shorter than at the last read is no longer the same file** — we start
  over rather than add up two different lives.

The command is `async` and the walk is in `spawn_blocking`: a synchronous
command runs on the main thread, which is the window's event loop (charter §10).

---

## 8. What isn't measured

Worth saying, because a dashboard silent about its blind spots reads as
exhaustive:

- **throwaway agents from before this version.** Their files are deleted, with
  no way back. The registry starts the day it was written;
- **the cost of developing better-vibes itself** is counted as `terminal` —
  that's Claude Code on the command line on this repository. It isn't what the
  tool costs to run, it's what it cost to write;
- **subagents** are indeed in the totals (their lines are in the same file),
  simply counted separately for information;
- **no time dimension at all.** Not per day, not per week, no trend — that's a
  refusal, not a gap: see §1.

---

## 9. The Claude plan

`src-tauri/src/plan.rs`. What Claude Code shows under `/usage`: the session
gauge, the weekly gauges, the plan's tier.

**It isn't computed, it's asked for.** None of it is on disk — only
`subscriptionType` and `rateLimitTier` are, in `~/.claude/.credentials.json`,
hence the “Max (20x)” that shows even when the rest fails. The percentages come
from:

```
GET https://api.anthropic.com/api/oauth/usage
    Authorization: Bearer <claudeAiOauth.accessToken>
    anthropic-beta: oauth-2025-04-20
```

That's exactly the call Claude Code makes, on the user's account, from their
machine. We read their token from Claude Code's storage; nothing goes anywhere
else, nothing is logged.

**We never refresh the token.** The refresh token is right there beside it.
Using it would mean rewriting Claude Code's credentials, and the repository's
rule has no exception: *we read its storage, we never write to it*. Expired, we
say so — “restart Claude Code” — and off it goes again.

**The address isn't published**, so it can change without warning. Hence the rule
that governs this whole file:

> **When in doubt, we show nothing, and we say why.**

A wrong quota is worse than a missing one: it answers “yes” to *can I keep
working?*. Every possible failure — no account, expired token, Anthropic
unreachable, an answer of an unexpected shape — returns a reason code in its
place, never a zero nor an empty gauge. Rust returns the **code**, the catalogue
holds the sentence (§3).

Two reading choices that follow from that:

- **we read the `limits` array**, not the fields named beside it (`five_hour`,
  `seven_day`…). It describes itself — `kind`, `group`, `percent`, `severity`,
  `scope` — so a limit that appears tomorrow will show without us touching the
  code, and an unknown `kind` is rendered under its raw name rather than
  disappearing;
- **the alert colour comes from `severity`**, never from a threshold we'd
  invent. The service is the one that knows when a limit becomes a human matter.

Finally, **two separate commands**: `usage_read` and `plan_read`, two calls, two
sections. If the network goes down, the local measurement stays whole — and vice
versa.

### Two views, one source

The quota is read in two places — the side panel (`Quota.tsx`) and the modal —
but **asked for once**, by the `src/store/plan.ts` store: one-minute cache,
shared call, subscribers notified. One thing isn't asked for twice because it is
shown twice.

The same fact doesn't take the same shape depending on where it is: “All models”
in the modal, “Week” in a three-hundred-pixel panel. Both wordings live side by
side in `LIMIT_KEYS`, so they can't drift apart.
