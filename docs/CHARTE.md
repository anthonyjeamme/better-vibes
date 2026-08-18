# Charter

The project's reference document. Decisions are settled against this text.
It is not frozen: we amend it explicitly, we never work around it in silence.

Last revised: 14 August 2026.

---

## 0. Context

An exploration project. Stated goal: to innovate on the shape a development
workstation should take in the age of agents — not to ship a product.

The concrete trigger: on a complex game editor (Tauri/React), work happens today
across three parallel chats — *HUD editor*, *level editor*, *small bugs / QoL*.
Time isn't lost in the code. It's lost deciding **which chat to write the next
task in**, remembering where things stood, and fearing that two chats will edit
the same thing.

A scratch text file serves as the queue. It's the most effective component of
the current system, because it costs nothing.

---

## 1. Thesis

> **Human attention is the only scarce resource.**
>
> It is spent up front, on intent, and on what cannot be automated. Never on
> ferrying information around, never on routing.

Three corollaries, from which everything else follows.

**We validate intent, not the diff.** Reading five lines of intent *beforehand*
costs a hundred times less than reading four hundred lines of diff *afterwards*.
The human checkpoint moves upstream. That is the way out of the review
bottleneck — not by reading faster, by reading earlier.

**We ask for tasks, not conversations.** Routing between chats exists only
because context is locked inside the chats, which makes them non-fungible. Move
the context up to the project and the workers become interchangeable again; the
question "which one knows best?" no longer has an object. A long chat isn't more
competent, it's more contaminated.

**The machine proposes, the human promotes.** One gesture, repeated everywhere:
memory, domains, footprints, task framing. Nothing structural installs itself.
This is the dam against drift — a self-maintained taxonomy turns to mush in
three weeks.

With its test for application, which says *when* the machine may act alone:

> **We automate what a single click undoes, never what is paid for in lost
> work.**

This is a cost asymmetry, not a precautionary principle. A missed suggestion
costs one click; a wrong action costs real work and the trust placed in the
tool. Three cases already settled by this rule alone: never archive a project on
its own, never launch a dependency install on its own, never cancel a running
task on its own.

And a clarification that keeps it from becoming asceticism:

> **Our business is to manage attention, not to reduce it.**

A long list you enjoy scrolling is **chosen** attention; a refresh button is
**stolen** attention. The test is never how much is displayed, it's who decided
to spend it. Corollary, to be held against our own principles when they overrun:
**a rule that removes a pleasure is a bad rule**, however coherent.

---

## 2. Two modes, one flow

**Conversation mode** — thinking. Brainstorming, questions, architecture
exploration, "why does it work this way". The output of a conversation is
**tasks**. This is the product's central gesture.

**Workshop mode** — doing. A queue, states, anonymous workers. You don't talk to
an agent: you put work down.

The link runs both ways. An ambiguous task **comes back up as a question** and
lands as a request for a ruling, never as an off-target diff.

The mistake of today's tools is to collapse both modes into a single chat box.
Both come out mediocre.

### Whoever understood writes it down, someone else executes

Today, the agent you've just been thinking with starts editing immediately. Two
things are lost at once: **the interlocutor** — it has gone off to work, you can
no longer think out loud — and **the record**, since what you understood stays
in the thread and evaporates. Everything is now-or-never. This is a direct cause
of the three parallel chats in §0.

The separation is therefore not a constraint to remove, it's the useful moment:
**having to hand over forces you to articulate.** If the same agent carries
straight on, nothing is ever written, the agreement stays implicit, unverifiable,
and lost tomorrow.

> **The task is the minutes of the conversation.**

A more down-to-earth reason: a long discussion is full of abandoned options and
rejected paths. An agent that executes after reading all of it reopens settled
questions or implements a variant you'd ruled out. **The context that helps you
explore hurts you when executing.**

This is not "the conversing agent does nothing": it's the one that understood,
so it's the one that **writes** the tasks — it's the only one that can do it
well. It proposes them, the human removes, adjusts, validates. If turning a
discussion into five tasks required five hand-written briefs, nobody would do
it: invariant 4 applies here too.

**Fork or new session?** Both, but not on the same footing. A conversation
produces two things of different natures: **knowledge** — what was learned about
the code, the files already read — and **decisions**. Knowledge can be
inherited; a fork starts warm and reuses the prefix cache. Decisions get
written down.

**Measured, 2026-08-05, so nobody has to take it on faith.** A fork's first
call: 188 913 tokens read from cache, 3 104 written, 2 fresh. The parent's turn
twelve seconds earlier had read 187 462 — the child landed on its entries. Only
the brief is paid at write price; the whole inheritance comes back at read
price, about a tenth.

Two things to know before re-measuring, both of which cost an hour the first
time. `session/fork` **copies the parent's session file** and appends to it, so
the child's file contains the parent's turns too: comparing the two files and
keeping only the timestamps unique to the child is what isolates the fork. And
the entry cache is keyed by **request prefix**, not by session — which means the
announced tool list opens that prefix. Removing one tool from a child (we did,
to enforce "a fork does not fork") invalidates everything after it, and the
whole inheritance goes back to full price. That rule now lives at call time
only.

> **The brief written in the task is the truth; the fork is only a comfort.**

