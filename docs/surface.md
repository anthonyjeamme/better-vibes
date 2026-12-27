# The attack surface

Three doors that were open, and what closes each one. Written down because two
of the three have their rationale in a place that cannot hold a comment — a JSON
file and an injected script — and because the three cover for one another: any
one of them left open makes the other two decorative.

Code: `src-tauri/tauri.conf.json` (the policy), `src-tauri/src/acp.rs` (the
file door), `src-tauri/src/mcp.rs` and `src-tauri/scripts/annotate.js` (the
loopback door).

---

## 1. The frontend renders what the agent writes

The conversation is Markdown produced by a model, drawn by a webview that can
call about a hundred Tauri commands. Two of them — `services_write` then
`service_start` — are `cmd /C` with the arguments of your choice. So a single
injected script is not a defacement, it is arbitrary execution on the machine.

`react-markdown` escapes HTML, and that is the first wall. The Content Security
Policy is the second, and it is the one that holds when the first is worked
around some day by a plugin, a `dangerouslySetInnerHTML`, or a library upgrade.

```
default-src 'self';
script-src  'self';
style-src   'self' 'unsafe-inline';
img-src     'self' data: asset: http://asset.localhost;
font-src    'self' data:;
media-src   'self' data: blob:;
connect-src 'self' data: ipc: http://ipc.localhost https://ultima.statushive.app;
frame-src http://localhost:* http://127.0.0.1:* https:; object-src 'none'; base-uri 'self'; form-action 'none'
```

Line by line, because each source is there for one reason and removing it breaks
one screen:

- **`script-src 'self'`, and nothing more.** This is the whole point; everything
  else is bookkeeping. The inline script in `index.html` — the boot-error net —
  survives it: `tauri-codegen` hashes the inline scripts of the built HTML and
  adds them to the policy itself. It is the one line to leave alone.
- **`'unsafe-inline'` on the styles.** The `<style>` block in `index.html`
  paints the background before the stylesheet loads, and Vite injects its CSS
  the same way. Styles cannot execute; the cost is nil.
- **`data:` on the images.** Every thumbnail, avatar and project icon comes back
  from Rust re-encoded as `data:image/png` — `file_thumb` never gives a path.
  Remove it and the captures, the preview and the project list go grey in
  silence.
- **`data:` on `connect-src`.** Copying a capture re-reads its own data URL
  through `fetch` to get a `Blob`, the only thing Chromium accepts in a
  `ClipboardItem`.
- **`ipc:` and `http://asset.localhost`.** Tauri's own plumbing. Without them,
  nothing talks to Rust at all.
- **`https://ultima.statushive.app`.** The release history read by the About
  screen. The updater itself goes through Rust and is not concerned.

- **`frame-src`.** The live pages an agent puts in a conversation
  (`docs/embeds.md`): local servers and https, never the application's own
  address — same origin, a framed copy would hold our rights.

**It only applies to a built application.** In desktop dev the frontend is
served by Vite and Tauri has no response to inject the header into
(`PROXY_DEV_SERVER` is false outside mobile). A CSP regression therefore never
shows up in `tauri dev` — it shows up to a user. Whoever touches this policy
tests it on a build.

The observed page is **not** concerned: it lives in a native webview of its own,
navigated to a remote address, which Tauri does not serve and therefore does not
police. That is also why the preview is not an iframe.

---

## 2. The agent read and wrote the whole disk

ACP reverses the usual direction: the agent does not touch the disk, it asks
**us** to. `fs/read_text_file` and `fs/write_text_file` did exactly what they
were asked, anywhere — `~/.ssh`, `%APPDATA%`, another project's vault — while
the session had declared one folder and one only.

They now go through `within()`, which returns the path or nothing. Two passes,
and it takes two:

- `..` is resolved **as text**, before touching the disk, so that
  `project/../../secrets` is refused without depending on what happens to exist;
- then the deepest **existing** ancestor is really resolved, so that a symlink
  dropped inside the project is not a tunnel out of it. Writes need this second
  pass to accept a file that does not exist yet.

The refusal says why. A refusal without a reason costs two turns to an agent
that retries the same path spelled differently.

The throwaway analyses of `oneshot` go through the same door — they have even
less reason to leave the folder they were given.

---

## 3. Any web page could post on the loopback

`/annotate` and `/open` are the gestures of the script injected into the
observed page: annotate what you point at, open a link in a tab. They cannot
identify themselves by origin — they come from an arbitrary site, and that is
the intent, since the script is meant to become a browser extension as it
stands.

CORS protects nothing here. It governs **reading a response**, not sending a
request, and an order nobody needs to read back went through whole. Add that the
body is `text/plain` — a “simple” request, no preflight — and any page open in
any browser on the machine could sweep the loopback ports and post to us.

What distinguishes our script is not where it comes from, it is **what it
knows**: a pass, drawn from the system's RNG at startup, that we slip into the
URL at injection time and that appears nowhere in the page. Sixteen bytes; the
sweep has no object any more.

The session tokens on `/mcp/` come from the same generator. The previous recipe
— an FNV of the project name mixed with the clock — was just as long to read and
perfectly guessable to anyone who knows which project is open and to the second
when the conversation started. **The loopback is not a fence.**

And that token is now required for *everything*, not only to act: `initialize`,
`ping` and `tools/list` used to answer whoever knocked. It gave nothing to do,
but it gave something to read — a project's tool list, that is to say the
inventory of what there would be to obtain. A door opens or it does not; it does
not stand ajar for questions.

The wildcard `Access-Control-Allow-Origin` is gone with it. The script reads
nothing back, so it asks in `no-cors` and the server owes it no header.
