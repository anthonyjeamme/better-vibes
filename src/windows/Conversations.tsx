import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import { invoke } from "@tauri-apps/api/core";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { Columns2, Mic, Paperclip, Plus, Send, Square, X } from "lucide-react";
import SessionPicker, { type PastSession } from "../components/SessionPicker";
import Notes from "../components/Notes";
import Stream from "../components/Stream";
import TabStrip from "../components/TabStrip";
import getClassName from "../lib/classname";
import { all, CLEAR, RENAME, route, suggest } from "../lib/commands";
import { MIN_MS, micStream, pickMime, wasSilenced } from "../lib/mic";
import { useQuiet } from "../store/prefs";
import { streamOf, useAcpStream, type Entry } from "../store/acpStream";
import styles from "./Conversations.module.scss";

const cn = getClassName(styles);

interface Conversation {
  id: string;
  title: string;
  /** Le cadre auquel elle appartient : même `pane` = onglets du même cadre. */
  pane: string;
  /** Onglet neuf : il attend qu'on choisisse quelle session ouvrir. */
  pending: boolean;
  color: string;
  /** Vide = un fil d'agent. `notes` = le bloc-notes du projet. */
  kind: string;
}

/**
 * Une palette courte, désaturée, dans le ton du reste.
 *
 * Sept choix : assez pour distinguer, trop peu pour hésiter. Le premier est le
 * neutre — une conversation n'a pas à être classée pour exister.
 */
const PALETTE = [
  { name: "", hex: "#6b6b6b" },
  { name: "vert", hex: "#7fa383" },
  { name: "ambre", hex: "#b8935c" },
  { name: "rouge", hex: "#b86b6b" },
  { name: "bleu", hex: "#6b86b8" },
  { name: "violet", hex: "#9b7fb0" },
  { name: "turquoise", hex: "#6ba8a0" },
];

const hexOf = (name: string) =>
  PALETTE.find((p) => p.name === name)?.hex ?? PALETTE[0].hex;

/**
 * Ce que **cette** surface sait faire elle-même.
 *
 * Elles ne partent jamais à l'agent : l'adaptateur ACP ne les interprète pas,
 * il les prend pour du texte et répond à côté. Tout le reste vient de ce qu'il
 * **annonce** savoir faire — l'aiguillage et les suggestions sont dans
 * `lib/commands`, pour que les deux surfaces ne puissent plus diverger.
 */
const LOCAL = [RENAME, CLEAR];

/**
 * Le fil d'une conversation : son déroulé et son champ.
 *
 * **Il reste monté même quand son onglet n'est pas au premier plan.** Même
 * choix que pour les onglets du navigateur : on revient dessus et le brouillon,
 * le défilement et l'agent sont intacts.
 */