If a task only works after a fork, it isn't a task, it's a continuation: not
replayable tomorrow, not resumable after a restart, not readable by a human.

One escape hatch, otherwise the rule becomes ceremony: **if it takes longer than
the conversation, it's a task.** A one-line correction is made on the spot.

**Tasks born from a thread stay visible beside the thread.** Handing over is
only bearable if you can see what you handed over. The conversation therefore
keeps, in its margin, the list of tasks it produced, with their state. This is
not a dashboard: it's **the shared referent that makes shorthand possible**.
"And the HUD one, how's that going?" only makes sense if the thing is there, in
front of both parties — the same requirement as focus in §3. A reference
inserted into the thread carries the task itself — its brief, its state, its
result — never its title copied out as text.

Feedback is pulled, never pushed: a task that finishes changes state in the
margin, it does not invite itself into the conversation in progress (§7).

### A conversation has several doors

The above describes a conversation's **exit**. It also needs an entrance,
otherwise it stays a place you travel to — and it's the human who carries the
context there: "about commit 4780425…". That's the re-entry tax of §8, paid at
home.

So **any displayed element can open a conversation**: a commit, a file, a
capture, a task, a warning, a log. With two levels, and the second one is
earned:

- **the question** — one shot, asked on the object, answered on the spot. No
  session, no thread, it leaves nothing behind. This is what's needed most of
  the time;
- **the conversation** — when the answer opens something up, you **promote** the
  exchange, carrying the object and the questions already asked with it.

Again the single gesture from §1: the machine proposes, the human promotes.
Capture → task, local memory → global memory, question → conversation.

**The object travels, never its title.** A question about a commit carries its
diff; about a file, its path and its size; about a warning, the file it names.
Otherwise you're copying context by hand, which is to say you're back where you
started.

#### Why several conversations don't take us back to §0

The affliction of the three parallel chats was never their **number**, it was
their **non-fungibility**: each held what the others didn't, so you had to
choose where to write. §1 already says it — routing exists only because context
is locked inside the chats.

That pattern is now dismantled: the situation is injected, the notes are
injected, memories and work live in files in the repository. Hence the invariant
that replaces any limit on number:

> **A conversation never holds anything exclusively.**

As long as it holds, conversations can be as numerous and as local as you like.
Everything we've built — situation, notes, domains, files — only makes sense in
order to make them **disposable**.

And this settles the founding friction better than a single thread would: you
never again ask "which conversation do I write this in?", since the answer is
always "here, where I am". **Locality is the routing rule**, and it costs no
decision.

Hence the shape:

- **a conversation is ephemeral by default** — you talk where you are, it leaves
  nothing behind, and that's fine;
- **what deserves to survive is promoted** — into a task, a decision, a memory.
  It moves up a level and leaves the place where it was said.

The risk then changes nature, and it must be named: it's no longer routing, it's
**loss** — something said in a local conversation, that mattered, and that
nobody promoted. The remedy is already written: the end-of-conversation harvest.
It simply stops being a convenience.

---

## 3. The eight objects

### Domain

An area of the product. *HUD editor*, *level editor*, and an overflow lane for
the rest — a faithful reproduction of the real organisation, not an invented
abstraction.

Carries: its files, its memory and decisions, its tests, its tasks.

**The domain is the footprint.** This is the pivot of the whole system: two
tasks from different domains run in parallel without anyone thinking about it,
two tasks from the same domain are serialised. The human organisation and the
technical safety are the same division — we don't have to choose.

The domain also serves to **focus**: see everything, or see only one module.
These two uses — attention and conflict — arrived separately and name the same
object. Hence the legitimacy test:

> **A category is legitimate only if it is both a place of attention and a place
> in the code.**

This test rules out divisions that seem natural and would wreck the system.
*Bugs / features / debt* is a place of attention but corresponds to no file
area: unusable as a footprint, therefore no parallelism possible. *HUD editor /
level editor* passes both.

#### Domains drift, so they need maintenance

A division that's right today becomes wrong as the code moves. A background
review watches for that drift, on **three conditions** — without them, it's the
self-maintained taxonomy we forbid ourselves:

1. **it works on measurements, not on meaning.** The files touched by each
   closed task are known: if one domain's tasks regularly touch another's files,
   the drift is a **fact**, computable without a model. The model only steps in
   to name and phrase it;
2. **it proposes, it never applies** — split, merge, move a task: as a signal,
   like everything else;
3. **it fires on evidence, not on a clock.** A detector that speaks every day
   teaches you to ignore it. After a closed task, if there's anything to say.

A corollary to own: **per-domain memory is only worth it if domains are
stable.** Re-dividing forces memories to be moved — a real cost, and one more
argument for making the creation of a domain a deliberate act.

### Subject

A piece of the application the human decides to keep an eye on. *The subject
bar*, *compaction*, *the release flow* — narrower than an area of the product,
wider than a task, and worth following, documenting, and remembering a few
sentences about.

**The missing scale.** A domain lasts as long as the project, a task is over in
a few hours, and in between live the things we build over weeks. Nothing named
them.

**The human creates it, always.** Nothing detects a subject and nothing proposes
one. It is the gesture of §1 in its purest form: a subject exists because
somebody declared that *this* deserves attention.

