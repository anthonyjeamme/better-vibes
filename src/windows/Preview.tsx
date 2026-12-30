import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { shortTitle, stamp } from "../lib/stamp";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import {
  ArrowLeft,
  ArrowRight,
  Check,
  Code2,
  Crosshair,
  ExternalLink,
  MapPin,
  Mic,
  PanelRight,
  RotateCw,
  Smartphone,
  MessageCircleQuestion,
  Star,
  Trash2,
  TriangleAlert,
  UserRound,
  Wand2,
  Waves,
  X,
} from "lucide-react";
import ContextMenu from "../components/ContextMenu";
import PreviewHome from "../components/PreviewHome";
import { IdentityForm } from "../components/Identities";
import IdentityMark from "../components/IdentityMark";
import { bookmarks, sameUrl, useBookmarks } from "../store/bookmarks";
import { identityName, useIdentities } from "../store/identities";
import getClassName from "../lib/classname";
import { useT } from "../i18n";
import { MIN_MS, micStream, pickMime, releaseMic, wasSilenced } from "../lib/mic";
import { subscribe } from "../lib/subscribe";
import { listenHere } from "../lib/here";
import { stream } from "../store/agentStream";
import { previewShortcut, previewTabs, usePreviewTabs } from "../store/previewTabs";
import { tasks as api } from "../tasks";
import styles from "./Preview.module.scss";

const cn = getClassName(styles);

/** Imitating a phone, voice annotation and identities need the Windows engine. */
const WINDOWS = navigator.userAgent.includes("Windows");

/** Context of the designated point, as the injected script sends it. */
interface Annotate {
  project: string;
  /** The tab the gesture comes from. */
  tab?: string;
  phase: "start" | "stop" | "ready" | "pin";
  url?: string;
  title?: string;
  index?: number;
  x?: number;
  y?: number;
  scroll?: { x: number; y: number };
  viewport?: { w: number; h: number };
  element?: {
    label: string;
    selector: string;
    tag: string;
    rect: { x: number; y: number; w: number; h: number };
  } | null;
}

interface Capture {
  stamp: string;
  context: string;
  text: string;
  /** Relative path to the shot, empty if there isn't one. */
  shot: string;
  /** Usable marker, serialised. Empty for captures typed on the keyboard. */
  data: string;
}

interface Task {
  id: string;
  title: string;
  state: string;
  request: string;
  capture: string;
  parent: string;
}

/**
 * The framing sent for **one** capture.
 *
 * It carries everything a human would have had to re-explain: the page, the
 * exact element, and the remark as it was said. And it gives the agent the
 * right to refuse — a remark hiding an overhaul must not be handled quietly in
 * the middle of five trifles.
 */
function fixPrompt(sub: Task, c: Capture | undefined, page: string) {
  const where = c?.context ? `\nOù : ${c.context}` : "";
  return `Ajustement demandé sur ${page}.${where}

Remarque, dictée à voix haute puis transcrite : ${sub.request ?? sub.title}

La transcription est imparfaite : le jargon technique est en anglais, la phrase ne l'est pas forcément, et les deux se mélangent mal. Si un mot semble incongru, cherche le terme technique qu'il déforme phonétiquement. En cas de doute réel sur l'intention, ne devine pas : arrête-toi et demande.

Fais le changement, rien de plus. Ne commite pas : l'application s'en charge.

Tu as le droit de t'arrêter. Si ce n'est pas un ajustement — refonte, migration, architecture — ou si c'est plus compliqué que ça n'en avait l'air une fois le code sous les yeux, **ne fais rien** et réponds "À DISCUTER :" suivi de ce qui coince. Ce n'est pas un échec : ça ouvre une conversation, ce qui est parfois la bonne réponse.

Ton message final n'est lu par personne : il est réduit à une ligne dans une carte. N'explique rien, ne récapitule rien, ne propose pas de suite. Réponds UNIQUEMENT par une ligne "FAIT :" suivie de ce que tu as changé, en une phrase.`;
}

/**
 * Everything a note carries with it.
 *
 * Passed by value from one end to the other: that's what lets two notes live
 * at the same time without stealing each other's context.
 */
interface NoteContext {
  url: string;
  spot: string;
  marker: Spot;
  /** The shot is already on its way when the note starts. */
  shot: Promise<string>;
}

/** What we keep so we can go back. */
interface Spot {
  url: string;
  selector?: string;
  x?: number;
  y?: number;
  scroll?: { x: number; y: number };
  viewport?: { w: number; h: number };
}

/** Two addresses point at the same page if everything but the anchor matches. */
function samePage(a: string, b: string) {
  try {
    const x = new URL(a);
    const y = new URL(b);
    return x.origin === y.origin && x.pathname === y.pathname && x.search === y.search;
  } catch {
    return a === b;
  }
}

function spotOf(c: Capture): Spot | null {
  if (!c.data) return null;
  try {
    const s = JSON.parse(c.data) as Spot;
    return s.url ? s : null;
  } catch {
    return null;
  }
}

/**
 * The mark of a session in the parent task's request.
 *
 * We recognise it by its content rather than by a dedicated field: the file
 * stays readable and the model doesn't gain a column for a single use.
 */
const SESSION_MARK = "Retouches au fil de l'eau sur";

/** The shared generator. There was a second one here, in DD/MM/YYYY: both wrote
 *  into the same header. See `lib/stamp`. */
