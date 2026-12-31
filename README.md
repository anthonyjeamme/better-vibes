# better-vibes

A control tower for driving agents. Not an IDE — see
[`docs/CHARTE.md`](docs/CHARTE.md), the reference document: decisions are settled
against that text.

You don't drive, you authorise and you separate. The scarce resource isn't
compute, it's your attention.

> Human attention is the only scarce resource.

## What exists

- **one OS window per project** — the starting point of the whole project: being
  able to put one project per virtual desktop;
- **a persistent project registry**: active / archived, detection of folders
  that have disappeared, archiving suggestions the human promotes with one click
  (never automatic — charter §1);
- **conversations**, in frames and tabs: each column drives its own Claude Code
  session over ACP, resumes it on reopening, and holds its own transcript;
- **a service supervisor**: dev / build / check, locks, logs, real state — and
  the agent goes through it rather than starting a server in a shell (§6);
- **a preview**, which is a project browser: you point at an element, you speak,
  and the remark becomes a task with its context attached;
- **tasks** in files in the repository, git, usage, the Claude plan's quota.

What doesn't exist yet: the **scheduler** and the execution stations (see
[`docs/ordonnanceur.md`](docs/ordonnanceur.md)) — tasks run one at a time, and
domains are declared but route nothing.

## Running it

```sh
pnpm install
pnpm tauri dev
```

Prerequisites: Node, pnpm, Rust, WebView2 (shipped with Windows 11), and
**Claude Code installed** — we don't bundle it, see `src-tauri/src/acp.rs`.

## Where things are

```
docs/CHARTE.md          the reference document
docs/consommation.md    what the tool spends, and how we know
docs/agents.md          agents that start on their own, and what they may do
docs/services.md        what can be launched, and what never runs together
docs/ordonnanceur.md    design note: the scheduler (not built)
docs/plugins.md         design note: plugins (not built)
docs/hermes.md          what we take from Hermes Agent, and what we don't
src/
  windows/Launcher.tsx      the home screen: the project list
  windows/Conversations.tsx frames, tabs, and the agent's thread
  windows/Workspace.tsx     the columns, the side panels, and what runs tasks
  windows/Preview.tsx       the project browser and voice annotation
  store/acpStream.ts        one agent state per conversation
  i18n/                     English is the source, French mirrors it
  ipc.ts                    the boundary with Rust, typed
src-tauri/src/
  acp.rs                the ACP client — one agent per conversation
  mcp.rs                what the agent may know and may do
  services.rs           the supervisor: processes, ports, locks, logs
  tasks.rs              one file per task, in the project's repository
  situation.rs          what is true now, injected at the head of a turn
  projects.rs           the project registry (application state)
  windows.rs            one window = one project
```

The Tauri window's label carries the route: `launcher`, or `project:<id>`. No
router, no shared state between windows.

## A distinction not to lose

The project registry lives in the application's config folder — that's the state
*of the app*, the list of folders it knows about.

The state of the **work** — domains, tasks, decisions, footprints — lives in
files **in each project's repository**, versioned by git (charter §6). It isn't
the same thing and the two must never mix.

## Language

The interface speaks English and French, and switches with no restart: top-left
menu → **Language**. English is the source (`src/i18n/en.ts`), French mirrors it
key for key; a key missing from French falls back to English rather than showing
its path.