**A subject owns nothing.** The other objects designate it — a conversation
carries its identifier, a task inherits it from the thread it was born in. The
reverse, a subject holding its tasks, breaks the day a task belongs to two
subjects, and that day always comes. Deleting one therefore breaks nothing: what
pointed at it loses its bearing, and that is all.

Then the distinction that keeps it from being a second domain, which it
otherwise resembles line for line:

> **The domain divides, the subject gathers.**

A domain is disjoint and exclusive because it is the footprint — it's what stops
two tasks planing the same plank. A subject overlaps freely: it crosses several
domains, a file belongs to as many subjects as you like, and it is therefore
**never a lock**. The legitimacy test above — both a place of attention and a
place in the code — belongs to the domain alone: it exists to protect
parallelism, in which the subject takes no part.

A subject carries: a **name**, which *is* the instruction — "stay on the
subject", "that's another subject", nothing to translate between what's on
screen and what the agent must hold; a **scope** written by hand; **what has
happened under it**, derived from the tasks that carry it and never declared; a
**memory**; and a **document**. The memory is promoted, the document is written
freely by the agent — the rule that separates them, and its reason, are under
*Decision* below.

The scope goes at the head of every turn of the thread that follows it, and
**recentres without forbidding**. A thread that refuses flatly loses what was
just said: it says it in one sentence, files it elsewhere, and comes back. There
is no barrier here — only an instruction — and claiming otherwise would promise
what we cannot deliver.

**A subject sleeps, it does not die.** Its end belongs to the human and to
nobody else: reopened six months later for a bug, it is doing its job. So we
never ask "are you closing it?", and the list tolerates a dozen dormant ones
without sorting or shortening them (§4). This is why the word is *subject* and
not *workstream*: a workstream promises an end, and will end up demanding to
know when it comes.

**A capped thread stays disposable.** The subject does not make conversations
non-fungible again (§2) — everything durable lives in files: the memory, the
document, the tasks. The thread reads them, it never holds them. And "open the
subject", which lands on the thread already attached rather than opening a
second one, is a convenience, never a routing rule. You still speak where you
are.

### Task

A unit of work. May have subtasks. Belongs to a domain, carries a footprint, and
**must carry its method of proof**.

Capturing a task is free: a badly written line, no domain, nothing else, is
accepted as is. Refinement comes later. Any friction at capture sends the user
back to their text file within the week.

**Decomposition is the most critical point in the system.** It is the only place
where a vague intent becomes executable units, and everything downstream
inherits from it: the footprint hence parallelism, progress hence closure,
framing hence quality. A bad split poisons the entire chain and no downstream
mechanism recovers from it.

**The subtask boundary**, to be held strictly:

- *legitimate* — the parent is a **goal** whose progress must be readable:
  "inspector rework, 3 of 7";
- *illegitimate* — these are the agent's internal execution steps: read the
  file, edit the component, run the tests. That's its plan, not your work.

The test: **a subtask must be closable independently and must mean something to
the human.** If you wouldn't know what to check when it ends, it's a step, not a
task. Without this rule, decomposition dumps the agent's internal plan onto the
board — forty lines to follow, and back to the babysitting we set out to remove.

### Understanding

The formalised ritual — what is done by hand today in every chat: give context,
check the agent understood, check its proposal isn't off the mark, let go.

Before any execution, the agent returns, read-only: what I understood, what I'm
going to touch, how I'll prove it's right, what I'm unsure about. The human
validates or corrects **in one gesture**.

This is the only screen allowed to be polished. Everything else is plumbing.
This is where the human adds value, so this is where the care goes.

### Proof

A task doesn't end without proof. Two kinds, both legitimate:

- **Automatic** — test, build, lint, bug repro, absence of errors in the logs.
  Hard rule: **the agent doesn't come back before it's green.** It loops on its
  own. That's what takes the human off the critical path.
- **Human** — the feel, the look, the game feel. Irreducible on a game editor.
  This isn't a failure of the system: `human validation required` is a permanent
  and legitimate state.

A counter-intuitive but realistic consequence: **the validation harness matters
more than test coverage.** Tests cover the regression surface; they will never
tell you whether a HUD is readable in combat. So when a task moves to human
validation, the system launches whatever is needed, puts the human in front of
the right screen, says what to look at and shows before/after. One click, you
rule, it moves on. You don't read code: you look at the game.

#### The report is structured, never prose

A major flaw in what exists, and the one that hurts most day to day: the agent
stops, there really is something to test, but it's **buried in a long, dense,
unreadable message**. The most important information in the cycle is hidden in a
paragraph. You have to read it three times to extract a list the agent should
have produced directly.

So a task never returns text. It returns **fields**:

- what changed — files touched, one sentence;
- automatic proof — commands run, result, green or red;
- **for you to test** — an ordered list, one line = one action + one expected
  result, checkable. Empty if there's nothing to test, and say so explicitly;
- what I'm unsure about;
- blocking questions.

"Is there anything to test?" must be answered by **a field**, not by careful
reading. An empty field is an answer; ambiguous prose is not.

Hence the general principle, which holds for the whole application:

> **The model produces data. The client produces the display.**

No markdown dumped into a bubble. Components: a checkable list of tests, a diff,
a table of files, a build state. That's what makes information scannable instead
of unreadable — and it's possible precisely because we impose an output schema.