const stampNow = stamp;

/**
 * A capture's thumbnail.
 *
 * Loaded on demand and memoised: the panel can hold a hundred rows, we aren't
 * going to encode a hundred images to show eight.
 */
const thumbs = new Map<string, string>();

function Thumb({ projectId, path }: { projectId: string; path: string }) {
  const [src, setSrc] = useState(() => thumbs.get(path) ?? "");

  useEffect(() => {
    if (thumbs.has(path)) return setSrc(thumbs.get(path)!);
    let dead = false;
    void invoke<string>("capture_shot", { projectId, path })
      .then((d) => {
        thumbs.set(path, d);
        if (!dead) setSrc(d);
      })
      .catch(() => {});
    return () => {
      dead = true;
    };
  }, [projectId, path]);

  if (!src) return null;
  return <img {...cn("thumb")} src={src} alt="" />;
}

/** What a human would say while pointing at the spot. */
function describe(a: Annotate) {
  const bits: string[] = [];
  if (a.element?.label) bits.push(`« ${a.element.label} »`);
  if (a.element?.selector) bits.push(a.element.selector);
  else if (a.x != null && a.y != null) bits.push(`point ${a.x}×${a.y}`);
  if (a.viewport) bits.push(`vue ${a.viewport.w}×${a.viewport.h}`);
  return bits.join(" · ");
}

/**
 * A service's preview — the beginning of the validation harness.
 *
 * The page is no longer in an iframe but in **a native webview laid over**
 * this component. Two consequences that explain all the code below:
 *
 *   - a native webview doesn't follow the CSS flow. We are the ones measuring
 *     the hole and **telling** Rust its dimensions, on every change;
 *   - nothing we draw in that hole will be visible. So the panels live around
 *     it, never over it.
 */
