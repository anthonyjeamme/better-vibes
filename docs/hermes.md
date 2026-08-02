# What we take from Hermes Agent

Notes taken on 30 July 2026, from the documentation of
[Hermes Agent](https://hermes-agent.nousresearch.com/docs/) (Nous Research, MIT)
and of Lightpanda.

We copied nothing from it. But their design forced us to name our own
difference, and five of their choices transpose directly.

---

## 1. Memory is bounded and **refuses** rather than degrades

`MEMORY.md` ~800 tokens, hard ceiling at 2,200 characters. `USER.md` ~500
tokens. And above all:

> Memory doesn't compact automatically: when a write would exceed the limit, the
> tool returns an **error** instead of silently deleting entries.

The agent has to consolidate or remove before adding. **Curation becomes
mandatory instead of optional.**

**What we do with it** — the budget per level, and the refusal to write. With a
virtue they don't exploit: when a fact no longer fits in a domain, the question
isn't “what do I delete?” but **“at what level is this fact true?”**. A fact that
overflows is often a project fact filed in the wrong place.

See charter §3, *Decision*.

---

## 2. The frozen snapshot — memory doesn't move during a session

Entries are rendered into the system prompt **at startup**, as a frozen block.
Writes go to disk immediately but only appear in the next session. The stated
reason: preserving the prefix cache.

Two lessons. **The economics of the cache dictate an architectural decision.**
And more deeply: **the stability of the context has value in itself** — a context
that mutates along the way makes behaviour irreproducible.

**What we do with it** — memory in the system prompt, frozen; the **Situation**
at the head of a turn, fresh. The tension resolves itself once the distinction
is made.

---

## 3. “Who owns” versus “who observes”

> A context engine **owns** the session's compaction policy; a memory provider
> **observes** the turns without owning anything.

**What we do with it** — the same rule, generalised: **for every resource,
exactly one owner; everyone else is an observer.** That is already the shape of
our invariant 6 (the supervisor owns the processes).

---

## 4. A fine mechanism, plus a coarse guard rail further out

Two compression thresholds: the agent compacts at **50%** with exact token
counts from the API; an upstream gateway compacts at **85%** as a safety net,
for what the agent can't see — a session that ballooned overnight, for instance.

**What we do with it** — never depend on the clever path alone. A dumb guard
rail, further out, catching what the fine mechanism doesn't see.

---

## 5. What they protect, and what they throw away first

A four-phase algorithm:

1. **prune tool results first**, those over 200 characters;
2. **align the cuts** so a tool call is never separated from its result;
3. **summarise the middle** with a helper model;
4. **reassemble** protected head + summary + protected tail.

Protected: the system prompt and the first exchange, the last ~20 messages, and
a guaranteed minimum of real, uncompressed user messages.

**What we do with it** — two things. **Tool output is the first fat to cut**: the
bulkiest, the least precious. And the content of their structured summary —
**objective, progress, decisions, files involved** — is the best list of fields
we have for the re-entry record.

---

## 6. Memory work happens in the background

> A background review can periodically fork an agent to record memories and
> skills after a turn, without blocking the answer.

With a `write_approval` setting that submits those writes for approval.

**What we do with it** — it's the right vantage point, and not only for being
non-blocking: a background agent works on the **accumulation** of several tasks,
and that's the only scale at which repetition is visible. An agent that sees one
turn can't tell a rule from a coincidence; an agent that sees twenty can.

It **proposes**, it doesn't write. Three conditions, already written in charter
§3 for domains and valid as they stand for memory:

1. it works on **measurements**, not on meaning;
2. it **proposes**, it never applies;
3. it fires on **evidence**, not on a clock — a detector that speaks every day
   teaches you to ignore it.

---

## 7. SQLite and full-text search, no vectors

A deliberate choice: FTS5 over the transcripts rather than a vector database.

**What we do with it** — confirmation of our choice of files in the repository,
where the agent already has `grep`. The day volume gets in the way, their answer
says: index full-text, don't embed a semantic engine.

---

## What we don't take

**Their context compression.** We don't own the agent's loop — Claude Code does.
We observe, we don't compact. Consistent with their own owner/observer
distinction.

**Their memory granularity.** Theirs covers the user and the environment, global
to the machine. Ours is **per project and per domain**, in the repository. That
is what allows a *scoped* injection: one domain's conventions don't pollute
another's context, so the total can grow without any context swelling. They have
to trade rich memory against a light prompt; we don't.

---

## The underlying difference

Hermes manages **memory**: what stays true. It can't manage **situation** — what
is true now — because a conversational agent has no state of the world outside
its thread.

We own the tasks, the processes, the ports, the captures. We are the only ones
who can tell the agent what is happening.

> **A conversational agent remembers. This tool knows where things stand.**

---

## Appendix — Lightpanda, and the pattern we take from it

A headless browser written in Zig for agents: 9 to 11× faster than Chrome,
~10–30 MB, **no graphical rendering at all**. Hermes uses it as its engine with
an **automatic fallback to Chrome** for what it can't do — screenshots in
particular.

Four transposable ideas:

- **Fast path plus fallback.** Cheap capability by default, escalate only for
  what it can't do. We already do it without having put it into words: Haiku to
  extract the services, Sonnet to break work down.
- **Cut rather than optimise.** They didn't speed up rendering, they removed it.
  The same movement as our renunciations in §8.
- **Never invent an interface where a standard exists.** They implement CDP and
  the Puppeteer API. We did the same with ACP and MCP.
- **Cold start is a subject.** Their sales pitch. Here, throwaway agents pay a
  full start on every analysis and every breakdown — never measured.

Licence AGPL-3.0, contagious for network use: worth a close look if better-vibes
were ever to bundle it.