### Decision

Project memory. A session *proposes* an entry ("we use X because Y"), the human
**promotes** it from local to global, and it is then injected into its domain's
context.

This is the end of "I'm explaining the same constraint for the fifth time". And
it's the validation step that makes the difference: automatic memory is
precisely what fails everywhere else.

#### Five layers, and a scoped injection

| level | contents | injected |
|---|---|---|
| **user** | how we want to be worked with — rare, very stable | always |
| **project** | cross-cutting conventions, architecture decisions | always |
| **domain** | what is only true here | only if the task is in it |
| **subject** | what working on this piece has taught us | only under its cap |
| **traces** | tasks, captures, logs | never in full, searchable |

The injection **scoped by domain** is what sets this model apart from classic
agent memories, always global and always present. One domain's conventions have
no business in the context of another's task. Consequence: the total can grow
with the number of domains **without ever inflating a single context** — the
division does the sorting for us, exactly as it does for parallelism.

The **subject** level is the same mechanism one notch finer, and it is the one
that has a chance of actually filling up: it is written where the work happens.
A closed task under a cap is the moment the agent knows something the next one
would have to rediscover — so that is where the entry is proposed, and where the
human takes it or leaves it. A memory level with no moment that writes to it
stays empty, however well specified.

#### Bounded, and refusing rather than degrading

Each level has a budget. When a write would exceed it, we **return an error**
instead of silently dropping entries: you must consolidate or remove before
adding.

An unbounded memory isn't a memory, **it's a log** — nothing stands out any
more, so nothing is of use. And a bounded memory makes promotion *rare*, hence
meaningful; an infinite memory makes it free, hence worthless.

The refusal has a second, unexpected virtue: when a fact no longer fits in a
domain, the question isn't "what do I delete?" but **"at what level is this fact
true?"**. A fact that overflows is often a project fact filed in the wrong
place. And a fact true in two domains **moves up to the project, it doesn't get
duplicated** — otherwise we reintroduce the double-representation tax of §8.

#### Injected or readable, and who is allowed to write it

> **What is injected is promoted. What is read on demand is written freely.**

An injected line is paid on every turn and steers everything that follows: a
wrong one contaminates the whole conversation downstream. It therefore goes past
the human, and that validation step is what makes this memory work where
automatic memories fail everywhere else. A document is read when somebody needs
it; a wrong line in it costs one reading. So the agent writes documentation on
its own — it is the one that knows what would have helped it — and only
*proposes* memory.

The boundary is not about length. A three-line memory and a forty-page document
differ by **when they are paid**, not by how much they weigh.

Consequence: documentation is not a memory level and has no row in the table
above. It lives in `docs/`, in the repository, versioned — the catalogue is git,
not a registry of ours (§6).

### Situation

What is true **right now**: two tasks running, one waiting for validation, the
site answering on 3000, the API stopped, three unsorted captures, and the domain
the human is focused on.

**Situation is not memory, and the distinction is our sharpest difference from
conversational agents.** A conversation agent has no state of the world outside
its thread. We own the tasks, the processes, the ports, the captures — we are
the only ones able to tell the agent what is going on.

A property that changes everything: **situation isn't stored, it's derived.** It
is recomputed from the task files and the supervisor. It therefore can never be
stale, nor contradict reality, nor need curating. A memory lies when you forget
to update it; a situation, never.

**Where to inject it.** Memory goes in the system prompt, frozen at session
start — which preserves the prefix cache. The situation must be fresh every
turn: it therefore goes **at the head of the turn**, inside the message, where
caching doesn't happen anyway. Fifteen lines are enough, and the agent stops
asking "which service?", "which page?", "is it running?".

> **A conversational agent remembers. This tool knows where things stand.**

#### Focus is not the state of the machine

The above describes the state of the workstation: what's running, what's
waiting. It doesn't say **what attention is actually on**. Focus is derived from
real actions — density and recency of commits, open tasks, captures written —
and answers three questions: what we're working on, at what stage (the ratio of
feature commits to fix commits says it well enough), and what has been left
open.

The test isn't "is the information displayed" but:

> **Can I speak in shorthand and be understood?**

*That*, *there*, *we*, *this thing*. The injected block must read like what a
colleague in the room knows, never like a dashboard. An agent that loses its
sealed-chat reflexes — "which project are you talking about?" — is the only
result that counts here.

**Facts are always true and free; prose is generated.** So we display the
description next to the facts it comes from, never in their place. Prose that
goes off the rails is caught by looking at the column beside it.

#### What the agent knows must be visible

A discreet line above the input field, listing what the agent has in mind. On
one strict condition: **it lists only what is actually injected.** A line that
promises more than what is sent is worse than no line at all — you'd be speaking
in shorthand believing you were understood.

### Workbench

Carries a checkout, a build cache, a port range, supervised processes, and the
right to occupy the human's screen. **Scarce, and allocated.**

Founding distinction: **writing is nearly free, executing is expensive.** An
agent editing text needs nothing — you can have six. But a Rust build takes a
lock, a dev server takes a port, the editor takes the GPU, and a human
validation takes the screen and the eyes.

So the scheduler manages **two distinct pools**: checkouts, plentiful and cheap;
workbenches, scarce. Hence a task state that falls out for free: *waiting for a
workbench*.

