# The scheduler

A design note from 1 August 2026. It fixes the division of roles between the
code and the model, because getting that wrong is expensive and doesn't show
straight away.

## Where things stand

**The allocation rule is built** — 25 August 2026, `src/lib/footprint.ts`, bench
in `scripts/try-footprint.ts`. A task's domains are its locks; two tasks sharing
one never start together; a blocked task is skipped rather than blocking the
queue behind it; a task with no domain, or a project with none, takes the
universal lock and therefore waits to be alone. `Workspace.fill` no longer fills
a free slot just because it is free, and a task held back says which zone holds
it, on its row.

What the rest of this note describes is still ahead: the qualification of a task
on its way out of the queue, the per-task checkout, the execution station, and
closing the loop on the footprint once the commit says which files were really
touched.

The two things this note said were missing have arrived in the meantime: a task
**does** carry a `domain` field, written by `task_create`, and the workshop
already runs two tasks at a time (`SLOTS`). What was missing was only the rule
saying *which* two.

`jobs.rs` is still about Windows Job Objects, not about allocation.

## What a scheduler is, and isn't

The natural image is that of **a background conversation distributing the
tasks**. It's half right, and the wrong half is the one that costs.

**Distributing isn't a problem of judgement, it's a problem of bookkeeping.**
Who holds which lock, who has the port, who is next in the queue: that can be
computed. Handing it to a model means paying tokens on every decision, getting
two different answers for the same state, being unable to test anything — and
above all being wrong in a way that **corrupts**: two agents in the same files.

The charter already says it, about the execution station: *“installing
dependencies, building, launching, allocating a port: that is mechanical and
deterministic, so it has no business in a conversation.”* That was written for an
`npm install`. It's even truer for allocation.

**But there is indeed a model in the loop, upstream, and it does something
else.** It doesn't distribute, it **qualifies**: which domain does this task
belong to? what footprint will it touch? is this one task or two? is it ready to
go, or does it need framing first? No code will ever do that.

Hence the rule that holds all the rest:

> **The model proposes, the code allocates. The model never holds a lock.**

## The primitive already exists — in the services

`services.rs` carries a `locks` field: names of exclusive resources, declared by
hand. Two things sharing a name serialise; two things sharing none run in
parallel. `refusal()` enforces it for real — a launch that hits a held lock is
refused, naming the culprit.

That is **exactly** the primitive tasks need. The task version is the same
shape, where the lock's name is the domain.

One nuance not to miss: for a service, contention is **refused** (“that folder
is taken”). For a task, it must be **queued** — which gives us for free the state
the charter announced, *waiting for a station*. Same primitive, opposite answer
to a collision.

## Who qualifies a task, and when

That's the question that decides the shape of the rest. Two creation paths exist
today: the conversation, and the browser — where you point at an element, you
speak, and the task goes out with nothing clicked.

**Not the human, and not at capture time.** The first state of the lifecycle is
“captured — scribble accepted as it is”. Asking for a category at that moment
destroys the only genuinely fast gesture in the tool, and charges a filing fee on
something that may be thrown away.

**Not a model at capture time either**, and that's less obvious. A task sleeping
in the queue needs no domain: nobody is allocating anything for it. Qualifying
early means deciding with the least information you'll ever have — one sentence —
then letting the answer sleep for three weeks in a file with nobody confronting
it with anything.

**So: on the way out of the queue, at the moment you ask “can this run now?”.**
Three reasons, and they go together:

1. **it's the moment you know the most.** In the meantime the task may have been
   framed, discussed, split;
2. **it's a moment that already costs.** Starting a task opens an agent turn; a
   qualification inside that is invisible, whereas one at every capture would tax
   the fastest gesture in the application;
3. **it's the only moment where being wrong shows.** The allocator immediately
   confronts the answer with what is actually running.

**But at capture time we record everything that would otherwise be lost.** The
browser knows things prose won't recover: the address, the selector, the
element's label, the shot. That's already written in the capture (`url`, `spot`,
`data`). Qualification will read them. **The capture records the evidence, the
exit from the queue decides.**

## A task holds several domains

The objection that kills the simple version: **one page often affects several
things.** On Frame & Flow, a touch-up adds to the resolver and to the editor at
the same time. One domain per task would require foreseeing everything in
advance, which is exactly what we can't do.

The primitive never said that: `locks` is a `Vec<String>`, a service already
holds several. A task holds `{resolver, editor}`, and the arithmetic stays right
— against `{hud}` it's parallel, against `{resolver}` it's serialised.

Hence the principle:

> **A task is the unit of intent, not the unit of footprint.** You split it
> because they are two intents, never because the scheduler would prefer it.

Letting the bookkeeping dictate how human work is divided is the invented
abstraction the charter forbids itself (§3).

### A lock isn't a safety barrier

That's the point not to get wrong, because it decides the whole level of rigour
required.