function Thread({
  projectId,
  conv,
  visible,
  pending,
  onRename,
  onChoose,
}: {
  projectId: string;
  conv: Conversation;
  visible: boolean;
  /** Onglet neuf : il attend de savoir quelle session ouvrir. */
  pending: boolean;
  onRename: (title: string) => void;
  onChoose: (resume?: PastSession, kind?: string) => void;
}) {
  const s = useAcpStream(conv.id);
  const api = streamOf(conv.id);
  const quiet = useQuiet();
  const [draft, setDraft] = useState("");
  const [pick, setPick] = useState(0);
  const [dismissed, setDismissed] = useState(false);
  const [listening, setListening] = useState(false);
  const [micError, setMicError] = useState<string | null>(null);
  /** La commande qu'on a refusé d'envoyer, s'il y en a une. */
  const [refused, setRefused] = useState<string | null>(null);
  const [over, setOver] = useState(false);
  /** Ce qu'on a joint, et sa vignette quand c'en est une image. */
  const [attached, setAttached] = useState<string[]>([]);
  const [thumbs, setThumbs] = useState<Record<string, string>>({});

  const root = useRef<HTMLDivElement>(null);
  const box = useRef<HTMLDivElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const field = useRef<HTMLTextAreaElement>(null);
  const rec = useRef<MediaRecorder | null>(null);

  // Tant qu'on n'a pas choisi, on ne démarre rien : lancer un agent créerait
  // une session neuve, et reprendre n'aurait plus de sens. Un onglet de notes
  // n'en démarre **jamais** — c'est un fichier, pas un interlocuteur, et un
  // agent lancé là dépenserait un contexte entier pour personne.
  useEffect(() => {
    if (pending || conv.kind === "notes") return;
    void api.start(projectId).catch(() => {});
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId, conv.id, pending]);

  /**
   * Où l'on se tient dans le déroulé.
   *
   * Une seule règle : **on est au bas, jusqu'à ce qu'on le quitte.** On ouvre
   * une conversation au bas, on y reste pendant que l'agent écrit, et le
   * moment où l'on remonte est le seul qui interrompe tout ça.
   *
   * La sauter en réaction au rendu de React ne marche pas, et ça a été essayé :
   * quand le composant a fini de rendre, la hauteur définitive n'est pas encore
   * connue. Les polices ne sont pas chargées, les images pas décodées, les
   * blocs de code pas mesurés. On sautait donc au bas d'un déroulé qui
   * grandissait encore juste après, et on se retrouvait au milieu.
   *
   * D'où l'inversion : ce n'est pas React qui dit quand se replacer, c'est le
   * **navigateur**, quand la hauteur change — pour n'importe quelle raison, y
   * compris celles qu'on n'a pas prévues. Un `ResizeObserver` n'a besoin de
   * rien savoir de la cause, et c'est exactement pour ça qu'il est le bon
   * outil ici.
   */
  const stick = useRef(true);
  const stack = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const el = box.current;
    const content = stack.current;
    if (!el || !content) return;

    const pin = () => {
      if (!stick.current) return;
      el.scrollTop = el.scrollHeight;
    };

    // Le contenu pour ce qu'il devient, le cadre pour la fenêtre qu'on
    // redimensionne. Écrire `scrollTop` ne change aucune géométrie : pas de
    // boucle possible entre les deux.
    const ro = new ResizeObserver(pin);
    ro.observe(content);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  /** Remonter, c'est reprendre la main — et on ne la rend qu'en redescendant. */
  const kept = useRef(0);
  const follow = () => {
    const el = box.current;
    if (!el) return;
    // « En bas » à quatre-vingts pixels près : au pixel, la règle se décroche
    // sur une ligne de trop et ne se raccroche jamais.
    stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
    kept.current = el.scrollTop;
  };

  /**
   * Un onglet caché est un `display: none`, et le navigateur y détruit la boîte
   * de défilement : on revenait donc en haut d'un fil qu'on avait laissé au
   * milieu. La position est retenue au fil du défilement — la lire au moment où
   * l'onglet disparaît serait trop tard, elle vaut déjà zéro.
   *
   * Ne concerne que celui qui a repris la main : les autres sont rendus au bas
   * par la règle générale, ce qui est bien ce qu'on veut.
   */
  useLayoutEffect(() => {
    const el = box.current;
    if (el && visible && !stick.current) el.scrollTop = kept.current;
  }, [visible]);

  /**
   * Joindre, c'est **référencer**. L'agent lit le disque : un chemin lui
   * suffit. Un fichier qui existe déjà n'est jamais copié — seul le
   * presse-papiers, qui ne vient de nulle part, est écrit.
   */
  const attach = useCallback((paths: string[]) => {
    if (paths.length === 0) return;
    // Les chemins ne vont **pas** dans le champ : un chemin Windows fait
    // quatre-vingts signes, trois fichiers noyaient le message qu'on écrivait.
    // Ils vivent à côté, en vignettes, et rejoignent le texte au départ.
    setAttached((a) => [...new Set([...a, ...paths])]);
    field.current?.focus();
  }, []);

  const onPaste = async (e: React.ClipboardEvent) => {
    const files = Array.from(e.clipboardData.files);
    if (files.length === 0) return;
    e.preventDefault();
    const paths: string[] = [];
    for (const f of files) {
      const bytes = Array.from(new Uint8Array(await f.arrayBuffer()));
      const path = await invoke<string>("attachment_write", {
        projectId,
        name: f.name || "collage.png",
        bytes,
      }).catch(() => "");
      if (path) paths.push(path);
    }
    attach(paths);
  };

  // Le glisser-déposer passe par la fenêtre, pas par le DOM : c'est le seul
  // chemin qui donne les **chemins** plutôt que le contenu.
  //
  // Mais l'évènement est celui de la **fenêtre entière** : toutes les colonnes
  // affichées le reçoivent. Sans arbitrage, un dépôt atterrissait dans les
  // trois à la fois. On compare donc la position du curseur au cadre de cette
  // colonne — une seule le contient.
  useEffect(() => {
    if (!visible) return;
    const inside = (p?: { x: number; y: number }) => {
      const r = root.current?.getBoundingClientRect();
      if (!r || !p) return false;
      // La position est en pixels physiques, le cadre en pixels CSS.
      const x = p.x / window.devicePixelRatio;
      const y = p.y / window.devicePixelRatio;
      return x >= r.left && x <= r.right && y >= r.top && y <= r.bottom;
    };

    let stop: (() => void) | undefined;
    let dropped = false;
    void getCurrentWebview()
      .onDragDropEvent((e) => {
        const here = inside(
          (e.payload as { position?: { x: number; y: number } }).position
        );
        if (e.payload.type === "over") setOver(here);
        else if (e.payload.type === "leave") setOver(false);
        else if (e.payload.type === "drop") {
          setOver(false);
          if (here) attach(e.payload.paths ?? []);
        }
      })
      // Sans ce garde, un démontage survenu **avant** la résolution laissait
      // l'écouteur en place : chaque re-rendu en ajoutait un, et un seul dépôt
      // finissait recopié quatre fois.
      .then((fn) => (dropped ? fn() : (stop = fn)));
    return () => {
      dropped = true;
      stop?.();
    };
  }, [attach, visible]);

  useEffect(() => {
    for (const p of attached) {
      if (p in thumbs) continue;
      // Une entrée vide marque « pas d'image » : sans elle on redemanderait la
      // vignette à chaque rendu pour un fichier qui n'en aura jamais.
      setThumbs((t) => ({ ...t, [p]: "" }));
      void invoke<string>("file_thumb", { path: p })
        .then((src) => setThumbs((t) => ({ ...t, [p]: src })))
        .catch(() => {});
    }
  }, [attached, thumbs]);

  const dictate = async () => {
    if (listening) return rec.current?.stop();
    setMicError(null);
    try {
      // Le flux est gardé ouvert entre deux dictées, mais revalidé : une autre
      // application peut l'avoir pris entre-temps. Voir `lib/mic`.
      const stream = await micStream();
      const parts: BlobPart[] = [];
      const mime = pickMime();
      const mr = new MediaRecorder(stream, mime ? { mimeType: mime } : {});
      const since = Date.now();
      mr.ondataavailable = (ev) => ev.data.size && parts.push(ev.data);
      mr.onstop = () => {
        setListening(false);
        // Un appui trop bref n'est pas une dictée : rien à dire.
        if (Date.now() - since < MIN_MS) return;
        if (wasSilenced(stream)) {
          setMicError(
            "the microphone gave nothing — another application may be holding it"
          );
          return;
        }
        void (async () => {
          try {
            const blob = new Blob(parts, { type: mr.mimeType || mime });
            if (blob.size === 0) throw new Error("nothing was recorded");
            const audio = Array.from(new Uint8Array(await blob.arrayBuffer()));
            const text = await invoke<string>("voice_transcribe", {
              projectId,
              audio,
              mime: mr.mimeType || mime || "audio/webm",
            });
            // On dicte **dans le champ**, on n'envoie pas : la transcription
            // est imparfaite, on doit pouvoir la relire avant.
            if (text) setDraft((d) => (d ? `${d} ` : "") + text);
            field.current?.focus();
          } catch (e) {
            setMicError(String(e));
          }
        })();
      };
      rec.current = mr;
      mr.start();
      setListening(true);
    } catch (e) {
      setListening(false);
      setMicError(`micro indisponible — ${String(e)}`);
    }
  };

  const send = () => {
    // Les pièces jointes rejoignent le message ici, à la fin : l'agent lit le
    // disque, un chemin lui suffit. Elles n'ont donc pas à encombrer le champ
    // pendant qu'on écrit.
    const text = [draft.trim(), ...attached].filter(Boolean).join("\n");
    if (!text) return;

    // Les commandes d'abord : `/rename Debug` doit nommer « Debug », pas
    // déclencher une proposition de titre sur le texte de la commande — c'est
    // comme ça qu'on s'est retrouvé avec « Renommer Debug ».
    const where = route(text, LOCAL, s.commands);
    if (where.to === "local") {
      setDraft("");
      if (where.name === RENAME.name) {
        if (where.arg) onRename(where.arg);
      } else {
        void api.clear();
      }
      return;
    }
    // Une commande qui n'existe nulle part ne part pas. Envoyée, elle arrivait
    // à l'agent comme du texte et il répondait à côté — sans que rien ne dise
    // qu'elle n'existait pas. Le brouillon reste : on corrige, on ne retape pas.
    if (where.to === "nowhere") {
      setRefused(where.name);
      return;
    }
    setRefused(null);

    // Le premier vrai message donne son nom à l'onglet. Proposé, pas imposé.
    if (!conv.title.trim() || conv.title === "Untitled") {
      void invoke<string>("conversation_suggest_title", { projectId, text })
        .then(onRename)
        .catch(() => {});
    }

    setDraft("");
    setAttached([]);
    setThumbs({});
    // Une question ouverte attend : le texte lui répond, et ne devient pas un
    // tour de plus. Sinon l'agent resterait bloqué pendant qu'on lui parle.
    if (s.ask) {
      api.answerAsk(text);
      return;
    }
    // Pas de `steering` : pendant un tour, le store met en file. Un message
    // inséré au milieu du texte en cours rendait le déroulé illisible.
    void api.prompt(text, { command: where.command }).catch(() => {});
  };

  // La même règle que celle qui autorise l'envoi : proposer une chose et en
  // refuser une autre serait pire que de ne rien proposer.
  const suggestions = dismissed ? [] : suggest(draft, LOCAL, s.commands);

  // La ligne surlignée reste visible : avec quarante commandes, naviguer à
  // l'aveugle sous le bord de la liste ne sert à rien.
  useEffect(() => {
    menu.current?.children[pick]?.scrollIntoView({ block: "nearest" });
  }, [pick, suggestions.length]);

  if (pending) {
    return (
      <div {...cn("thread", { hidden: !visible })} ref={root}>
        <SessionPicker
          projectId={projectId}
          onFresh={() => onChoose()}
          onNotes={() => onChoose(undefined, "notes")}
          onResume={(session) => onChoose(session)}
        />
      </div>
    );
  }

  // Un onglet de notes s'arrête là : pas de déroulé, pas de champ, pas
  // d'agent. Il emprunte le cadre de l'onglet et rien d'autre.
  if (conv.kind === "notes") {
    return (
      <div {...cn("thread", "notesTab", { hidden: !visible })} ref={root}>
        <Notes projectId={projectId} />
      </div>
    );
  }

  return (
    <div {...cn("thread", { hidden: !visible })} ref={root}>
      {s.permission && (
        <div {...cn("permission")}>
          <div {...cn("what")}>
            {s.permission.params.toolCall?.title ?? "Permission requested"}
          </div>
          <div {...cn("options")}>
            {(s.permission.params.options ?? []).map((o) => (
              <button
                key={o.optionId}
                {...cn(":btn", ":sm")}
                onClick={() => api.answerPermission(o.optionId)}
              >
                {o.name}
              </button>
            ))}
            <button
              {...cn(":btn", ":sm", ":ghost")}
              onClick={() => api.answerPermission(null)}
            >
              Deny
            </button>
          </div>
        </div>
      )}

      {/* Un refus ACP ne transporte aucun texte : sans cette ligne, l'humain
          voit une commande échouer sans savoir pourquoi. */}
      {s.redirect && (
        <div {...cn("redirect")}>
          <span>
            Direct start refused — “{s.redirect.serviceName}” starts
            from the services panel.
          </span>
          <button
            {...cn(":btn", ":sm")}
            onClick={() => {
              const id = s.redirect?.serviceId;
              api.dismissRedirect();
              if (id) void invoke("service_start", { projectId, id });
            }}
          >
            Start
          </button>
          <button {...cn(":btn", ":sm", ":ghost")} onClick={api.dismissRedirect}>
            Ignorer
          </button>
        </div>
      )}

      <div {...cn("body")} ref={box} onScroll={follow}>
        {/* Tout le déroulé dans un seul élément : c'est lui dont on observe la
            hauteur. Sans ce niveau, il faudrait observer chaque message. */}
        <div {...cn("stack")} ref={stack}>
          {/* On le dit plutôt que de le cacher : un déroulé qui commence au
              milieu d'une phrase, sans explication, se lit comme un bug. */}
          {s.trimmed && (
            <p {...cn("trimmed")}>
              Older messages are hidden. The session still has them.
            </p>
          )}
          {s.status === "starting" && s.entries.length === 0 && (
            <p {...cn("waiting")}>Opening the session…</p>
          )}
          {s.status === "dead" && (
            <p {...cn("waiting")}>
              {s.error ?? "The session stopped."} Write to reopen it.
            </p>
          )}
          <Stream
            entries={s.entries}
            projectId={projectId}
            quiet={quiet}
            live={s.inFlight > 0}
          />
        </div>
      </div>

      {suggestions.length > 0 && (
        <div {...cn("commands")} ref={menu}>
          {suggestions.map((c, i) => (
            <button
              key={c.name}
              {...cn("command", { on: i === pick })}
              onMouseMove={() => setPick(i)}
              onClick={() => setDraft(`${c.name} `)}
            >
              <span {...cn("cname")}>{c.name}</span>
              <span {...cn("chint")}>{c.hint}</span>
            </button>
          ))}
        </div>
      )}

      {/* Un refus se dit là où on a tapé, et il dit ce qui existe. Sans la
          liste, on saurait seulement qu'on s'est trompé — pas quoi taper. */}
      {refused && (
        <p {...cn("refused")} onClick={() => setRefused(null)}>
          <b>{refused}</b> doesn't exist here. Known:{" "}
          {all(LOCAL, s.commands)
            .map((c) => c.name)
            .join(" · ")}
        </p>
      )}

      {micError && (
        <p {...cn("micError")} onClick={() => setMicError(null)}>
          {micError}
        </p>
      )}

      {/* La question de l'agent. Il attend vraiment — son fil est bloqué —
          donc elle passe devant tout le reste. */}
      {s.ask && (
        <div {...cn("ask")}>
          <div {...cn("question")}>{s.ask.question}</div>
          <div {...cn("choices")}>
            {s.ask.options.map((o, i) => (
              <button
                key={o.label}
                {...cn("choice")}
                title={o.hint}
                onClick={() => api.answerAsk(o.label, i)}
              >
                <span {...cn("clabel")}>{o.label}</span>
                {o.hint && <span {...cn("chint")}>{o.hint}</span>}
              </button>
            ))}
          </div>
          {/* Aucune liste d'options n'épuise ce qu'on peut vouloir répondre :
              écrire dans le champ répond aussi, et c'est le texte qui part. */}
          <div {...cn("orelse")}>…or write your own answer below.</div>
        </div>
      )}

      {/* Ce que l'agent compte faire, avant de l'avoir fait. */}
      {s.plan.length > 0 && s.inFlight > 0 && (
        <div {...cn("plan")}>
          {s.plan.map((p, i) => (
            <div key={i} {...cn("step", { [p.status]: true })}>
              <span {...cn("bullet")} />
              {p.text}
            </div>
          ))}
        </div>
      )}

      {/* Ce qui partira à la fin du tour. Visible, retirable — sinon on ne sait
          pas si le message est parti, ni ce que l'agent a lu. */}
      {s.queued.length > 0 && (
        <div {...cn("queued")}>
          {s.queued.map((q, i) => (
            <button
              key={i}
              {...cn("qitem")}
              title="Remove from queue"
              onClick={() => api.unqueue(i)}
            >
              <span {...cn("qtext")}>{q}</span>
              <X size={12} strokeWidth={2} />
            </button>
          ))}
        </div>
      )}

      {/* Ce qu'on s'apprête à joindre. Au-dessus du champ et en image quand
          c'en est une : un chemin ne dit pas si on a pris la bonne capture. */}
      {attached.length > 0 && (
        <div {...cn("attached")}>
          {attached.map((p) => (
            <button
              key={p}
              {...cn("att", { shot: !!thumbs[p] })}
              title={`${p}\n\nClick to remove`}
              onClick={() => setAttached((a) => a.filter((x) => x !== p))}
            >
              {thumbs[p] ? (
                <img src={thumbs[p]} alt="" />
              ) : (
                <span {...cn("attName")}>
                  {p.split(/[\/]/).pop() || p}
                </span>
              )}
              <span {...cn("attX")}>
                <X size={11} strokeWidth={2.5} />
              </span>
            </button>
          ))}
        </div>
      )}

      <div {...cn("compose", { over })}>
        {/* Dans le champ, pas à côté : dicter, joindre et écrire sont le même
            geste, au même endroit. Le champ leur réserve leur place à droite. */}
        <div {...cn("field")}>
          <button
            {...cn("mic", "clip")}
            title="Attach files"
            onClick={() =>
              void invoke<string[]>("pick_files")
                .then(attach)
                .catch(() => {})
            }
          >
            <Paperclip size={13} strokeWidth={1.75} />
          </button>
          <button
            {...cn("mic", { listening })}
            title={listening ? "Stop and transcribe" : "Dictate"}
            onClick={() => void dictate()}
          >
            <Mic size={13} strokeWidth={1.75} />
          </button>
          <textarea
            ref={field}
            rows={1}
            onPaste={(e) => void onPaste(e)}
            value={draft}
            placeholder="Write…"
            onChange={(e) => {
              setDraft(e.target.value);
              setDismissed(false);
              setPick(0);
            }}
            onKeyDown={(e) => {
              // Tant que la liste est ouverte, elle capte la navigation :
              // Entrée choisit, elle n'envoie pas.
              if (suggestions.length > 0) {
                if (e.key === "ArrowDown") {
                  e.preventDefault();
                  return setPick((p) => (p + 1) % suggestions.length);
                }
                if (e.key === "ArrowUp") {
                  e.preventDefault();
                  return setPick(
                    (p) => (p - 1 + suggestions.length) % suggestions.length
                  );
                }
                if (e.key === "Enter" || e.key === "Tab") {
                  e.preventDefault();
                  return setDraft(`${suggestions[pick]?.name ?? ""} `);
                }
                if (e.key === "Escape") {
                  e.preventDefault();
                  return setDismissed(true);
                }
              }
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                send();
              }
            }}
          />
        </div>
        {s.inFlight > 0 && (
          <button
            {...cn(":icon")}
            title="Stop"
            onClick={() => void api.cancel()}
          >
            <Square size={11} strokeWidth={2.5} />
          </button>
        )}
        <button
          {...cn(":icon")}
          title="Send — Enter"
          disabled={!draft.trim() && attached.length === 0}
          onClick={send}
        >
          <Send size={13} strokeWidth={1.75} />
        </button>
      </div>

      {/* Sous le champ, pas dedans : ce sont des réglages du tour à venir, pas
          des gestes d'envoi. Annoncés par l'agent — on n'affiche que ce qu'il
          dit savoir régler, donc rien tant qu'il n'a pas répondu. */}
      {s.config.length > 0 && (
        <div {...cn("knobs")}>
          {s.config
            .filter((o) => o.id === "model" || o.id === "effort")
            .map((o) => (
              <select
                key={o.id}
                {...cn("knob")}
                title={o.name}
                value={o.currentValue ?? ""}
                onChange={(e) => void api.setConfig(o.id, e.target.value)}
              >
                {(o.options ?? []).map((c) => (
                  <option key={c.value} value={c.value}>
                    {c.name}
                  </option>
                ))}
              </select>
            ))}
        </div>
      )}
    </div>
  );
}