The **domain** answers "who may write here". The **workbench** answers "who may
run right now". Two questions, two mechanisms, one scheduler.

**The agent doesn't prepare the environment, the workbench does.** Installing
dependencies, building, launching, allocating a port: it's mechanical and
deterministic, so it has no business in a conversation — we'd be paying tokens
for an `npm install` and losing track of who did what. The agent writes code and
returns proofs; the workbench provides ground that works.

---

## 4. Lifecycle, closure and thresholds

```
   captured
      │            (scribble accepted as is)
      ▼
   framed ─────────────────► question ──┐
      │   understanding          ▲      │  (ambiguous: goes back up
      │   to validate            └──────┘   into conversation mode)
      ▼
   ready ──► waiting for a bench ──► running
                                        │
                                        ├──► blocked
                                        ▼
                                      proven
                                        │
                     ┌──────────────────┴──────────────────┐
                     ▼                                     ▼
             automatic proof                   human validation required
                     │                                     │
                     └──────────────────┬──────────────────┘
                                        ▼
                                    integrated
```

Integration is a human act. Always.

**Validation is not binary.** The moment of validation is the most fertile in
the cycle: you're in front of the product, actually looking at it. Three things
come out of it at once — this is fine, this isn't, *and I noticed eight other
things along the way*. So the validation screen must offer, next to "done":
**reopen**, and **pour in what else you saw**, which goes back out as a capture
and then into decomposition. A validation that can only say yes or no loses the
richest harvest.

### Closure and progress

When juggling, **nothing visibly ends**. Things dissolve: you move to the next
thing and the previous one evaporates without any moment marking "this is
finished". Hence the feeling of wading even when you're genuinely moving
forward, and the difficulty of answering "where am I?".

What's missing isn't a game layer. It's **punctuation**. The state machine has a
terminal state; we never celebrate it. Four elements, in order of value for
effort:

- **The day's log** — the list of what was actually closed, append-only, derived
  from state transitions, hence requiring no input at all. A list of **things**,
  never a number: "4 tasks closed today" is already a measurement. And those
  entries stay **consultable** — being able to reopen what it was, what changed,
  the proof that closed it. A ticked box gives you nothing; work you can look at
  again does.
- **The closing gesture** — a brief, deliberate mark at validation. One second.
  Today a finished task *disappears* from a column, which is the opposite of an
  accomplishment.
- **A goal's progress** — a large task and its subtasks, whose advancement is
  **derived** from what is closed, never self-declared. "4 subtasks left out of
  7" describes the state of the *work*, not a performance: it's an orientation,
  not a score.
- **The end-of-session summary** — on closing: what moved while you were here,
  enumerated. It closes the loop instead of leaving it dangling.

The rule that holds them together:

> **We don't measure the person. We show finished work.**

The reasoning is about motivation: as soon as a number appears, it becomes the
object of desire in place of the work — extrinsic motivation. You optimise the
number, not the thing. And the day the number stalls (a hard patch, a long task,
an interrupted week), the measurement becomes punitive while claiming to
encourage. Satisfaction must come from the finished thing itself.

Hence the dividing line:

- **never a measurement of the person** — score, velocity, daily total, streak,
  levels, badges, leaderboards. A streak punishes absence and turns the tool
  into an obligation;
- **describing the state of the work is allowed** — what's left on a goal
  answers "where am I", not "how much have I produced".

And above all: **never measure activity** — messages sent, tasks launched,
agents busy. This is the trap of agentic tooling, quantified in §1: +98 % of PRs
produced for roughly +12 % of value delivered. A tool that congratulates you for
launching a lot trains you to launch a lot. A tool that counts only closures
trains you to finish.

### The three thresholds

Closing a task is only one special case. There are three moments when the human
looks up:

| threshold | triggered by | question | register |
|---|---|---|---|
| **resume** | the gap since last activity | what do I pick back up? | state |
| **switch** | the end of a task | do I continue or change? | ruling |
| **stop** | a gesture — closing, or asking for it | what made the day? | narrative |

These aren't three features: **it's a single state, read three times.** The
material is the same — tasks to validate, uncommitted changes, unpushed commits,
unsorted captures, recent commits, running task. Only the framing changes. The
convergence is in fact the sign that the object is right: the resume card, the
situation and the day's log had been thought out separately and name the same
thing.

Hence the general rule:

> **We speak at the thresholds, never during the flow.**

**The moment isn't derived from the clock.** "Morning" doesn't mean eight
o'clock: a resumption is recognised by the interruption that preceded it, at two
in the morning as much as at nine. And stopping can't be guessed at all — it's a
gesture. We are not allowed to ask "are you stopping?".

The register dictates the form, and ignoring it would make the same data harmful
at both ends. At resumption we're looking for **appetite**: so yesterday's
thread, not yesterday's debt, and above all not a sort by urgency. At stopping
we're looking for a **feeling**: so not the inventory of what's lying around,
but **one closable thing, or nothing** — with the explicit right to say *the day
is already a good one, here's what you did*. At ten at night, inventing a task to
finish on a high is the opposite of a service rendered.

