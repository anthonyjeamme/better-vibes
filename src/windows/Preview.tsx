import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { shortTitle, stamp } from "../lib/stamp";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import {
  ArrowLeft,
  ArrowRight,
  Check,
  Crosshair,
  ExternalLink,
  MapPin,
  Mic,
  PanelRight,
  RotateCw,
  MessageCircleQuestion,
  Star,
  Trash2,
  TriangleAlert,
  Wand2,
  Waves,
} from "lucide-react";
import ContextMenu from "../components/ContextMenu";
import PreviewHome, { type Bookmark } from "../components/PreviewHome";
import getClassName from "../lib/classname";
import { subscribe } from "../lib/subscribe";
import { stream } from "../store/acpStream";
import { usePreviewTabs } from "../store/previewTabs";
import { tasks as api } from "../tasks";
import styles from "./Preview.module.scss";

const cn = getClassName(styles);

/** Contexte du point désigné, tel que l'envoie le script injecté. */
interface Annotate {
  project: string;
  /** L'onglet d'où vient le geste. */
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
  /** Chemin relatif de la photo, vide s'il n'y en a pas. */
  shot: string;
  /** Repère exploitable, sérialisé. Vide pour les captures écrites au clavier. */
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
 * Le cadrage envoyé pour **une** capture.
 *
 * Il porte tout ce qu'un humain aurait dû réexpliquer : la page, l'élément
 * exact, et la remarque telle qu'elle a été dite. Et il donne à l'agent le
 * droit de refuser — une remarque qui cache une refonte ne doit pas être
 * traitée en douce au milieu de cinq broutilles.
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
 * Tout ce qu'une note emporte avec elle.
 *
 * Passé par valeur d'un bout à l'autre : c'est ce qui permet à deux notes de
 * vivre en même temps sans se voler leur contexte.
 */
interface NoteContext {
  url: string;
  spot: string;
  marker: Spot;
  /** La photo est déjà en route quand la note commence. */
  shot: Promise<string>;
}

/** Ce qu'on garde pour pouvoir y retourner. */
interface Spot {
  url: string;
  selector?: string;
  x?: number;
  y?: number;
  scroll?: { x: number; y: number };
  viewport?: { w: number; h: number };
}

/** Deux adresses désignent la même page si tout compte sauf l'ancre. */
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
 * Marque d'une séance dans la demande de la tâche parente.
 *
 * On la reconnaît par son contenu plutôt que par un champ dédié : le fichier
 * reste lisible et le modèle ne gagne pas une colonne pour un seul usage.
 */
const SESSION_MARK = "Retouches au fil de l'eau sur";

/** Le générateur commun. Il y en avait un second ici, en JJ/MM/AAAA : les deux
 *  écrivaient dans le même en-tête. Voir `lib/stamp`. */
const stampNow = stamp;

/**
 * La vignette d'une capture.
 *
 * Chargée à la demande et mémorisée : le panneau peut contenir cent lignes, on
 * ne va pas encoder cent images pour en montrer huit.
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

function pickMime() {
  for (const m of ["audio/webm;codecs=opus", "audio/webm", "audio/ogg"]) {
    if (MediaRecorder.isTypeSupported(m)) return m;
  }
  return "";
}

/** Ce qu'un humain dirait en montrant l'endroit du doigt. */
function describe(a: Annotate) {
  const bits: string[] = [];
  if (a.element?.label) bits.push(`« ${a.element.label} »`);
  if (a.element?.selector) bits.push(a.element.selector);
  else if (a.x != null && a.y != null) bits.push(`point ${a.x}×${a.y}`);
  if (a.viewport) bits.push(`vue ${a.viewport.w}×${a.viewport.h}`);
  return bits.join(" · ");
}

/**
 * Aperçu d'un service — amorce du harnais de validation.
 *
 * La page n'est plus dans une iframe mais dans **une webview native posée
 * par-dessus** ce composant. Deux conséquences qui expliquent tout le code
 * ci-dessous :
 *
 *   - une webview native ne suit pas le flux CSS. C'est nous qui mesurons le
 *     trou et qui **disons** ses dimensions à Rust, à chaque changement ;
 *   - rien de ce qu'on dessine dans ce trou ne sera visible. Les panneaux
 *     vivent donc autour, jamais au-dessus.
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
  // Le chrome est un enfant de la fenêtre : son étiquette porte le suffixe.
  const label = useMemo(
    () => getCurrentWebview().label.replace(/-chrome$/, ""),
    []
  );

  // L'adresse courante est celle de l'onglet actif, et Rust en est la source :
  // un état local ici pourrait diverger de ce qui est réellement affiché.
  const { tabs, active } = usePreviewTabs();
  const current = tabs[active]?.url ?? target;
  /** Onglet neuf : pas de page posée, le cadre est à nous. */
  const home = tabs[active]?.home ?? false;

