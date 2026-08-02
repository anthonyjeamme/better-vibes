# Plugins

**None of this is built.** A design note from 1 August 2026, written while
looking at a second project — `frameandflow/design` — and recognising half of
this one in it. It fixes the shape chosen and the reasons why, so the next
session starts from there rather than replaying the debate.

## Where the question comes from

FF Design is a Tauri + React application that drives the local Claude Code over
ACP, hosts an MCP server through which the agent calls it back, keeps its work
on disk, and puts a conversation sidebar next to it. You circle a region of a
rendered page, you describe the change, the agent makes it.

That isn't a family resemblance, it's the same shell. Its README documents **the
same lessons paid for here, separately**:

- `CLAUDE_CODE_EXECUTABLE` has to be an absolute path, or the SDK falls back on
  its own copy of Claude Code;
- a Claude Code session costs several thousand tokens to open: one process per
  session, never one per message;
- the tool server answers every call **on its own thread** — here we discovered
  it by adding the wait on `service_start`, there by measuring a PDF.

The same bug twice, the same fix twice, with no contact. That's the best proof
there is a shell, and that it is reusable.

What differs is the **trade**: on their side a document DSL, pdfium, measuring a
reference PDF to the point, a pixel diff. On ours, projects, services, tasks,
notes, git, a browser.

**Shell on one side, trade on the other.** The whole note hangs on that seam.

## Why out of process

Four routes existed. Three are ruled out, for reasons that shouldn't be
re-examined without something new.

**Dynamic library** (`cdylib` + `libloading`). Rust **has no stable ABI**. A
plugin compiled with a different rustc, or different options, doesn't break
cleanly: it corrupts memory silently. Reducing the boundary to `extern "C"` is
possible, and is paid for at every type that crosses it.

**`abi_stable` / `stabby`.** Made for exactly this, and they work. But the whole
interface is written in their types, and you still distribute one binary per
version. It's the solution for those who genuinely need to load native code at
runtime. That isn't our case.

**WASM** (`wasmtime`, `extism`). The modern answer, and Zed's choice for its
extensions — the closest cousin to what we do. No more ABI problem, real
isolation, any language. But it's a sandbox: no pdfium, no native window, no
child process. **The valuable half of FF Design doesn't fit in it**, and that
settles it.

**Out of process, over a protocol.** LSP, DAP, MCP. No ABI problem, any
language, and a plugin that crashes doesn't kill the application. It's what VS
Code has always done.

Chosen: **out of process.** And the decisive argument isn't in that list — it's
that **we've already written the host without calling it that.**

## The shape

> A plugin is **a service that also declares tools and a screen.**

```
better-vibes
├── supervisor ──starts / watches / kills──▶  plugin.exe     (exists)
├── MCP server ◀──federated tools──────────   plugin          (to write)
└── webview    ◀──http://127.0.0.1:PORT────   plugin          (exists)
```

**The lifecycle is a service's.** Start, watch, log, kill the tree: it's all
there. And the rule “the agent never starts a service itself” applies with not
one word more.

**The screen is the preview's.** The plugin serves a page, we lay it in a native
webview. The constraint that got in the way there becomes a gift here: a remote
origin can't talk to our IPC, so a plugin's screen talks to **its** process and
never to ours. The boundary is watertight without our having to defend anything.

**Tool federation is the only real novelty.** Our MCP server stays the **only**
interlocutor the agent has — above all don't wire a second server to it. We
relay: `tools/list` concatenates ours and the plugin's, `tools/call` routes on a
prefix (`ffdesign.measure_reference`). One place all the tools go through, so
one place to hold our rules.

## The decision that matters: the plugin gives up the shell

That's what separates a good idea from a shaky one.

FF Design today drives its own Claude Code session. If it keeps it while
becoming a plugin, we have two agents, two costs, two permission models — and we
lose exactly what we were after: **one single place where work waits**. That's
the tool's thesis; a plugin that breaks it isn't worth hosting.

So: **the plugin doesn't supply an assistant, it supplies tools and a bench.**
FF Design would delete its `agent.rs` (a thousand lines) and its MCP transport,
and keep `pdf.rs`, `diff.rs`, `toolkit.rs`, `documents.rs` — that is, what has
value and what nobody else knows how to do. It's **our** agent that calls
`measure_reference`, in **our** conversation, with our ceiling and our cost
trail.

Which lands exactly on the seam from the beginning.

## Why it's worth it

Not for the saving in code — that would be a bad motive, and two copies of a
shell don't cost that much.

For §11. An IDE is generic and it's the human who adapts to it; **a workshop is
something you fit out.** The charter has said so from the start and had drawn no
mechanical consequence from it. Plugins are that sentence becoming code: the
typographer's bench isn't the carpenter's, and neither wants the other's tools
to hand.

And incidentally, FF Design has no “what's blocked on me” screen. It would gain
one.

## The risk, named

**An abstraction drawn from two cases suits neither of them.** We have FF Design
and better-vibes. Two points are enough to name a seam, never to freeze a
contract.

Two careful ways forward, take your pick: wait for a third case before freezing
anything; or build for FF Design **alone**, accepting that it's a special case,
and then look at what holds. The second is faster and correctable; the first
avoids a contract we'd be dragging around.

## What remains entirely to be done

- **Explore the use cases.** That's the first job, before any line of code: what
  does a fitted-out workshop look like? Which trades? What would be a plugin
  rather than a feature of the tool?
- The **manifest**: where it lives, what it declares (tools, screen, files).
- **MCP federation**: prefixes, collisions, what we do with a mute or slow
  plugin — a tool that doesn't answer must not freeze the others, we already
  know that lesson.
- The **surface**: a panel, a window mode, a tab? And who decides.
- The **files**: does a plugin write into the project's `.better-vibes/`, into
  its own place, or both? The rule “work lives in files in the repository”
  applies to it too.
- **Distribution**: for personal use, a path is enough. For someone else, it
  needs a story — and that one isn't written.
- **Permissions**: a plugin brings tools the agent will call. Who authorises
  them, and how you see it.