**Switching is configured, not inferred.** A project — or a task — is in
*exploration* or in *consolidation*, and that is **declared**. In exploration,
the end of a task proposes the neighbouring openings: wandering off-topic is a
method, doing something else gives you ideas, and the tool must serve that
instead of marching you back into line. In consolidation, it proposes what's
left to close that subject, and nothing else. Guessing on the human's behalf
would make the tool a judge of how they work.

What closes a loop: the openings you deliberately leave behind **are captures**.
The closing gesture therefore asks "what did this open up?" — already planned
under non-binary validation — and what you sow while finishing becomes the
lateral fuel for next time.

Finally, **the end of a conversation is a threshold too**: it produces tasks
(§2). Every unit of work ends with a harvest. It's the same shape everywhere.

### Desire and upkeep

Two unrelated things easily get confused under the words "left to do":

- **what draws you in** — the long list of features and ideas. It's a horizon,
  it gives you goals, and watching it shorten is a pleasure in itself;
- **what demands of you** — uncommitted, unpushed, unsorted, to validate.
  Upkeep, not goals.

Confusing them leads to hiding the list to "protect attention", which would
remove precisely what makes you want to open the tool. So:

> **The list is never hidden, never shortened, never sorted on the human's
> behalf.**

It is complete and available at all three thresholds. The moment changes only
**the line said above it**, never what is reachable below.

And since the pleasure comes from watching it empty, **you must see what came
out of it**: closed tasks stay visible, grouped by day, at the bottom of the
same list. The day's log is therefore not a separate view — **it is the bottom
of the list.**

---

## 5. The invariants

This is what makes a system rather than a to-do list.

1. **No task runs without validated understanding.**
2. **No task ends without proof.**
3. **Two tasks with overlapping footprints never run in parallel.** We don't
   arbitrate conflicts: we prevent them. Branches are the safety net (undo,
   review in isolation, replay), not the answer to conflict.
4. **Capture costs nothing.**
5. **A hard cap on in-flight tasks.** Without it, we replace "juggling three
   chats" with "drowning under fifteen diffs to validate". That would be a
   regression.
6. **Nothing runs outside a workbench.** No agent launches a process directly —
   it asks the supervisor. Otherwise: orphaned processes, ports squatted by dead
   servers, and an agent unable to tell whether what's running is its own.
7. **Nothing arrives as free prose.** Every report is structured and rendered by
   the client. What there is to test is a field, never a paragraph to decipher.
8. **Whoever understood writes it down, someone else executes.** A conversation
   doesn't set to work: it produces tasks that carry their brief. What isn't
   written in the task doesn't exist.

---

## 6. Work lives in files

**An architecture decision, taken, binding:** the state of the work — domains,
tasks, decisions, footprints — lives in files **in the repository**, versioned
by git, readable and editable by hand.

Not in a database tucked away in an application folder.

Intended consequences:

- the history of decisions follows the branches;
- any agent can take part without going through our UI;
- no prison inside our own tool;
- the scratch text file is literally version 0 of the format.

This is what deserves the name protocol. And we must be precise about the word:
this isn't a network protocol, it's **a data model, a state machine and
invariants**. ACP already standardises *client ↔ agent*; what's missing, and
what is our layer, is *client ↔ work*.

### The supervisor

Sole authority over everything that runs. Owns the processes, their lifecycle,
their ports, their logs, their health, and the worktree they run from.

Exposed to the agent through explicit tools: list the services and their **real**
state, start on a given workbench, stop, restart, read the logs from a given
moment, query health.

Two unanticipated benefits, to be exploited:

- **logs are a source of proof** — "the server started, no errors during the
  run" is verifiable by the agent alone;
- **crashes loop back** — the server dies after a change, the proof fails, the
  agent goes back to work without having disturbed anyone.

No hard-coded port, anywhere. Each workbench receives a range, injected through
environment variables.

---

## 7. What the philosophy imposes on the interface

It isn't free: it follows. Four surfaces, and only one by default.

**And one duty that isn't a surface: never make anyone wait for nothing.** Much
of the time spent working this way isn't spent working — it's spent waiting, and
above all wondering *what to look at* while waiting. That is a cost the tool
creates and therefore owes. Concretely, three refusals. A thing that finishes
comes to find you; you don't go and poll it. A screen never shows a state
without saying what it now expects of you — a grey button that lifts is not an
announcement. And nothing blocks a person who could be moving on: whoever wants
to floor it can floor it.

> **Waiting has to be earned. Idle waiting is a defect, like a crash.**

This is what tells apart two designs that both "work". A verdict you have to go
and ask for and a verdict that arrives are not the same tool, and the difference
is not comfort — it's the number of things a human can hold at once.

**The default screen is not a conversation, it's what is waiting for the human.**
Sorted by "who is blocked on me". You no longer choose where to look — the
system says.

```
┌─ better-vibes ─────────────────────── game editor ─┐
│                                                    │
│  YOUR TURN  (3)                                    │
│  ◆ framing to validate  HUD · health bar flickers  │
│  ◆ to test              LEVEL · snap to grid       │
│  ◆ question             HUD · what happens if… ?   │
│                                                    │
│  RUNNING  (2)                  ── benches ──────   │
│  ▸ HUD    inspector rework  ▓  1 · build (LEVEL)   │
│  ▸ LEVEL  undo/redo         ░  2 · free            │
│                                                    │
│  WAITING  (4)             in-flight cap: 5 / 6     │
│  ○ QoL   duplicate shortcut   ⚠ HUD footprint      │
│  ○ QoL   truncated tooltip                         │
│                                                    │
│  [ + capture ]                     [ conversation ]│
└────────────────────────────────────────────────────┘
```

