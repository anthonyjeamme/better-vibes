# Services and tasks

What can be launched, what is allowed to run, and why some things never run
together.

Code: `src-tauri/src/services.rs` (the supervisor), `src-tauri/src/mcp.rs` (the
agent's access), `src-tauri/src/acp.rs` (the dam),
`src/components/Services.tsx`. Definitions in
`.better-vibes/services.json`, versioned with the project (§6) — in the
repository when the project is a container, see `structure.md`.

---

## 1. Three natures, not one

A single shape served all three, and that produced **false** information.

| | `service` | `build` | `check` |
|---|---|---|---|
| what it is | dev server, application, worker | compilation, bundle, install | tests, typecheck, lint |
| does it finish? | no | yes | yes |
| succeeding means | **a port that answers** | **a zero exit code** | **a zero exit code** |
| it leaves | a live process | **an artefact** you use afterwards | **an answer**, nothing else |
| its death is | a failure | the result | the result |
| you watch it | all the time | now and then | almost never |

`build` and `check` share all their mechanics — hence `Kind::finishes()`, the
only question the supervisor has to ask. What separates them isn't technical:
**a build produces something you want, a check returns a verdict you consult.**
That's what gives them very different places in a day, and it's also what files
dependency installation on the build side — it produces `node_modules`.

### What that changes on screen

A strip of three buttons — **Dev · Build · Check** — and you only look at one
nature at a time. Stacked, they drowned each other: what you open twenty times a
day ended up on the same level as what you only consult when in doubt.

The same shape as the mode switch, deliberately: it's a change of point of view
on the same column, not navigation, and the gesture is learnt once.

**Filtering isn't hiding.** §4 forbids shortening a list in the human's place;
what is forbidden is removing access. The three natures stay permanently
visible, in the same place, one click away. An empty nature keeps its button,
switched off — so its place never moves, and absence is read without having to
count it. The choice is remembered per project: you reopen where you left off
(§7).

No counter on the buttons: a number that hardly ever changes teaches nothing and
gets re-read at every glance.

The flaw this fixes: `wait_ready` tested “is the process still alive?” first. A
build that finishes well is a process that dies — so it was reported as *“stopped
before being ready (code 0)”*. A success announced as a failure.

> **A thing that finishes isn't a thing that fell over.**

Consequences in the code: `Ready::Done(code)` for tasks, where `0` is a success;
`wait_ready` never looks at a task's port; the injected situation says “task
succeeded” and not “service stopped”.

---

## 2. “It's already building” — a state, not an error

`start_of` returned `Err("“X” is already running")`. So a refusal came back as a
failure, in the red banner, next to the real ones.

It now returns a `Start`:

| | what it means |
|---|---|
| `Started` | off it goes |
| `AlreadyRunning` | this particular thing is already running. Nothing was restarted. |
| `Blocked { lock, byId, byName, since }` | **another one** holds a resource this one needs |

These aren't failures, they are states of the world — and they show where you
clicked, in yellow, the colour of *your turn*. Nothing is broken: something is
waiting.

The agent gets the same thing in plain words: *“X was NOT started: Y has held
resource Z for 2 min. Wait for it to be released, or stop Y first.”* Who is
blocking, since when, and the two possible ways out.

---

## 3. Locks — the declarative answer to “together or not”

A service declares `locks: []`, a list of free-form names. **Two things sharing
a name never run at the same time; two things sharing none run in parallel
without anyone thinking about it.**

```json
{ "id": "build", "command": "cargo build", "kind": "build", "locks": ["target"] }
{ "id": "test",  "command": "cargo test",  "kind": "check", "locks": ["target"] }
{ "id": "web",   "command": "pnpm dev",    "kind": "service", "locks": [] }
```

Here the two cargo commands serialise — §10 says cargo takes its own lock on
`target/` anyway, but *we* didn't know that, so the interface showed two builds
“running” one of which was waiting without saying so. The web server, meanwhile,
starts whenever it likes.

**We never guess a lock.** §10 describes the real conflicts of *this* project;
another will have others. An invented lock serialises work that could have gone
in parallel, and nobody understands why. The analysis only proposes a lock when
the conflict is verifiable in the files, and leaves `[]` otherwise.

Locks are **shown** on every service, as a chip. Without that, serialising looks
like unexplained slowness.

### They can't leak

A lock has no registry of its own: it is carried by the process's entry in the
map of running things. So it is released exactly when that entry disappears —
stop asked for, death observed, application closed. A separate registry would
fall out of sync on the first death we didn't foresee.

`reap()` observes deaths before any decision: without it, a lock held by an
already-dead process would block everyone until the interface's next poll.

### Observing and reserving are indivisible

Two simultaneous starts — a human click and a call from the agent — both went
through: each observed the resource free before the other took it.

So starting happens in two examinations. The first, before launching, avoids a
process created for nothing in the common case. The second happens **under the
same lock as the recording**, so nothing can slip in between. If we lose the race
at that point, the child is **handed back** to us so we can kill it — going to
fetch it from the map by its key would kill the one already holding the place.

The price is a process started then killed in a rare case. `kill_tree` happens
outside the lock: it waits for `taskkill`, and §10 forbids holding a shared lock
during a long operation.

---

## 4. The observed port wins over the declared port

It was the other way round, and it was wrong. The declared port is an
**intention**, the port read from the service's output is a **fact**.

When Vite or Next falls back to 3001 because 3000 is taken, probing 3000 gets
*someone else* to answer: we announced “ready” and gave the neighbour's address.
Same order for `url_of` — the address we pass on must be the one the service
really listens on.

---

## 5. An install belongs to the folder, not to the service

`service_install_plans` — `service_install_plan` at the time — named the
install after its caller. Three services in `app/` produced three installs for
a single `node_modules` — and §10 says they corrupt one another.

The identity now comes from the folder (`install--app`), and a lock
`node_modules:app` covers what the identity doesn't.

---

## 6. The scan reads the files, it doesn't ask an agent

Finding what a project can launch used to be a `oneshot`: a thirty-line prompt,
Sonnet, a five-minute timeout — to open `package.json` files and list their
scripts. **What can be done programmatically is done programmatically**, and the
proof was already in the module next door: §5's install derives `pnpm install`
from a lock file without asking anybody.

`src-tauri/src/scan.rs` walks the repository — four levels deep, skipping
`node_modules`, `target`, `dist`, `.git` — and reads what it finds:

| file | what comes out |
|---|---|
| `package.json` | one entry per script, the manager read from the lock file (climbing to the workspace root), lifecycle scripts dropped |
| `Cargo.toml` | `build` and `test`, plus `run` if there is a `[[bin]]` or a `src/main.rs`, all locking `target:<workspace>` |
| `docker-compose*` / `compose*` | `docker compose -f <file> up` |
| `Makefile` | only the targets whose name we recognise |
| `manage.py` | `runserver`, if the file mentions django |

**Nothing is invented.** A port is returned only when it is written in the
command (`--port 3000`, `PORT=3000`) — never a framework's default, since §4
observes the real one anyway. A lock is returned only when the conflict is
verifiable: cargo's on `target/`, and `port:3000` when *two* commands declare
the same port. One service alone on its port gets nothing.

The one thing we can't read is the **nature**: it comes from the script's name,
by a table of about forty words. The first recognised segment decides, so
`build:watch` is a build while `dev:api` is a service. A name that says nothing
falls back to `check` — the least harmful mistake, since it ends, waits for no
port and promises no artefact. A `Makefile` is the exception: its unknown
targets are dropped rather than defaulted, because unlike npm scripts they
weren't written to be run by a human.

What we lost with the agent is real and worth stating: a sentence of description
per service, and the exotic script name classified right first time. The
description is now the script's actual command — read, not written — and a wrong
nature costs one correction at promotion time, which is §1's whole point.

What we gained isn't the tokens. The scan went from *three minutes and a network
call* to *instant and free*, which is what makes it runnable **when a project is
opened** rather than on an explicit click.

---

## 7. The dam, and how porous it is

`declared_service_in` refuses to let an agent launch a declared command by hand.
The harm to prevent isn't the same for each nature:

- **a service is recognised by substring.** `pnpm dev --host` squats the same
  port as `pnpm dev`: it too must go through the supervisor;
- **a task is recognised exactly.** There is no port to squat, and a variant is
  another command — intercepting `cargo build --release` to redirect it to
  `cargo build` ran *something other* than what was asked for.

A leading `cd some/where &&` is stripped before comparing: that's positioning,
not the command.

**What stays open, and must be known:** the refusal only fires on
`session/request_permission`. If permission is already granted or isn't asked
for, the command goes out without passing through us. The dam holds by the
permission prompt, not by the file system.

---

## 8. Editing, and the right-click

Nothing let you write a definition by hand: everything came from the analysis,
and fixing a command meant opening `services.json` in an editor. Yet `kind` and
`locks` are precisely what the analysis can only **propose** — §1 says the human
promotes, but they still have to be able to correct.

Right-click on a block: start or stop, restart, view the output, open the
address, copy the command, duplicate, edit, delete. Three of them existed
nowhere else:

- **restart** was only offered to the agent, over MCP;
- **copy the command** covers the one case we'll never be able to do in your
  place — pasting it into a terminal;
- **duplicate** makes a variant declarable without retyping nature, folder and
  locks: `cargo build --release` next to `cargo build`.

Two rules in the form:

- **the identifier isn't editable.** It's what ties a definition to what is
  running, to its logs and to its state; changing it under a live process would
  orphan it. It is derived from the name at creation, and never moves again;
- **the port disappears as soon as the nature isn't `service`.** A port on a
  build would probe an address nobody will listen on.

And **deleting stops first**. Removing the definition of something that is
running would leave a live process nothing names any more — neither the
interface nor the supervisor would know how to stop it, and it would squat its
port until the application closes. It's §10's orphan, through another door.

---

## 9. What is still missing

The **execution station** of charter §3 doesn't exist. Locks are its poor
version: they stop two things running together, but they don't know how to
*wait*.

- **no queue.** A refusal hands the load back to the caller: it's up to the
  human or the agent to retry. §3 says the *waiting for a station* state falls
  out for free once the pools are there — they aren't;
- **no pool of checkouts**, so no worktrees, so two tasks in the same domain
  can't work side by side;
- **no injected port range.** Every service carries its port hard-coded in its
  command or its config; §6 wants a station to receive a range through
  environment variables;
- **locks are typed by hand.** The analysis proposes some, the human promotes —
  that's consistent with §1, but nothing detects drift: two services that start
  treading on each other after a code change won't say so.

All of that will sit **on top of** the locks rather than replace them: a station
is a holder of resources, and that is already what the supervisor knows how to
express.