export default function Preview({
  target,
  title,
  projectId,
}: {
  target: string;
  title: string;
  projectId: string;
}) {
  const t = useT();
  // The chrome is a child of the window: its label carries the suffix.
  const label = useMemo(
    () => getCurrentWebview().label.replace(/-chrome$/, ""),
    []
  );

  // The current address is that of the active tab, and Rust is its source: a
  // local state here could diverge from what is actually shown.
  const { tabs, active } = usePreviewTabs();
  const current = tabs[active]?.url ?? target;
  /** A fresh tab: no page laid down, the frame is ours. */
  const home = tabs[active]?.home ?? false;
  const loading = tabs[active]?.loading ?? false;
  const { list: who } = useIdentities(projectId);
  const mine = who.find((i) => i.id === (tabs[active]?.identity ?? ""));
  /** The ones you can choose: a temporary profile only opens from its link. */
  const lasting = who.filter((i) => !i.temp);
  /** Naming a new identity: the page opens in it as soon as it exists. */
  const [naming, setNaming] = useState(false);
  /** The account that has just reopened an expired session. */
  const [revived, setRevived] = useState("");
  const zoom = Math.round((tabs[active]?.zoom ?? 1) * 100);

  const [draft, setDraft] = useState(target);
  const [editing, setEditing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** One recording at a time — we only hold one button. */
  const [recording, setRecording] = useState(false);
  /** How many notes are transcribing right now. They don't wait. */
  const [working, setWorking] = useState(0);
  const [sidebar, setSidebar] = useState(false);
  const [captures, setCaptures] = useState<Capture[]>([]);
  const [armed, setArmed] = useState(false);
  const [pins, setPins] = useState(true);
  const [focused, setFocused] = useState<number | null>(null);
  const [tasks, setTasks] = useState<Task[]>([]);
  const [running, setRunning] = useState<string | null>(null);
  /** The current session's id. `null` = one-off mode. */
  const [session, setSession] = useState<string | null>(null);
  /** What the agent answered when it stopped. Blocks the queue. */
  const [stuck, setStuck] = useState<{ id: string; said: string } | null>(null);
  const busy = useRef(false);
  // Transcription is triggered by a listener mounted once: it must read the
  // current session, not the one from mount time.
  const sessionRef = useRef<string | null>(null);
  sessionRef.current = session;

  const refreshTasks = useCallback(() => {
    void invoke<Task[]>("tasks_list", { projectId })
      .then(setTasks)
      .catch(() => {});
  }, [projectId]);

  useEffect(refreshTasks, [refreshTasks]);
  useEffect(
    () => subscribe(listen("tasks://changed", refreshTasks)),
    [refreshTasks]
  );

  /**
   * **Les retouches restées `en_cours` alors que plus rien ne les mène.**
   *
   * Le jumeau de ce que fait l'atelier au montage, pour les sous-tâches — qui
   * sont à nous, et à nous seuls. La boucle de retouche bascule la sous-tâche
   * en `en_cours`, envoie le tour, puis attend `waitTurn` ; entre les deux, tout
   * ce qui pilote vit dans cette fenêtre. Un rechargement coupe le fil de
   * l'attente sans rien effacer sur le disque, et la retouche reste « en
   * cours » pour toujours, sa pastille grise sur la page, sans qu'aucun geste
   * ne la reprenne.
   *
   * **Le montage tranche**, parce qu'un projet n'a qu'une fenêtre d'aperçu —
   * `preview.rs` la nomme d'après le projet, précisément pour ça. Si celle qui
   * démarre n'a rien lancé, rien ne tourne.
   *
   * Vers `a_valider` : la retouche a peut-être été faite en entier avant la
   * coupure, et la remettre en attente la ferait refaire. C'est le même
   * arbitrage qu'à l'atelier, pour la même raison.
   */
  const reconciled = useRef(false);
  useEffect(() => {
    if (reconciled.current) return;
    reconciled.current = true;
    void (async () => {
      const all = await invoke<Task[]>("tasks_list", { projectId }).catch(
        () => [] as Task[]
      );
      // `parent` non vide, et rien d'autre : les tâches de premier rang sont
      // celles de l'atelier, qui les ramasse de son côté. Deux fenêtres qui
      // ramassent les mêmes se les arracheraient.
      const orphans = all.filter((t) => t.parent && t.state === "en_cours");
      if (orphans.length === 0) return;
      for (const t of orphans) {
        await invoke("task_set_state", {
          projectId,
          id: t.id,
          state: "a_valider",
          stamp: stampNow(),
        }).catch((e) => console.error(e));
      }
      refreshTasks();
    })();
  }, [projectId, refreshTasks]);

  /** The state of the subtask handling this capture, if there is one. */
  const stateOf = useCallback(
    (c: Capture) => tasks.find((t) => t.capture === c.stamp)?.state ?? null,
    [tasks]
  );

  /**
   * The project's bookmarks.
   *
   * One list for the bar's star, the home screen, and the tab names — which
   * live in another webview. Two copies would have ended up contradicting each
   * other: the star filled on a page absent from the grid.
   */
  const marks = useBookmarks();
  useEffect(() => {
    void bookmarks.load(projectId);
  }, [projectId]);

  const marked = useMemo(
    () => marks.some((b) => sameUrl(b.url, current)),
    [marks, current]
  );

  /**
   * A fresh tab gives the keyboard to the address bar.
   *
   * That's what every browser does, and for a reason: you open a tab to go
   * somewhere. With no page laid over it, the focus is ours — there is nobody
   * to take it from.
   */
  const bar = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (home) bar.current?.focus();
  }, [home, tabs[active]?.id]);

  const act = useCallback(
    (what: string) => void previewTabs.do(what).catch((e) => setError(String(e))),
    []
  );

  // The keyboard is in the page most of the time, and the page's own ear is in
  // Rust. This is for when it is here: same gestures.
  useEffect(() => {
    const down = (e: KeyboardEvent) => {
      const what = previewShortcut(e);
      if (!what) return;
      e.preventDefault();
      act(what);
    };
    window.addEventListener("keydown", down);
    return () => window.removeEventListener("keydown", down);
  }, [act]);

  // Asked from the page: Rust has already given us the keyboard.
  useEffect(
    () =>
      subscribe(
        listenHere("preview://address", () => {
          bar.current?.focus();
          bar.current?.select();
        })
      ),
    []
  );

  // A session that expired and was reopened: said, because the page you get isn't
  // the one the site had sent you to.
  useEffect(
    () =>
      subscribe(
        listenHere<{ account: string; error?: string }>("preview://revived", ({ payload }) => {
          if (payload.error) setError(payload.error);
          else setRevived(payload.account);
        })
      ),
    []
  );
  useEffect(() => {
    if (!revived) return;
    const timer = setTimeout(() => setRevived(""), 6000);
    return () => clearTimeout(timer);
  }, [revived]);

  /** What the identity list asks for: `switch:`, `beside:` or `new:`, then whose. */
  const pickIdentity = (what: string) => {
    if (what === "create") return setNaming(true);
    const [verb, id] = [what.slice(0, what.indexOf(":")), what.slice(what.indexOf(":") + 1)];
    const tab = tabs[active]?.id;
    if (!tab) return;
    const done = verb === "new" ? previewTabs.open("", projectId, id) : previewTabs.become(tab, id, verb === "beside");
    void done.catch((e) => setError(String(e)));
  };

  const hole = useRef<HTMLDivElement>(null);
  const rec = useRef<MediaRecorder | null>(null);
  const meter = useRef<{ ctx: AudioContext; timer: number } | null>(null);
  /** Spot to highlight again as soon as the page announces it is ready. */
  const pending = useRef<Spot | null>(null);

  useEffect(() => {
    if (!editing) setDraft(current);
  }, [current, editing]);

  // Another tab came forward while the bar had the keyboard: what was being
  // typed belonged to the one before.
  useEffect(() => setDraft(current), [tabs[active]?.id]);

  // The list is re-read from the file rather than stacked in memory: what we
  // show is what is really written in the project.
  const reload = useCallback(() => {
    void invoke<Capture[]>("captures_list", { projectId })
      .then(setCaptures)
      .catch(() => {});
  }, [projectId]);

  /** What is laid on the page, recomputed and sent back. */
  const paint = useRef<() => void>(() => {});

  // On mount, not only when the panel opens: the markers laid on the page
  // depend on this list. Tying it to the panel made them invisible until you
  // had opened it once.
  useEffect(reload, [reload]);

  // Rust remembers it and tells every page that arrives.
  useEffect(() => {
    void invoke("preview_annotate", { label, on: armed }).catch((e) => {
      setArmed(false);
      if (armed) setError(String(e));
    });
    // Arming without giving the keyboard to the page forced you to click inside
    // it before `Alt` did anything.
    if (armed) void invoke("preview_focus", { label }).catch(() => {});
  }, [armed, label, current]);

  // The captures that talk about *this* page. The order is authoritative: it's
  // what ties a pin's number to its row in the panel.
  const here = useMemo(
    () =>
      captures
        .map((c) => ({ c, s: spotOf(c) }))
        .filter(
          (x): x is { c: Capture; s: Spot } =>
            !!x.s && samePage(x.s.url, current)
        ),
    [captures, current]
  );

  // A remark you can no longer see no longer exists: while it's there, it stays
  // laid on the spot it talks about.
  useEffect(() => {
    const send = () => {
      const payload = here.map(({ c, s }) => ({
        selector: s.selector,
        x: s.x,
        y: s.y,
        scroll: s.scroll,
        text: c.text,
        // Progress is read **on the page**, at the spot the remark was about.
        // It's the validation harness with no extra screen.
        state: running === c.stamp ? "en_cours" : (stateOf(c) ?? ""),
      }));
      void invoke("preview_pins", {
        label,
        pins: JSON.stringify(payload),
        visible: pins,
      }).catch(() => {});
    };
    paint.current = send;
    send();
  }, [here, pins, label, current, tasks, running, stateOf]);

  /**
   * Level metering, pushed into the page while recording.
   *
   * Twelve times a second is enough for the eye, and it's only twelve calls a
   * second while you speak — never at rest.
   */
  const stopMeter = useCallback(() => {
    if (!meter.current) return;
    clearInterval(meter.current.timer);
    void meter.current.ctx.close();
    meter.current = null;
    void invoke("preview_level", { label, level: 0 }).catch(() => {});
  }, [label]);

  const startMeter = useCallback(
    (stream: MediaStream) => {
      stopMeter();
      try {
        const ctx = new AudioContext();
        const analyser = ctx.createAnalyser();
        analyser.fftSize = 512;
        ctx.createMediaStreamSource(stream).connect(analyser);
        const buf = new Uint8Array(analyser.frequencyBinCount);

        const timer = window.setInterval(() => {
          analyser.getByteTimeDomainData(buf);
          let sum = 0;
          for (const v of buf) sum += (v - 128) * (v - 128);
          const rms = Math.sqrt(sum / buf.length) / 128;
          // Square root: the ear is logarithmic, a raw level would stay stuck to
          // the floor for a normal voice.
          void invoke("preview_level", {
            label,
            level: Math.min(1, Math.sqrt(rms) * 1.9),
          }).catch(() => {});
        }, 80);

        meter.current = { ctx, timer };
      } catch {
        // With no metering, the indicator pulses on its own clock anyway.
      }
    },
    [label, stopMeter]
  );

  const goTo = useCallback(
    (s: Spot) => {
      if (samePage(s.url, current)) {
        if (s.selector) void invoke("preview_reveal", { label, selector: s.selector });
        return;
      }
      // The page isn't there yet: we keep it, and aim when it announces it is
      // ready.
      pending.current = s;
      void invoke("preview_navigate", { label, url: s.url });
    },
    [current, label]
  );

  /** Measure the hole and tell Rust. Everything starts there. */
  const place = useCallback(() => {
    const el = hole.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    void invoke("preview_bounds", {
      label,
      x: r.left,
      y: r.top,
      width: r.width,
      height: r.height,
    });
  }, [label]);

  useEffect(() => {
    place();
    const ro = new ResizeObserver(place);
    if (hole.current) ro.observe(hole.current);
    window.addEventListener("resize", place);
    return () => {
      ro.disconnect();
      window.removeEventListener("resize", place);
    };
  }, [place]);

  /**
   * Transcribe then save, **without blocking what follows**.
   *
   * Everything a note needs is passed to it as arguments: the spot, the marker,
   * the shot, the page. Nothing is re-read from a shared reference — otherwise
   * a second note would overwrite the first one's context while it was still
   * transcribing, and the remark would land on the wrong element. That's what
   * parallelising made possible.
   */
  const transcribe = useCallback(
    async (mime: string, parts: BlobPart[], ctx: NoteContext) => {
      setWorking((n) => n + 1);
      try {
        const blob = new Blob(parts, { type: mime });
        const audio = Array.from(new Uint8Array(await blob.arrayBuffer()));
        const [text, shotPath] = await Promise.all([
          invoke<string>("voice_transcribe", { projectId, audio, mime }),
          ctx.shot,
        ]);
        // The same timestamp serves as the capture's identity and as the link
        // from the subtask: so it must be kept, not recomputed.
        const stampAt = stampNow();
        await invoke("capture_create", {
          projectId,
          capture: {
            text,
            url: ctx.url,
            service: title,
            spot: ctx.spot,
            data: ctx.marker ? JSON.stringify(ctx.marker) : "",
            shot: shotPath,
          },
          stamp: stampAt,
        });
        // A capture you don't see land doesn't look like it exists: we open the
        // panel the first time.
        setSidebar(true);
        reload();

        // In a session, the remark enters the queue with nothing to click. That's
        // the whole mode: you speak, it goes.
        if (sessionRef.current) {
          // The title is a clean excerpt, the request keeps the verbatim.
          await api.create(projectId, shortTitle(text), text, {
            parent: sessionRef.current,
            capture: stampAt,
            shot: shotPath,
          });
          refreshTasks();
        }
      } catch (e) {
        setError(String(e));
      } finally {
        setWorking((n) => Math.max(0, n - 1));
      }
    },
    [projectId, title, reload, refreshTasks]
  );

  /**
   * The gesture comes from our script in the page, through Rust. The microphone,
   * though, is ours: the page has neither our origin nor our permission, and it
   * is better that it stays that way.
   */
  useEffect(
    () =>
      subscribe(
        listenHere<Annotate>("preview://annotate", async (e) => {
          const a = e.payload;
          if (a.project !== projectId) return;

          if (a.phase === "stop") {
            if (rec.current?.state === "recording") rec.current.stop();
            rec.current = null;
            stopMeter();
            return;
          }

          if (a.phase === "ready") {
            // New page, new script: it knows nothing of the markers until we
            // give them back to it.
            paint.current();
            const want = pending.current;
            pending.current = null;
            if (want?.selector) {
              void invoke("preview_reveal", {
                label,
                selector: want.selector,
              });
            }
            return;
          }

          if (a.phase === "pin") {
            setSidebar(true);
            setFocused(a.index ?? null);
            return;
          }

          setError(null);

          // The whole context of THIS note, frozen here and carried to the end
          // by the closure. Nothing will go back through a shared reference: so
          // the next note can start before this one has finished.
          const ctx: NoteContext = {
            url: a.url ?? current,
            spot: describe(a),
            marker: {
              url: a.url ?? current,
              selector: a.element?.selector,
              x: a.x,
              y: a.y,
              scroll: a.scroll,
              viewport: a.viewport,
            },
            // The shot is taken **now**, not at the end: what we want to keep is
            // the state at the moment they pointed.
            shot: a.element?.rect
              ? invoke<string>("preview_shot", {
                  label,
                  projectId,
                  stamp: stampNow(),
                  x: a.element.rect.x,
                  y: a.element.rect.y,
                  width: a.element.rect.w,
                  height: a.element.rect.h,
                }).catch(() => "")
              : Promise.resolve(""),
          };

          try {
            // First note: permission is asked here. After that the stream stays
            // open and recording starts with no delay — but we check it is
            // alive, see `lib/mic`.
            const stream = await micStream();
            // One buffer per recording, not a shared one: two overlapping notes
            // would mix their audio.
            const parts: BlobPart[] = [];
            const mime = pickMime();
            const mr = new MediaRecorder(stream, mime ? { mimeType: mime } : {});
            const since = Date.now();
            mr.ondataavailable = (ev) => {
              if (ev.data.size) parts.push(ev.data);
            };
            mr.onstop = () => {
              setRecording(false);
              // A gesture too short isn't a note: we say nothing about it.
              if (Date.now() - since < MIN_MS) return;
              if (wasSilenced(stream)) {
                setError(t("conversation.micNothing"));
                return;
              }
              void transcribe(mr.mimeType || mime || "audio/webm", parts, ctx);
            };
            rec.current = mr;
            mr.start();
            startMeter(stream);
            setRecording(true);
          } catch (err) {
            stopMeter();
            setRecording(false);
            setError(`micro indisponible — ${String(err)}`);
          }
        })
      ),
    [projectId, transcribe, label, current, startMeter, stopMeter]
  );

  useEffect(() => releaseMic, []);

  const go = (raw: string) => {
    // An empty field isn't an address. Without this, `Enter` on a fresh tab went
    // to `http://` and raised a parse error.
    if (!raw.trim()) return;
    const next = /^https?:\/\//.test(raw) ? raw : `http://${raw}`;
    setEditing(false);
    void invoke("preview_navigate", { label, url: next }).catch((e) =>
      setError(String(e))
    );
  };

  const show = (device: string) =>
    void invoke("preview_device", { label, device }).catch((e) => setError(String(e)));

  /** Set aside, or remove. The same button says which of the two it will do. */
  const toggleMark = () => {
    if (!current) return;
    if (marked) bookmarks.remove(projectId, current);
    else void bookmarks.add(projectId, current, tabs[active]?.title ?? "");
  };

  /**
   * The central gesture: a batch of remarks becomes work done.
   *
   * Sequential, one capture at a time, and **the application is the one that
   * commits** between each — the agent writes code, it doesn't touch git (§6).
   * Hence one turn per capture rather than a single pass: it's a bit slower,
   * but every fix has its commit, so its way back.
   */
  const resolve = async () => {
    const todo = here.filter(({ c }) => !stateOf(c));
    if (running || todo.length === 0) return;

    setError(null);
    setRunning("…");
    try {
      const created = await invoke<Task[]>("captures_resolve", {
        projectId,
        items: todo.map(({ c }) => [c.stamp, c.text]),
        page: current,
        stamp: stampNow(),
      });
      setTasks((prev) => [...created, ...prev]);
      await stream.start(projectId);

      for (const sub of created.filter((t) => t.capture)) {
        setRunning(sub.capture);
        await invoke("task_set_state", {
          projectId,
          id: sub.id,
          state: "en_cours",
          stamp: stampNow(),
        });
        refreshTasks();

        const c = captures.find((x) => x.stamp === sub.capture);
        await stream.prompt(fixPrompt(sub, c, current), {
          echoText: sub.title,
        });
        const said = await stream.waitTurn();

        await invoke("task_set_result", {
          projectId,
          id: sub.id,
          result: said.trim().slice(-1200) || "sans rendu",
          checks: [],
          stamp: stampNow(),
        });
        refreshTasks();
      }
    } catch (e) {
      setError(String(e));
    } finally {
      setRunning(null);
      refreshTasks();
    }
  };

  // ------------------------------------------------------------ as you go

  /** What is waiting its turn in the session, in arrival order. */
  const queued = useMemo(
    () =>
      session
        ? tasks
            .filter((t) => t.parent === session && t.state === "en_attente")
            .sort((a, b) => a.id.localeCompare(b.id))
        : [],
    [tasks, session]
  );

  /** A hard ceiling: past it the queue stops and asks (invariant 5). */
  const FULL = 5;

  /**
   * Handles a subtask, from prompt to result.
   *
   * The only special case is the agent stopping on purpose: that isn't a
   * failure, it's a question. We pause the queue and show what it says — that's
   * the moment a conversation makes sense.
   */
  const step = useCallback(
    async (sub: Task) => {
      setRunning(sub.capture || sub.id);
      await invoke("task_set_state", {
        projectId,
        id: sub.id,
        state: "en_cours",
        stamp: stampNow(),
      });
      refreshTasks();

      const c = captures.find((x) => x.stamp === sub.capture);
      await stream.prompt(fixPrompt(sub, c, current), { echoText: sub.title });
      const said = (await stream.waitTurn()).trim();

      if (/À DISCUTER\s*:/i.test(said)) {
        await invoke("task_set_state", {
          projectId,
          id: sub.id,
          state: "bloquee",
          stamp: stampNow(),
        });
        setStuck({ id: sub.id, said: said.replace(/^[\s\S]*?À DISCUTER\s*:/i, "").trim() });
      } else {
        await invoke("task_set_result", {
          projectId,
          id: sub.id,
          result: said.slice(-1200) || "sans rendu",
          checks: [],
          stamp: stampNow(),
        });
      }
      refreshTasks();
    },
    [projectId, captures, current, refreshTasks]
  );

  /**
   * The session's engine. It pulls a task as soon as nothing is in flight — so
   * you can carry on talking while it works, which is the whole point of the
   * mode.
   */
  useEffect(() => {
    if (!session || stuck || busy.current || queued.length === 0) return;
    if (queued.length > FULL) return;

    busy.current = true;
    void (async () => {
      try {
        await stream.start(projectId);
        await step(queued[0]);
      } catch (e) {
        setError(String(e));
      } finally {
        busy.current = false;
        setRunning(null);
      }
    })();
  }, [session, stuck, queued, projectId, step]);

  /** A session open on this page, if there is one already. */
  const openSession = useCallback(
    () =>
      tasks.find(
        (t) =>
          !t.parent &&
          t.state !== "terminee" &&
          t.request.includes(SESSION_MARK) &&
          samePage(t.request.slice(t.request.indexOf("http")), current)
      ) ?? null,
    [tasks, current]
  );

  // Closing and reopening the window must not open a second session on the same
  // page: the state lives in the files, not in this component.
  useEffect(() => {
    if (session) return;
    const found = openSession();
    if (found) setSession(found.id);
  }, [session, openSession]);

  const toggleSession = async () => {
    if (session) {
      // Closing means writing the closure — otherwise you find it open again on
      // the next start.
      await invoke("task_set_state", {
        projectId,
        id: session,
        state: "terminee",
        stamp: stampNow(),
      }).catch(() => {});
      setSession(null);
      refreshTasks();
      return;
    }

    setStuck(null);
    const already = openSession();
    if (already) return setSession(already.id);

    const path = (() => {
      try {
        return new URL(current).pathname;
      } catch {
        return "cette page";
      }
    })();
    const t = await api.create(
      projectId,
      // The date distinguishes two sessions on the same page: without it, four
      // tasks are called “Session on /” and the list says nothing any more.
      `Séance sur ${path} — ${new Date().toLocaleString("fr-FR", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" })}`,
      `${SESSION_MARK} ${current}`
    );
    setSession(t.id);
    refreshTasks();
  };

  const remove = async (c: Capture) => {
    try {
      await invoke("capture_delete", { projectId, stamp: c.stamp });
      reload();
    } catch (e) {
      setError(String(e));
    }
  };

  return (
    <div {...cn("Preview")}>
      <div {...cn("addressbar")}>
        <button
          {...cn(":icon")}
          title={t("preview.back")}
          onClick={() => act("back")}
        >
          <ArrowLeft size={13} strokeWidth={1.75} />
        </button>
        <button
          {...cn(":icon")}
          title={t("preview.forward")}
          onClick={() => act("forward")}
        >
          <ArrowRight size={13} strokeWidth={1.75} />
        </button>
        <button
          {...cn(":icon")}
          title={t(loading ? "preview.stop" : "preview.reload")}
          disabled={home}
          onClick={() => act(loading ? "stop" : "reload")}
        >
          {loading ? (
            <X size={14} strokeWidth={1.75} />
          ) : (
            <RotateCw size={13} strokeWidth={1.75} />
          )}
        </button>

        {/* Whose sessions this page has. A native list, for the reason given at
            the device's: ours would open under the page. */}
        {WINDOWS && (
          <label
            {...cn("identity")}
            title={t("identity.tab", { name: identityName(mine) })}
          >
            {mine && who.length > 1 ? (
              <IdentityMark identity={mine} />
            ) : (
              <UserRound size={13} strokeWidth={1.75} />
            )}
            <select
              aria-label={t("identity.tab", { name: identityName(mine) })}
              value=""
              onChange={(e) => {
                pickIdentity(e.target.value);
                e.target.blur();
              }}
            >
              <option value="" hidden />
              {lasting.length > 1 && (
                <optgroup label={t("identity.switch")}>
                  {lasting.filter((i) => i !== mine).map((i) => (
                    <option key={i.id} value={`switch:${i.id}`}>
                      {identityName(i)}
                    </option>
                  ))}
                </optgroup>
              )}
              {lasting.length > 1 && !home && (
                <optgroup label={t("identity.duplicate")}>
                  {lasting.filter((i) => i !== mine).map((i) => (
                    <option key={i.id} value={`beside:${i.id}`}>
                      {identityName(i)}
                    </option>
                  ))}
                </optgroup>
              )}
              {lasting.length > 1 && (
                <optgroup label={t("identity.open")}>
                  {lasting.map((i) => (
                    <option key={i.id} value={`new:${i.id}`}>
                      {identityName(i)}
                    </option>
                  ))}
                </optgroup>
              )}
              <option value="create">{t("identity.new")}</option>
            </select>
          </label>
        )}

        {/* The star is placed **inside** the field, on the right. It's the place
            every browser gives it, and it is the right one: setting a page aside
            talks about the address, not about the window. */}
        <div {...cn("urlwrap")}>
          <input
            {...cn("url")}
            ref={bar}
            value={draft}
            spellCheck={false}
            placeholder={home ? t("preview.enterAddress") : undefined}
            onFocus={() => setEditing(true)}
            onBlur={() => setEditing(false)}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") go(draft);
              if (e.key === "Escape") {
                setDraft(current);
                (e.target as HTMLInputElement).blur();
              }
            }}
          />
          {/* Nothing to set aside on an empty tab: the button disappears rather
              than sit there greyed out, meaning nothing. */}
          {!home && (
            <button
              {...cn("star", { on: marked })}
              title={t(marked ? "preview.removeBookmark" : "preview.addBookmark")}
              onClick={toggleMark}
            >
              <Star
                size={13}
                strokeWidth={1.75}
                fill={marked ? "currentColor" : "none"}
              />
            </button>
          )}
        </div>

        {/* Only when it says something: at 100 % there is nothing to undo. */}
        {!home && zoom !== 100 && (
          <button
            {...cn("zoom")}
            title={t("preview.zoomReset")}
            onClick={() => act("zoom-reset")}
          >
            {zoom} %
          </button>
        )}

        {/* A native list, against the house rule: ours would open **under** the
            page. The system draws this one, above everything. */}
        {WINDOWS && !home && (
          <label
            {...cn("device", { on: !!tabs[active]?.device })}
            title={t("preview.device")}
          >
            <Smartphone size={13} strokeWidth={1.75} />
            <select
              aria-label={t("preview.device")}
              value={tabs[active]?.device ?? ""}
              onChange={(e) => {
                show(e.target.value);
                e.target.blur();
              }}
            >
              <option value="">{t("preview.deviceNone")}</option>
              <option value="iphone">iPhone</option>
              <option value="android">Android</option>
              <option value="tablette">{t("preview.deviceTablet")}</option>
            </select>
          </label>
        )}

        {WINDOWS && !home && (
          <button
            {...cn(":icon")}
            title={t("preview.devtools")}
            onClick={() => act("devtools")}
          >
            <Code2 size={14} strokeWidth={1.75} />
          </button>
        )}

        <button
          {...cn(":icon")}
          title={t("preview.openExternal")}
          onClick={() => void invoke("open_external", { url: current })}
        >
          <ExternalLink size={13} strokeWidth={1.75} />
        </button>

        {/* A state, not a sentence. The instructions are on hover: they serve
            once, they have no business occupying the bar permanently. */}
        <button
          {...cn("mic", { on: armed, live: recording })}
          title={
            t(armed ? "preview.annotationOn" : "preview.annotationOff")
          }
          onClick={() => setArmed((v) => !v)}
        >
          <Mic size={14} strokeWidth={1.75} />
        </button>

        {/* The count is shown: a button that “does nothing” because there is
            nothing to show must say so, not stay mute. */}
        {/* The session: you speak, it goes. It stays open until you cut it, and
            accumulates the page's remarks. */}
        <button
          {...cn("mic", { on: !!session, live: !!stuck })}
          title={
            session
              ? t("preview.sessionOn", { count: queued.length })
              : t("preview.sessionOff")
          }
          onClick={() => void toggleSession()}
        >
          <Waves size={14} strokeWidth={1.75} />
        </button>

        <button
          {...cn(
            ":icon",
            "pinBtn",
            pins && here.length > 0 ? "active" : undefined
          )}
          disabled={here.length === 0}
          title={
            here.length === 0
              ? t("preview.noPins")
              : t(pins ? "preview.hidePins" : "preview.showPins", {
                  count: here.length,
                })
          }
          onClick={() => setPins((v) => !v)}
        >
          <MapPin size={13} strokeWidth={1.75} />
          {here.length > 0 && <span {...cn("badge")}>{here.length}</span>}
        </button>

        <button
          {...cn(":icon", sidebar ? "active" : undefined)}
          title={t("preview.captures")}
          onClick={() => setSidebar((v) => !v)}
        >
          <PanelRight size={13} strokeWidth={1.75} />
        </button>
      </div>

      <div {...cn("progress", { on: loading })} />

      {naming && (
        <div {...cn("naming")}>
          <IdentityForm
            projectId={projectId}
            onDone={(saved) => {
              setNaming(false);
              if (saved) pickIdentity(`${home ? "switch" : "beside"}:${saved.id}`);
            }}
          />
        </div>
      )}

      <div {...cn("middle")}>
        {/* The hole. Nothing we draw in it is visible while a page is laid over
            it — except on a fresh tab, which has none. */}
        <div {...cn("hole")} ref={hole}>
          {home && (
            <PreviewHome
              bookmarks={marks}
              onOpen={(url) => go(url)}
              onRename={(url, title) => bookmarks.rename(projectId, url, title)}
              onRemove={(url) => bookmarks.remove(projectId, url)}
            />
          )}
        </div>

        {sidebar && (
          <aside {...cn("sidebar")}>
            <div {...cn("sidehead")}>
              {t("captures.title")}
              <span {...cn("count")}>{captures.length}</span>
            </div>

            {/* The central gesture. It asks for no name and no form: the task
                and its subtasks are a by-product of the click. */}
            {here.some(({ c }) => !stateOf(c)) && (
              <button
                {...cn(":btn", ":sm", ":primary", "resolve")}
                disabled={!!running}
                onClick={() => void resolve()}
              >
                <Wand2 size={13} strokeWidth={1.75} />
                {running
                  ? "working…"
                  : `Resolve ${here.filter(({ c }) => !stateOf(c)).length} capture${
                      here.filter(({ c }) => !stateOf(c)).length > 1 ? "s" : ""
                    }`}
              </button>
            )}
            <div {...cn("list")}>
              {captures.length === 0 && (
                <p {...cn("empty")}>{t("preview.noCaptures")}</p>
              )}
              {captures.map((c, i) => {
                const s = spotOf(c);
                // The number shown is the pin's, so only for what is actually
                // laid on the current page.
                const rank = here.findIndex((h) => h.c === c);
                return (
                  <ContextMenu
                    key={i}
                    options={[
                      {
                        label: "Delete",
                        icon: <Trash2 size={12} strokeWidth={1.75} />,
                        danger: true,
                        onSelect: () => void remove(c),
                      },
                    ]}
                  >
                    <div
                      {...cn("item", { focus: rank >= 0 && rank === focused })}
                    >
                    <div {...cn("itemHead")}>
                      {rank >= 0 && (
                        <span {...cn("rank", { state: stateOf(c) ?? "todo" })}>
                          {rank + 1}
                        </span>
                      )}
                      <span {...cn("stamp")}>
                        {running === c.stamp ? "working…" : c.stamp}
                      </span>
                      {s && (
                        <button
                          {...cn("goto")}
                          title={
                            samePage(s.url, current)
                              ? t("preview.showOnPage")
                              : t("preview.goTo", { url: s.url })
                          }
                          onClick={() => goTo(s)}
                        >
                          <Crosshair size={12} strokeWidth={1.75} />
                        </button>
                      )}
                    </div>
                    {c.shot && <Thumb projectId={projectId} path={c.shot} />}
                    {/* The context stays attached — on hover, and in the file —
                        but it no longer occupies the list: you come here to read
                        remarks, not URLs. */}
                      <div {...cn("text")} title={c.context}>
                        {c.text}
                      </div>
                    </div>
                  </ContextMenu>
                );
              })}
            </div>
          </aside>
        )}
      </div>

      {/* An agent stopping on purpose isn't an error: it's the only moment of
          the session that really deserves your attention. */}
      {stuck && (
        <div {...cn("strip", "talk")}>
          <MessageCircleQuestion size={13} strokeWidth={1.75} />
          <span {...cn("last")}>{stuck.said}</span>
          <button
            {...cn("dismiss")}
            onClick={() => {
              setStuck(null);
              void invoke("task_set_state", {
                projectId,
                id: stuck.id,
                state: "en_attente",
                stamp: stampNow(),
              }).then(refreshTasks);
            }}
          >
            retry
          </button>
          <button {...cn("dismiss")} onClick={() => setStuck(null)}>
            set aside
          </button>
        </div>
      )}

      {session && queued.length > FULL && (
        <div {...cn("strip", "talk")}>
          <TriangleAlert size={13} strokeWidth={1.75} />
          <span {...cn("last")}>
            {queued.length} remarques en attente — la file s'arrête là. Laisse-la
            se vider, ou clos la séance.
          </span>
        </div>
      )}

      {error && (
        <div {...cn("strip", "bad")}>
          <TriangleAlert size={13} strokeWidth={1.75} />
          <span>{error}</span>
          <button {...cn("dismiss")} onClick={() => setError(null)}>
            fermer
          </button>
        </div>
      )}

      {revived && (
        <div {...cn("strip")}>
          <Check size={12} strokeWidth={2.5} />
          <span {...cn("last")}>{t("identity.revived", { name: revived })}</span>
        </div>
      )}

      {/* Transcriptions block nothing: we say how many are running, we don't
          pretend the application is busy. */}
      {working > 0 && (
        <div {...cn("strip")}>
          <Check size={12} strokeWidth={2.5} />
          <span {...cn("last")}>
            {working > 1
              ? `${working} notes en cours de transcription`
              : "transcription…"}
          </span>
        </div>
      )}
    </div>
  );
}