The three other surfaces:

- **understanding** — the polished screen. Five lines, two keys: validate,
  correct;
- **the validation harness** — a split screen: on the left the list of tests to
  perform, checkable, one line per expected action; on the right the thing
  itself, launched and ready (the editor, the page, the screen concerned). You
  tick as you look. Verdict at the end. Never a wall of text to decode before
  knowing what to do;
- **the conversation** — reachable, never by default. You think there, tasks
  come out of it, and those stay visible in the margin of the thread (§2).

### An asynchronous result never confiscates the screen

A direct consequence of parallelism: results arrive when they arrive, almost
always while you're doing something else. An interface that rewrites itself
before your eyes decides on the human's behalf when they must deal with it —
exactly the flaw we hold against today's tools.

The shape is therefore **in two beats**, always:

1. **a discreet signal that waits** — in yellow, the colour of *your turn*, at
   the place concerned, without moving anything;
2. **a dedicated surface when the human chooses to go there** — a modal, which
   puts you single-tasking for the ruling.

The modal isn't a fallback: the moment of a ruling is precisely when attention
is worth something, and it deserves everything else to be isolated.

Corollary: **nothing opens by itself.** An analysis that finishes, a task that
concludes, an agent that asks a question — all produce a marker, never a popup.

And the two anti-rules, worth more than ten mockups:

**We never dump raw logs on the screen and call it observability.** What matters
is always: what changed, what's running, what's breaking, what's waiting for a
ruling.

**We never dump an agent's message as is.** Every field of the output has its
component. A list of tests is a list of checkboxes, not a paragraph of markdown.
If you find yourself reading to find the information, the client hasn't done its
job.

One OS window = one project. Position, layout, open files belong to the project:
you reopen and you are physically where you left off. Humans navigate by place.
And stable names and colours per task, because that's what makes twelve things
recognisable at a glance.

### No gesture waits for the disk

A quarter of a second between a click and its effect doesn't read as slowness:
it reads as doubt. You look to see whether the click registered, sometimes you
do it again, and meanwhile you've dropped what you were thinking about. It's the
same theft of attention as the window that opens by itself, more insidious
because it's too brief to name. The whole thesis of this tool is to protect
attention; the micro-wait eats it where nobody is watching.

So: **the screen changes on the gesture, the disk follows after.** We write the
state locally, fire the call without awaiting it, and don't use what it returns.

This holds only for gestures **that cannot be refused** — closing, renaming,
colouring, reordering, opening a tab: at the end there's only a file write, not
a ruling. A gesture that can fail in a way that concerns us — pushing to a
repository, starting a service, reading a session we haven't read yet — keeps
its wait, and that wait is shown.

The price is explicit: the client must know the rule the server applies, since
it displays the result before having asked for it. A rule in two copies is a
debt; we pay it here willingly, and we mark it in the code on both sides.

Corollary on the Rust side: a command that blocks its thread is a micro-wait
waiting to happen. See §10.

### A wait never hides in another window

The exact inverse of the micro-wait, and worse: the wait you can't see. Zed, a
window that stopped responding, ten minutes lost — the cause was a file picker
open **in another Zed window**, out of sight. Nothing was broken, nothing said
so.

Our native pickers are in the clear: they run off the main thread and without a
parent window, so they block nobody. But the shape of the trap lies in wait
elsewhere, because we have exactly what it takes to reproduce it: **one window
per project**, and things that wait for a human answer — an agent permission, a
push modal, an `ask`.

The rule is therefore: **whatever waits for an answer must be visible from the
place where the block is noticed.** Two ways to hold it, in this order: don't
block (it's almost always possible — §7, an asynchronous result never
confiscates the screen); and failing that, say *where* the wait is, from the
window suffering it. Software frozen with no explanation is the one state we
don't allow ourselves.

---

## 8. Renunciations

Owned. Reopening them requires amending this document.

- **No code editor.** Years of work (LSP, tree-sitter, debugger, extensions) on
  ground already won by Zed, JetBrains and VS Code. "Open this file in my
  editor" is a one-hour feature. We're building the cockpit, not the workshop.
- **No project management.** No sprints, no estimates, no assignment, no
  burndown. Priority, dependency, footprint. Nothing else. Beyond that we're
  building Jira, and that's the death of the project.

  The exact formulation of the divide: **planning is not doing.** A management
  tool serves to plan and to report to others. This one serves to do. The
  friction people feel doesn't come from both existing, it comes from the
  translation done by hand between the two.

  Hence the temptation of the "one app", and its two readings. **The trap**: an
  application that owns everything — tasks, editor, browser, terminal, tracking.
  You rewrite badly what exists elsewhere and the scheduler never sees the light
  of day. **The right reading**: own the *backbone* — the model of the work — and
  let the rest plug into it. That's already the decision of §6: work lives in
  files in the repository, readable by anyone.

  > **One single source of truth, several views, never double entry.**

  The day a third party needs to see the work, we'll produce a view for their
  tool. It will be a **projection** generated from the backbone, never a second
  source kept up to date by hand.

  The three taxes this removes, and that no merging of applications removes:
  **routing** (deciding where a thing goes), **double representation** (being
  the synchronisation mechanism yourself), **re-entry** (reloading the context
  at every boundary).