/**
 * La pastille de couleur d'un onglet, et sa palette.
 *
 * La pastille vit dans le `lead` de l'onglet : c'est à la fois ce qu'on lit et
 * ce sur quoi on clique, et ça évite un bouton de plus.
 *
 * La palette, elle, ne peut pas y vivre. Une rangée d'onglets **défile et
 * rogne** ce qui dépasse — c'est ce qui lui permet d'en porter quinze sans les
 * comprimer, et ce n'est pas négociable. Un panneau posé sous la pastille en
 * `absolute` tombait donc hors du cadre : rogné il ne montrait plus rien, et
 * sa hauteur allongeait la zone défilable de la rangée, d'où le cadre vide
 * apparu à l'autre bout. Il ne manquait pas un `z-index` : aucune valeur ne
 * fait sortir un enfant d'un parent qui rogne.
 *
 * Elle part donc dans un portail, comme le menu contextuel, et se place à
 * partir du **rectangle réel** de la pastille. Hors du flux, elle ne sait rien
 * de ce qui la porte ; c'est précisément ce qu'on veut.
 */
function ColorDot({
  conv,
  onColor,
}: {
  conv: Conversation;
  onColor: (c: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const dot = useRef<HTMLButtonElement>(null);
  const palette = useRef<HTMLDivElement>(null);

  /** Coller à la pastille : mesurée, jamais déduite d'un parent. */
  const place = useCallback(() => {
    const anchor = dot.current;
    const el = palette.current;
    if (!anchor || !el) return;

    const M = 8;
    const a = anchor.getBoundingClientRect();
    const r = el.getBoundingClientRect();

    // Centrée sur la pastille, puis ramenée dans le cadre : le premier onglet
    // d'un cadre est à quelques pixels du bord gauche de la fenêtre.
    const x = Math.min(
      Math.max(M, a.left + a.width / 2 - r.width / 2),
      window.innerWidth - r.width - M
    );
    // Dessous, sauf s'il n'y a plus la place — alors dessus.
    const under = a.bottom + 7;
    const y =
      under + r.height > window.innerHeight - M ? a.top - r.height - 7 : under;

    el.style.left = `${Math.max(M, x)}px`;
    el.style.top = `${Math.max(M, y)}px`;
    el.style.visibility = "visible";
  }, []);

  // Mesurée puis recalée, avant peinture : sinon on la verrait sauter du coin.
  useLayoutEffect(() => {
    if (open) place();
  }, [open, place]);

  useEffect(() => {
    if (!open) return;
    const close = () => setOpen(false);

    // Une palette se ferme quand on clique ailleurs, pas quand la souris
    // s'écarte : viser une pastille fait sortir du cadre juste avant le clic.
    // Et « ailleurs », c'est maintenant deux endroits, puisque le panneau
    // n'est plus dans la pastille.
    const away = (e: MouseEvent) => {
      const t = e.target as Node;
      if (!dot.current?.contains(t) && !palette.current?.contains(t)) close();
    };
    const esc = (e: KeyboardEvent) => e.key === "Escape" && close();

    document.addEventListener("mousedown", away, true);
    document.addEventListener("keydown", esc, true);
    // On **suit**, on ne ferme pas. Un menu contextuel n'a pas d'ancre et n'a
    // donc que la fermeture ; celui-ci en a une, et le fil se défile tout seul
    // pendant que l'agent écrit — une palette qui se refermerait sur son dos
    // serait de l'attention volée pour un choix qu'on était en train de faire.
    document.addEventListener("scroll", place, true);
    window.addEventListener("resize", place);
    window.addEventListener("blur", close);
    return () => {
      document.removeEventListener("mousedown", away, true);
      document.removeEventListener("keydown", esc, true);
      document.removeEventListener("scroll", place, true);
      window.removeEventListener("resize", place);
      window.removeEventListener("blur", close);
    };
  }, [open, place]);

  return (
    <>
      <button
        ref={dot}
        {...cn("dot")}
        style={{ background: hexOf(conv.color) }}
        title="Colour"
        onClick={() => setOpen((v) => !v)}
      />

      {open &&
        createPortal(
          <div {...cn("palette")} ref={palette}>
            {PALETTE.map((p) => (
              <button
                key={p.name || "neutre"}
                {...cn("swatch", { on: p.name === conv.color })}
                style={{ background: p.hex }}
                title={p.name || "neutre"}
                onClick={() => {
                  setOpen(false);
                  onColor(p.name);
                }}
              />
            ))}
          </div>,
          document.body
        )}
    </>
  );
}

/**
 * Déplace un onglet à la position `to` **parmi ceux de son cadre**.
 *
 * C'est la copie exacte de `conversation_move` côté Rust. Une copie, oui : le
 * geste doit se voir avant que le disque soit écrit, et pour ça il faut savoir
 * ici ce que le fichier vaudra là-bas. Le prix d'une réponse immédiate est de
 * connaître la règle des deux côtés — si l'une des deux change, l'autre suit.
 */
/**
 * Un identifiant d'onglet, tiré ici.
 *
 * L'horloge seule ne suffit pas : deux onglets ouverts dans la même
 * milliseconde porteraient le même nom, et comme c'est nous qui les posons
 * dans la liste sans attendre le disque, la collision se verrait tout de suite
 * — deux entrées, une seule clé. Le compteur lève le doute.
 */
let seq = 0;
const freshId = () => `c${Date.now().toString(36)}${(seq++).toString(36)}`;

function moveWithin(list: Conversation[], id: string, to: number) {
  const from = list.findIndex((c) => c.id === id);
  if (from < 0) return list;
  const pane = list[from].pane || list[from].id;
  const slots = list.reduce<number[]>(
    (acc, c, i) => ((c.pane || c.id) === pane ? [...acc, i] : acc),
    []
  );
  const target = slots[Math.min(to, slots.length - 1)];
  if (target === undefined || target === from) return list;
  const next = list.slice();
  const [moved] = next.splice(from, 1);
  next.splice(Math.min(target, next.length), 0, moved);
  return next;
}

/**
 * Le mode conversations : des cadres, chacun pouvant tenir plusieurs onglets.
 *
 * Deux gestes distincts, et la distinction est le tout : **scinder** ouvre un
 * cadre à côté — pour voir deux fils en même temps ; **ajouter un onglet** range
 * un fil de plus au même endroit — pour en avoir plusieurs sans occuper
 * l'écran. Les deux répondent à des besoins opposés.
 */
export default function Conversations({ projectId }: { projectId: string }) {
  const [list, setList] = useState<Conversation[]>([]);
  const [active, setActive] = useState<Record<string, string>>(() => {
    try {
      return JSON.parse(localStorage.getItem("conv:active") ?? "{}");
    } catch {
      return {};
    }
  });

  /**
   * Poids des cadres **qu'on a réglés à la main**, en parts et non en pixels.
   *
   * Une largeur fixe ne survit pas à un redimensionnement de fenêtre. Un poids
   * reste juste à toute taille — c'est `flex-grow` qui fait le calcul. Un cadre
   * absent de cette carte pèse 1 : l'équilibre est l'état naturel.
   */
  const [weights, setWeights] = useState<Record<string, number>>(() => {
    try {
      return JSON.parse(localStorage.getItem("conv:weights") ?? "{}");
    } catch {
      return {};
    }
  });
  const drag = useRef<{
    a: string;
    b: string;
    x: number;
    fromA: number;
    fromB: number;
    scale: number;
  } | null>(null);

  useEffect(() => {
    const move = (e: PointerEvent) => {
      const d = drag.current;
      if (!d) return;
      // La somme des deux voisins est **invariante** : ce qu'on prend à l'un va
      // à l'autre, et le reste de la rangée ne bouge pas d'un pixel.
      const total = d.fromA + d.fromB;
      const floor = 0.2;
      const a = Math.min(
        total - floor,
        Math.max(floor, d.fromA + (e.clientX - d.x) / d.scale)
      );
      setWeights((w) => ({ ...w, [d.a]: a, [d.b]: total - a }));
    };
    const up = () => {
      if (!drag.current) return;
      drag.current = null;
      document.body.style.cursor = "";
      document.body.style.userSelect = "";
      setWeights((w) => {
        localStorage.setItem("conv:weights", JSON.stringify(w));
        return w;
      });
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    return () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
    };
  }, []);

  /**
   * L'onglet est créé **tout de suite** — il existe, il est sélectionné, et
   * c'est dans son cadre qu'on choisit. Rien n'est bloqué pendant que la liste
   * des sessions se lit, ce qui compte : elle peut prendre du temps.
   *
   * L'attente est écrite dans le fichier, pas seulement à l'écran : fermer
   * l'application avant d'avoir choisi ne doit pas transformer le choix en
   * session neuve décidée à ta place.
   */
  const create = useCallback(
    (opts: { after?: string; pane?: string; ask?: boolean }) => {
      const id = freshId();
      const fresh: Conversation = {
        id,
        title: "Untitled",
        pane: opts.pane ?? id,
        pending: opts.ask ?? false,
        color: "",
        // Indéterminée : c'est le choix dans le sélecteur qui la fixe.
        kind: "",
      };
      // L'onglet paraît au moment du clic. C'est nous qui tirons son
      // identifiant, donc rien ne se joue au retour de l'appel : le fichier ne
      // fera que confirmer ce qui est déjà à l'écran.
      setList((l) => {
        const at = opts.after ? l.findIndex((c) => c.id === opts.after) : -1;
        if (at < 0) return [...l, fresh];
        return [...l.slice(0, at + 1), fresh, ...l.slice(at + 1)];
      });
      setActive((a) => ({ ...a, [fresh.pane]: id }));
      void invoke("conversation_create", {
        projectId,
        id,
        title: fresh.title,
        after: opts.after ?? null,
        pane: opts.pane ?? null,
        pending: opts.ask ?? false,
      }).catch(() => {});
    },
    [projectId]
  );

  /** Le choix est fait : on adopte la session, ou on repart de zéro. */
  const choose = useCallback(
    async (id: string, resume?: PastSession, kind?: string) => {
      // Les notes n'ont ni session à reprendre ni titre à deviner : le nom de
      // l'onglet dit ce qu'il porte, et il le dit tout de suite.
      if (kind === "notes") {
        setList((l) =>
          l.map((c) =>
            c.id === id ? { ...c, pending: false, kind, title: "Notes" } : c
          )
        );
        void invoke("conversation_rename", { projectId, id, title: "Notes" });
        void invoke("conversation_ready", { projectId, id, kind }).catch(
          () => {}
        );
        return;
      }
      if (resume) {
        // L'adoption précède le premier démarrage, sinon l'agent ouvrirait une
        // session neuve et on aurait repris pour rien.
        await invoke("acp_adopt", {
          projectId,
          conversation: id,
          sessionId: resume.id,
        }).catch(() => {});

        // La fin du fil, lue par la fin du fichier : on affiche ce dont
        // l'agent se souvient au lieu d'un cadre vide.
        const tail = await invoke<Entry[]>("session_tail", {
          projectId,
          sessionId: resume.id,
          limit: 60,
        }).catch(() => [] as Entry[]);
        streamOf(id).seed(tail);
        const title = (resume.title || resume.preview).slice(0, 60);
        setList((l) => l.map((c) => (c.id === id ? { ...c, title } : c)));
        void invoke("conversation_rename", { projectId, id, title }).catch(
          () => {}
        );
      }
      // Lever l'attente est le geste qui démarre l'agent : il doit se voir
      // tout de suite. Reprendre une session garde son temps de lecture — on
      // ne peut pas montrer un fil qu'on n'a pas encore lu — mais partir de
      // zéro n'attend plus rien du tout.
      setList((l) => l.map((c) => (c.id === id ? { ...c, pending: false } : c)));
      void invoke("conversation_ready", { projectId, id }).catch(() => {});
    },
    [projectId]
  );

  // Un mode qui s'ouvre sur du vide demande un geste avant de servir : il y a
  // toujours au moins une conversation.
  useEffect(() => {
    void invoke<Conversation[]>("conversations_list", { projectId })
      .then((l) => (l.length > 0 ? setList(l) : create({})))
      .catch(() => {});
  }, [projectId, create]);

  useEffect(() => {
    localStorage.setItem("conv:active", JSON.stringify(active));
  }, [active]);

  /** Les cadres, dans l'ordre du fichier. */
  const panes = useMemo(() => {
    const out: { id: string; tabs: Conversation[] }[] = [];
    for (const c of list) {
      const key = c.pane || c.id;
      const found = out.find((p) => p.id === key);
      if (found) found.tabs.push(c);
      else out.push({ id: key, tabs: [c] });
    }
    return out;
  }, [list]);

  // Fermer le dernier onglet ferme le cadre — un cadre n'existe que par ses
  // onglets. Quand il n'en reste aucun, l'écran n'a plus rien à montrer : il
  // propose de recommencer plutôt que de rester noir.
  if (panes.length === 0) {
    return (
      <div {...cn("Conversations", { empty: true })}>
        <button {...cn("startOver")} onClick={() => void create({ ask: true })}>
          <Plus size={15} strokeWidth={1.75} />
          New conversation
        </button>
      </div>
    );
  }

  return (
    <div {...cn("Conversations")}>
      {panes.map((pane, i) => {
        const current =
          pane.tabs.find((t) => t.id === active[pane.id]) ?? pane.tabs[0];

        // Tous ces gestes suivent la même règle : **l'écran change d'abord, le
        // disque suit.** Aucun d'eux ne peut échouer d'une façon qui nous
        // regarde — on renomme, on colore, on ferme ; il n'y a pas de refus
        // possible au bout, seulement une écriture de fichier. Attendre cette
        // écriture pour afficher le résultat, c'est offrir une hésitation en
        // échange de rien.
        const rename = (id: string, title: string) => {
          const clean = title.trim();
          setList((l) => l.map((c) => (c.id === id ? { ...c, title: clean } : c)));
          void invoke("conversation_rename", { projectId, id, title }).catch(
            () => {}
          );
        };

        const recolor = (id: string, color: string) => {
          const clean = color.trim();
          setList((l) => l.map((c) => (c.id === id ? { ...c, color: clean } : c)));
          void invoke("conversation_color", { projectId, id, color }).catch(
            () => {}
          );
        };

        const reorder = (id: string, to: number) => {
          setList((l) => moveWithin(l, id, to));
          void invoke("conversation_move", { projectId, id, to }).catch(() => {});
        };

        const closePane = (tabs: Conversation[]) => {
          const ids = new Set(tabs.map((t) => t.id));
          setList((l) => l.filter((c) => !ids.has(c.id)));
          for (const t of tabs) {
            void streamOf(t.id).stop();
            void invoke("conversation_delete", { projectId, id: t.id }).catch(
              () => {}
            );
          }
        };

        const remove = (id: string) => {
          setList((l) => l.filter((c) => c.id !== id));
          // Le processus n'a plus lieu d'être, et il n'y a rien à y perdre.
          void streamOf(id).stop();
          void invoke("conversation_delete", { projectId, id }).catch(() => {});
        };

        return (
          <div
            key={pane.id}
            {...cn("slot")}
            style={{ flexGrow: weights[pane.id] ?? 1 }}
          >
            <section {...cn("pane")}>
              <TabStrip
                items={pane.tabs.map((t) => ({
                  id: t.id,
                  label: t.title || "Untitled",
                  title: t.title,
                  lead: (
                    <ColorDot
                      conv={t}
                      onColor={(color) => void recolor(t.id, color)}
                    />
                  ),
                }))}
                active={current.id}
                closable={list.length > 1}
                onSelect={(id) => setActive((a) => ({ ...a, [pane.id]: id }))}
                onClose={(id) => void remove(id)}
                onReorder={(id, to) => void reorder(id, to)}
                // Une conversation n'a qu'un nom, celui du fichier : ici pas de
                // distinction entre l'onglet et le lieu, puisqu'un fil n'est
                // ouvert qu'une fois.
                onRename={(id, title) => rename(id, title)}
                onCreate={() =>
                  void create({ after: current.id, pane: pane.id, ask: true })
                }
                className={styles.paneTabs}
              >
                <button
                  {...cn(":icon")}
                  title="New tab in this frame"
                  onClick={() =>
                    void create({ after: current.id, pane: pane.id, ask: true })
                  }
                >
                  <Plus size={13} strokeWidth={1.75} />
                </button>
                <button
                  {...cn(":icon")}
                  title="Split — a frame beside"
                  onClick={() =>
                    void create({
                      after: pane.tabs[pane.tabs.length - 1].id,
                      ask: true,
                    })
                  }
                >
                  <Columns2 size={13} strokeWidth={1.75} />
                </button>
                {/* Fermer le cadre, c'est fermer ses onglets. Sans ce bouton,
                    un cadre de six conversations se ferme six fois. */}
                <button
                  {...cn(":icon")}
                  title="Close this frame"
                  onClick={() => void closePane(pane.tabs)}
                >
                  <X size={13} strokeWidth={1.75} />
                </button>
              </TabStrip>

              {/* Tous les fils restent montés : on revient sur un onglet et le
                  brouillon, le défilement et l'agent sont intacts. */}
              {pane.tabs.map((t) => (
                <Thread
                  key={t.id}
                  projectId={projectId}
                  conv={t}
                  visible={t.id === current.id}
                  pending={t.pending}
                  onRename={(title) => void rename(t.id, title)}
                  onChoose={(resume) => void choose(t.id, resume)}
                />
              ))}
            </section>

            {i < panes.length - 1 && (
              <div
                {...cn("grip")}
                role="separator"
                aria-orientation="vertical"
                onPointerDown={(e) => {
                  e.preventDefault();
                  const slot = e.currentTarget.parentElement;
                  const fromA = weights[pane.id] ?? 1;
                  const px = slot?.getBoundingClientRect().width ?? 1;
                  drag.current = {
                    a: pane.id,
                    b: panes[i + 1].id,
                    x: e.clientX,
                    fromA,
                    fromB: weights[panes[i + 1].id] ?? 1,
                    scale: Math.max(1, px / fromA),
                  };
                  document.body.style.cursor = "col-resize";
                  document.body.style.userSelect = "none";
                }}
                onDoubleClick={() =>
                  setWeights((w) => {
                    const total = (w[pane.id] ?? 1) + (w[panes[i + 1].id] ?? 1);
                    const next = {
                      ...w,
                      [pane.id]: total / 2,
                      [panes[i + 1].id]: total / 2,
                    };
                    localStorage.setItem("conv:weights", JSON.stringify(next));
                    return next;
                  })
                }
              />
            )}
          </div>
        );
      })}
    </div>
  );
}