  const [draft, setDraft] = useState(target);
  const [editing, setEditing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** Un enregistrement à la fois — on ne tient qu'un bouton. */
  const [recording, setRecording] = useState(false);
  /** Combien de notes transcrivent en ce moment. Elles n'attendent pas. */
  const [working, setWorking] = useState(0);
  const [sidebar, setSidebar] = useState(false);
  const [captures, setCaptures] = useState<Capture[]>([]);
  const [armed, setArmed] = useState(false);
  const [pins, setPins] = useState(true);
  const [focused, setFocused] = useState<number | null>(null);
  const [tasks, setTasks] = useState<Task[]>([]);
  const [running, setRunning] = useState<string | null>(null);
  /** Identifiant de la séance en cours. `null` = mode au coup par coup. */
  const [session, setSession] = useState<string | null>(null);
  /** Ce que l'agent a répondu quand il s'est arrêté. Bloque la file. */
  const [stuck, setStuck] = useState<{ id: string; said: string } | null>(null);
  const busy = useRef(false);
  // La transcription est déclenchée par un écouteur monté une fois : elle doit
  // lire la séance courante, pas celle du montage.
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

  /** L'état de la sous-tâche qui traite cette capture, s'il y en a une. */
  const stateOf = useCallback(
    (c: Capture) => tasks.find((t) => t.capture === c.stamp)?.state ?? null,
    [tasks]
  );

  /**
   * Les favoris du projet.
   *
   * Un seul état pour l'étoile de la barre et pour l'accueil : ils parlent de
   * la même liste, et deux copies auraient fini par se contredire — l'étoile
   * pleine sur une page absente de la grille.
   */
  const [marks, setMarks] = useState<Bookmark[]>([]);
  useEffect(() => {
    void invoke<Bookmark[]>("bookmarks_list", { projectId })
      .then(setMarks)
      .catch(() => {});
  }, [projectId]);

  /** L'ancre désigne un endroit dans une page, pas une page. Comme côté Rust. */
  const marked = useMemo(() => {
    const cut = (u: string) => u.split("#")[0].replace(/\/$/, "");
    return marks.some((b) => cut(b.url) === cut(current));
  }, [marks, current]);

  /**
   * Un onglet neuf donne le clavier à la barre d'adresse.
   *
   * C'est ce que fait tout navigateur, et pour une raison : on ouvre un onglet
   * pour aller quelque part. Sans page posée par-dessus, le focus est à nous —
   * il n'y a personne à qui le prendre.
   */
  const bar = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (home) bar.current?.focus();
  }, [home, tabs[active]?.id]);

  const hole = useRef<HTMLDivElement>(null);
  const mic = useRef<MediaStream | null>(null);
  const rec = useRef<MediaRecorder | null>(null);
  const meter = useRef<{ ctx: AudioContext; timer: number } | null>(null);
  /** Endroit à remettre en évidence dès que la page annoncera être prête. */
  const pending = useRef<Spot | null>(null);

  useEffect(() => {
    if (!editing) setDraft(current);
  }, [current, editing]);

  // La liste se relit depuis le fichier plutôt que de s'empiler en mémoire :
  // ce qu'on montre est ce qui est réellement écrit dans le projet.
  const reload = useCallback(() => {
    void invoke<Capture[]>("captures_list", { projectId })
      .then(setCaptures)
      .catch(() => {});
  }, [projectId]);

  /** Ce qui est posé sur la page, recalculé et renvoyé. */
  const paint = useRef<() => void>(() => {});

  // Au montage, pas seulement à l'ouverture du panneau : les repères posés sur
  // la page dépendent de cette liste. La lier au panneau les rendait
  // invisibles tant qu'on ne l'avait pas ouvert une fois.
  useEffect(reload, [reload]);

  // Le script est réinjecté à chaque page : `current` en dépendance suffit à
  // le réarmer après une navigation, sans que l'utilisateur s'en aperçoive.
  useEffect(() => {
    void invoke("preview_annotate", { label, on: armed }).catch(() => {});
    // Armer sans donner le clavier à la page obligeait à cliquer dedans avant
    // que `Alt` ne serve à quelque chose.
    if (armed) void invoke("preview_focus", { label }).catch(() => {});
  }, [armed, label, current]);

  // Les captures qui parlent de *cette* page. L'ordre fait foi : c'est lui qui
  // relie le numéro d'un pin à sa ligne dans le panneau.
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

  // Une remarque qu'on ne voit plus n'existe plus : tant qu'elle est là, elle
  // reste posée sur l'endroit dont elle parle.
  useEffect(() => {
    const send = () => {
      const payload = here.map(({ c, s }) => ({
        selector: s.selector,
        x: s.x,
        y: s.y,
        scroll: s.scroll,
        text: c.text,
        // L'avancement se lit **sur la page**, à l'endroit dont la remarque
        // parlait. C'est le harnais de validation sans écran supplémentaire.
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
   * Mesure du niveau, poussée dans la page pendant l'enregistrement.
   *
   * Douze fois par seconde suffit à l'œil, et c'est douze `eval` par seconde
   * seulement pendant qu'on parle — jamais au repos.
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
          // Racine : l'oreille est logarithmique, un niveau brut resterait
          // collé au plancher pour une voix normale.
          void invoke("preview_level", {
            label,
            level: Math.min(1, Math.sqrt(rms) * 1.9),
          }).catch(() => {});
        }, 80);

        meter.current = { ctx, timer };
      } catch {
        // Sans mesure, le témoin pulse quand même sur son horloge.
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
      // La page n'est pas encore là : on retient, et on vise quand elle
      // annoncera être prête.
      pending.current = s;
      void invoke("preview_navigate", { label, url: s.url });
    },
    [current, label]
  );

  /** Mesurer le trou et le dire à Rust. Tout part de là. */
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
   * Transcrire puis enregistrer, **sans bloquer la suite**.
   *
   * Tout ce dont une note a besoin lui est passé en argument : l'endroit, le
   * repère, la photo, la page. Rien n'est relu dans une référence partagée —
   * sinon une deuxième note écraserait le contexte de la première pendant
   * qu'elle transcrit encore, et la remarque atterrirait sur le mauvais
   * élément. C'est ce que la parallélisation rendait possible.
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
        // Le même horodatage sert d'identité à la capture et de lien depuis la
        // sous-tâche : il faut donc le retenir, pas le recalculer.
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
        // Une capture qu'on ne voit pas atterrir n'a pas l'air d'exister :
        // on ouvre le panneau la première fois.
        setSidebar(true);
        reload();

        // En séance, la remarque entre dans la file sans qu'on ait rien à
        // cliquer. C'est tout le mode : on parle, ça part.
        if (sessionRef.current) {
          // Le titre est un extrait propre, la demande garde le verbatim.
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
   * Le geste vient de la page, par le serveur local. Le micro, lui, est chez
   * nous : la page n'a ni notre origine ni notre autorisation, et il vaut
   * mieux que ça reste ainsi.
   */
  useEffect(
    () =>
      subscribe(
        listen<Annotate>("preview://annotate", async (e) => {
          const a = e.payload;
          if (a.project !== projectId) return;

          if (a.phase === "stop") {
            if (rec.current?.state === "recording") rec.current.stop();
            rec.current = null;
            stopMeter();
            return;
          }

          if (a.phase === "ready") {
            // Seule la page connaît son titre, et c'est lui qu'on lit dans
            // l'onglet.
            if (a.tab) {
              void invoke("preview_tab_title", {
                label,
                id: a.tab,
                title: a.title ?? "",
              }).catch(() => {});
            }
            // Page neuve, script neuf : il ne sait rien des repères tant qu'on
            // ne les lui a pas redonnés.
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

          // Tout le contexte de CETTE note, figé ici et transporté jusqu'au
          // bout par la fermeture. Rien ne repassera par une référence
          // partagée : la note suivante peut donc démarrer avant que
          // celle-ci ait fini.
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
            // La photo se prend **maintenant**, pas à la fin : ce qu'on veut
            // garder, c'est l'état au moment où il a pointé.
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
            // Première note : l'autorisation se demande ici. Ensuite le flux
            // reste ouvert et l'enregistrement démarre sans délai.
            if (!mic.current) {
              mic.current = await navigator.mediaDevices.getUserMedia({
                audio: true,
              });
            }
            // Un tampon par enregistrement, pas un partagé : deux notes qui se
            // chevauchent mélangeraient leur audio.
            const parts: BlobPart[] = [];
            const mime = pickMime();
            const mr = new MediaRecorder(
              mic.current,
              mime ? { mimeType: mime } : {}
            );
            mr.ondataavailable = (ev) => {
              if (ev.data.size) parts.push(ev.data);
            };
            mr.onstop = () => {
              setRecording(false);
              void transcribe(mr.mimeType || mime || "audio/webm", parts, ctx);
            };
            rec.current = mr;
            mr.start();
            startMeter(mic.current);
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

  useEffect(
    () => () => {
      mic.current?.getTracks().forEach((t) => t.stop());
    },
    []
  );

  const go = (raw: string) => {
    // Un champ vide n'est pas une adresse. Sans ça, `Entrée` sur un onglet neuf
    // partait sur `http://` et remontait une erreur d'analyse.
    if (!raw.trim()) return;
    const next = /^https?:\/\//.test(raw) ? raw : `http://${raw}`;
    setEditing(false);
    void invoke("preview_navigate", { label, url: next }).catch((e) =>
      setError(String(e))
    );
  };

  const history = (action: "back" | "forward" | "reload") =>
    void invoke("preview_history", { label, action });

  /** Mettre de côté, ou retirer. Le même bouton dit lequel des deux il fera. */
  const toggleMark = () => {
    if (!current) return;
    const cmd = marked ? "bookmark_remove" : "bookmark_add";
    void invoke<Bookmark[]>(cmd, {
      projectId,
      url: current,
      title: tabs[active]?.title ?? "",
    })
      .then(setMarks)
      .catch((e) => setError(String(e)));
  };

  const unmark = (url: string) => {
    // L'écran d'abord : retirer un favori ne peut pas être refusé.
    setMarks((l) => l.filter((b) => b.url !== url));
    void invoke("bookmark_remove", { projectId, url }).catch(() => {});
  };

  /**
   * Le geste central : un lot de remarques devient du travail fait.
   *
   * Séquentiel, une capture à la fois, et **c'est l'application qui commite**
   * entre chaque — l'agent écrit du code, il ne touche pas à git (§6). D'où un
   * tour par capture plutôt qu'une passe unique : c'est un peu plus lent, mais
   * chaque correction a son commit, donc son retour arrière.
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

  // ---------------------------------------------------------- au fil de l'eau

  /** Ce qui attend son tour dans la séance, dans l'ordre d'arrivée. */
  const queued = useMemo(
    () =>
      session
        ? tasks
            .filter((t) => t.parent === session && t.state === "en_attente")
            .sort((a, b) => a.id.localeCompare(b.id))
        : [],
    [tasks, session]
  );

  /** Plafond dur : au-delà, la file s'arrête et demande (invariant 5). */
  const FULL = 5;

  /**
   * Traite une sous-tâche, du prompt au rendu.
   *
   * Le seul cas particulier est l'arrêt volontaire de l'agent : ce n'est pas un
   * échec, c'est une question. On met la file en pause et on montre ce qu'il
   * dit — c'est à ce moment-là qu'une conversation a un sens.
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
   * Le moteur de la séance. Il tire une tâche dès qu'il n'y a plus rien en
   * vol — donc on peut continuer à parler pendant qu'il travaille, ce qui est
   * tout l'intérêt du mode.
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

  /** Une séance ouverte sur cette page, s'il y en a déjà une. */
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

  // Fermer et rouvrir la fenêtre ne doit pas ouvrir une deuxième séance sur la
  // même page : l'état vit dans les fichiers, pas dans ce composant.
  useEffect(() => {
    if (session) return;
    const found = openSession();
    if (found) setSession(found.id);
  }, [session, openSession]);

  const toggleSession = async () => {
    if (session) {
      // Clore, c'est écrire la clôture — sinon on la retrouve ouverte au
      // prochain démarrage.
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
      // La date distingue deux séances sur la même page : sans elle, quatre
      // tâches s'appellent « Séance sur / » et la liste ne dit plus rien.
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
          title="Back"
          onClick={() => history("back")}
        >
          <ArrowLeft size={13} strokeWidth={1.75} />
        </button>
        <button
          {...cn(":icon")}
          title="Forward"
          onClick={() => history("forward")}
        >
          <ArrowRight size={13} strokeWidth={1.75} />
        </button>
        <button
          {...cn(":icon")}
          title="Reload"
          onClick={() => history("reload")}
        >
          <RotateCw size={13} strokeWidth={1.75} />
        </button>

        {/* L'étoile est posée **dans** le champ, à droite. C'est la place que
            tous les navigateurs lui donnent, et elle est juste : mettre une
            page de côté parle de l'adresse, pas de la fenêtre. */}
        <div {...cn("urlwrap")}>
          <input
            {...cn("url")}
            ref={bar}
            value={draft}
            spellCheck={false}
            placeholder={home ? "Enter an address" : undefined}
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
          {/* Rien à mettre de côté sur un onglet vide : le bouton disparaît
              plutôt que de rester là, grisé, à ne rien vouloir dire. */}
          {!home && (
            <button
              {...cn("star", { on: marked })}
              title={marked ? "Remove from bookmarks" : "Bookmark this page"}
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

        <button
          {...cn(":icon")}
          title="Open in the system browser"
          onClick={() => void invoke("open_external", { url: current })}
        >
          <ExternalLink size={13} strokeWidth={1.75} />
        </button>

        {/* Un état, pas une phrase. Le mode d'emploi est au survol : il ne
            sert qu'une fois, il n'a pas à occuper la barre en permanence. */}
        <button
          {...cn("mic", { on: armed, live: recording })}
          title={
            armed
              ? "Annotation on — hold Alt, click an element and speak"
              : "Activer l'annotation vocale (Alt + clic maintenu)"
          }
          onClick={() => setArmed((v) => !v)}
        >
          <Mic size={14} strokeWidth={1.75} />
        </button>

        {/* Le compte est affiché : un bouton qui « ne fait rien » parce qu'il
            n'y a rien à montrer doit le dire, pas rester muet. */}
        {/* La séance : on parle, ça part. Elle reste ouverte jusqu'à ce qu'on
            la coupe, et accumule les remarques de la page. */}
        <button
          {...cn("mic", { on: !!session, live: !!stuck })}
          title={
            session
              ? `Séance en cours — ${queued.length} en attente. Cliquer pour la clore.`
              : "Start a session: every remark goes out as soon as it's said"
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
              ? "No capture pinned on this page"
              : pins
                ? `Hide the ${here.length} pin${here.length > 1 ? "s" : ""}`
                : `Show the ${here.length} pin${here.length > 1 ? "s" : ""}`
          }
          onClick={() => setPins((v) => !v)}
        >
          <MapPin size={13} strokeWidth={1.75} />
          {here.length > 0 && <span {...cn("badge")}>{here.length}</span>}
        </button>

        <button
          {...cn(":icon", sidebar ? "active" : undefined)}
          title="Captures for this project"
          onClick={() => setSidebar((v) => !v)}
        >
          <PanelRight size={13} strokeWidth={1.75} />
        </button>
      </div>

      <div {...cn("middle")}>
        {/* Le trou. Rien de ce qu'on y dessine n'est visible tant qu'une page
            est posée par-dessus — sauf sur un onglet neuf, qui n'en a pas. */}
        <div {...cn("hole")} ref={hole}>
          {home && (
            <PreviewHome
              bookmarks={marks}
              onOpen={(url) => go(url)}
              onRemove={unmark}
            />
          )}
        </div>

        {sidebar && (
          <aside {...cn("sidebar")}>
            <div {...cn("sidehead")}>
              Captures
              <span {...cn("count")}>{captures.length}</span>
            </div>

            {/* Le geste central. Il ne demande ni nom ni formulaire : la tâche
                et ses sous-tâches sont un sous-produit du clic. */}
            {here.some(({ c }) => !stateOf(c)) && (
              <button
                {...cn(":btn", ":sm", ":primary", "resolve")}
                disabled={!!running}
                onClick={() => void resolve()}
              >
                <Wand2 size={13} strokeWidth={1.75} />
                {running
                  ? "en cours…"
                  : `Résoudre ${here.filter(({ c }) => !stateOf(c)).length} capture${
                      here.filter(({ c }) => !stateOf(c)).length > 1 ? "s" : ""
                    }`}
              </button>
            )}
            <div {...cn("list")}>
              {captures.length === 0 && (
                <p {...cn("empty")}>
                  Rien encore. Active le micro, maintiens Alt et parle en
                  pointant ce qui cloche.
                </p>
              )}
              {captures.map((c, i) => {
                const s = spotOf(c);
                // Le numéro affiché est celui du pin, donc seulement pour ce
                // qui est effectivement posé sur la page courante.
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
                        {running === c.stamp ? "en cours…" : c.stamp}
                      </span>
                      {s && (
                        <button
                          {...cn("goto")}
                          title={
                            samePage(s.url, current)
                              ? "Montrer sur la page"
                              : `Aller sur ${s.url}`
                          }
                          onClick={() => goTo(s)}
                        >
                          <Crosshair size={12} strokeWidth={1.75} />
                        </button>
                      )}
                    </div>
                    {c.shot && <Thumb projectId={projectId} path={c.shot} />}
                    {/* Le contexte reste attaché — au survol, et dans le
                        fichier — mais il n'occupe plus la liste : on vient ici
                        pour lire des remarques, pas des URL. */}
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

      {/* Un arrêt volontaire de l'agent n'est pas une erreur : c'est le seul
          moment de la séance qui mérite vraiment ton attention. */}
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

      {/* Les transcriptions n'empêchent rien : on dit combien tournent, on ne
          prétend pas que l'application est occupée. */}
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