- **No unvalidated automatic taxonomy.**
- **No chat as the main screen.**
- **No model lock-in.** ACP, so the agent is replaceable.

---

## 9. Unresolved tensions

To be kept open and visible, not papered over.

**The cost of validation against the original motivation.** Invariant 1 says we
validate every understanding. With twenty tasks, you validate twenty
understandings — we've replaced one chore with another. A lead: a risk
threshold. Small footprint, automatic proof, well-known domain → self-framing, it
goes on its own. Large or sensitive → past the human. It remains to define "low
risk" without guesswork. **No solid answer to date; this is probably the next
real question.**

**Long-lived domains against disposable tasks.** Domains accumulate memory and
know their ground, but a long memory drifts and runs into context limits.
Testable: does "compaction + promoted decisions" hold up over three weeks?

**The real ceiling on parallelism.** On this project, only one dev server can
hold a given port and Rust builds serialise on the `target` lock. The real
ceiling is probably 1 to 2 workbenches, for 3 to 6 checkouts. To be measured,
not assumed — it changes the product's centre of gravity.

**The subject, which has served nobody yet.** Built on 6 August, amended into
this document on the 14th — and in between, on the very project that built it,
`subjects.json` was back to empty by the following night, no thread carries a
cap and no task carries one either. Two more surfaces were built on top of it
regardless, which is exactly the embroidery its own task forbade until it had
proved useful. The hypothesis written above is that a subject was not worth
creating because nothing ever accumulated inside it, and that memory is what
changes that. It is a hypothesis and nothing more. The test is not an opinion:
create one, work under it for a week, and see whether anything lands in its
memory. If nothing does, the object is wrong, and this amendment comes back
out — not the code around it.

---

## 10. Technical notes not to relearn

**Worktrees.** `git worktree add` really does duplicate the working files on
disk, but **not** the git history (a single shared object database) and **not**
ignored files. The cost isn't the sources — a few MB — but `node_modules` and
`src-tauri/target` (2 to 5 GB in debug, several minutes cold). A branch can only
be checked out in one worktree: one branch = one workbench.

Countermeasures: a shared absolute `CARGO_TARGET_DIR` (cargo takes a file lock,
so it's safe — concurrent builds queue up, which is exactly the behaviour we
want), or a per-worktree `target/` plus **sccache**. For JS, **pnpm** and its
global hardlinked store. **Never symlink a `node_modules` between worktrees**:
two concurrent installs corrupt it.

Prefer a **pool of persistent worktrees** that cycle branches through them over
disposable worktrees — switching branch is instant whatever the size of the
repository, and build caches survive from one task to the next.

**Windows.** Killing a process leaves its children alive: you need Job Objects,
otherwise phantom processes will be the supervisor's number one bug. And exclude
the worktree folder from Defender — three copies of `target/` scanned on every
write shows up enormously on Rust builds.

**Tauri's main thread.** A `#[tauri::command]` declared without `async` runs on
the main thread, which is the window's event loop: whatever it awaits, the whole
window awaits with it. The trap isn't theoretical, it has been paid for twice.
The second time: `kill_tree` runs `taskkill /T /F` and awaits it — half a second
— inside `acp_stop`, which isn't `async`; closing a tab therefore froze the
entire application. Nobody waits for a corpse: we remove the agent from the map
and detach the killing.

A less visible corollary: never hold a shared lock during a long operation. The
`Mutex` on the agent map is the one for *all* conversations; killing a process
while holding it makes the others wait on someone who no longer exists.

**ACP.** JSON-RPC 2.0 as line-delimited JSON over stdio; the client spawns the
agent as a subprocess; the client supplies FS, terminal, diffs and permissions.
Claude Code is **not** natively ACP: it goes through the
`@zed-industries/claude-code-acp` adapter. **To spike before any UI**: what
actually crosses the adapter (permissions, diffs, plan mode, skills, slash
commands). Support for remote agents is WIP in the spec.

**MCP tool calls are cut at 60 s, by the engine, whatever we announce.**
Measured 2026-08-05: 63.1 s between launch and the call coming back on a
`ping -n 600` asked to wait. Our own `timeoutMs` said 600 000 and meant nothing
— the client gives up first, and the agent gets `The operation timed out` while
the command carries on perfectly happily. Nothing in what we vendor sets it:
neither `MCP_TIMEOUT` nor `MCP_TOOL_TIMEOUT` appears in `node_modules`, so it
lives inside the Claude Code binary.

What this forbids: designing any tool whose value depends on waiting longer than
a minute. What it demands: a long wait must **hand back an identifier before it
can be cut**, and the end must come find the agent afterwards — otherwise a
timeout leaves it with nothing at all, not even a way to ask again.

---

## 11. The right word

This isn't an IDE. The name is a framing trap.

It's a **workshop**: anonymous benches you put work down on, a scheduler that
stops two workers from planing the same plank, and a quality check where the
human only comes in for what the machine cannot judge.

We don't talk to agents. We run a workshop.