The charter provides for **one checkout per task** — “checkouts, many and cheap”
(§3). Two agents writing the same file in two worktrees don't corrupt each
other: they produce a **merge conflict**, that is, a normal, visible, recoverable
event. Git is already the arbiter.

So a domain lock doesn't prevent corruption: it **avoids an expensive merge**.
It's a heuristic, not a guarantee — and a heuristic is allowed to be wrong. That
is precisely what buys the flexibility: if the lock protected, you would have to
predict correctly, so foresee everything in advance.

### The allocator decides beforehand, and doesn't intervene again

An agent that discovers along the way that it is touching another domain **does
not get stopped**. We widen silently if it's free, we note it otherwise, and the
commit will tell the truth at the end.

Interrupting a turn already paid for is the worst possible moment: a Claude Code
session costs several thousand tokens just to open. The only real decision point
is **before** starting; after that, the allocator observes, it doesn't police.

### Session mode is the wrong place to look for parallelism

Two reasons, and the second is the real one.

A session's remarks are **correlated by construction** — same page, often same
code. They would serialise anyway.

And above all: **you're looking at the page.** A session is a conversation with
the screen. If three fixes land at once, you can no longer attribute what you
see, and the commit-per-remark — put there on purpose so there's a way back per
remark — loses its meaning. Serialising in a session isn't a scheduling
constraint, it's a **requirement of attention**. It would remain even if the
machine said it was safe.

The scheduler's gain is **between sources**: a session on one page, a task born
of a conversation, a remark on another page. Never inside a session.

## The loop closes itself

The footprint is a **prediction** when you schedule, but it's a **fact** once the
task is closed: the commit says exactly which files were touched, and
`Task.commit` already records it.

We predict, we allocate, we observe, we correct. With no model for the
measurable part — the charter already wrote it in “domains derive”: *“the files
touched by each closed task are known […] drift is a fact, computable without a
model.”* Put there to watch how work is divided, it also serves to score the
quality of the predictions.

## The null case is the normal case

**Zero declared domains must work.** A project with no `domains.json` has a
single implicit domain: everything serialises, nothing breaks, and you've lost
nothing but a parallelism you didn't have. The charter says “a domain is
earned”; so the code must treat absence as the default state, never as a missing
configuration.

## Seeing it on screen: a label, not a group

The question comes up fast — group the task list by domain, or label it?
**Label.** And for a structural reason, not a matter of taste.

**A task holds several domains.** A group requires each item to belong to
exactly one group; `{resolver, editor}` has no place. You'd have to duplicate it
into two groups, or elect a main domain that doesn't exist. The question is
settled before ergonomics is even mentioned.

**And the screen already has an axis.** Its question is “what is waiting for
me”, sorted by who is blocked (§7). Grouping by domain scatters urgency across
five groups, and the screen stops answering its own question.

The charter had in fact already settled it, in §7's mockup — the domain is a
**line prefix** there, never a group:

```
◆ framing to approve   HUD · health bar flickers
◆ to test              LEVEL · snap to grid
```

And the text says “see everything, **or see only one module**”: it's a filter.

So: **one axis (urgency), one lens (the domain).** A discreet label on every
row, enough to group mentally inside a state, and a filter to see nothing but the
HUD when you're working on the HUD.

Two details that follow:

- **a stable colour per domain.** The charter says it elsewhere already —
  “stable names and colours, because that's what makes twelve things
  recognisable at a glance”. One more label to read is worth nothing; a colour
  you recognise without reading is worth a lot;
- **past two domains**, we show the first and a count. A task row carrying four
  labels stops reading, and it's the sign of a task to split anyway — for good
  reasons, this time.

That's the half of the domain that **needs no scheduler at all**: a field, a
label, a filter. Doable well before the rest, and useful straight away.

Current state: the list is still flat, sorted by state. The only domain visible
on a row is the one **holding it back** — a waiting task shows the zone a
running task has taken. That is the scheduler explaining itself, not the lens
described above: the stable colour, the label on every row and the filter are
still to be written.

## What stays open

- **Who writes `domains.json`?** Today nobody, and the module says “we read, we
  never write: domains are decided by hand”. Does that hold when a project earns
  a fifth one?
- **What takes a lock**: the domain alone, or the domain plus named resources as
  for services (cargo's lock, an install folder)? The two are similar enough to
  be the same mechanism.
- **The execution station** — the second half, “who is allowed to *run* now”.
  Distinct from the domain, which answers “who is allowed to *write* here”.
  Nothing is written about it beyond the charter.
- **A task qualified wrongly**: do we correct it, replay it, flag it?
- **Who puts the label on an existing task?** Qualification happens on the way
  out of the queue, so a waiting task has no domain yet — and that's precisely
  where you'd want to see it on screen. Either we qualify earlier for display
  only, or we accept rows with no label until something has started. Not
  settled.
