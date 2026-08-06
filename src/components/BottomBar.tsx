import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import {
  ChevronDown,
  Columns2,
  MessageCircleQuestion,
  ScrollText,
  Star,
} from "lucide-react";
import {
  DndContext,
  DragOverlay,
  PointerSensor,
  closestCenter,
  useSensor,
  useSensors,
  type DragEndEvent,
  type DragStartEvent,
} from "@dnd-kit/core";
import { restrictToHorizontalAxis } from "@dnd-kit/modifiers";
import { createPortal } from "react-dom";
import getClassName from "../lib/classname";
import { stripAnsi } from "../lib/ansi";
import { useT } from "../i18n";
import { bottom, useBottom, type Target } from "../store/bottom";
import Ansi from "./Ansi";
import AskPanel from "./AskPanel";
import TabStrip, { TabGhost, type TabItem } from "./TabStrip";
import styles from "./BottomBar.module.scss";

const cn = getClassName(styles);

/**
 * L'identifiant d'un onglet **dans le contexte de glisser**.
 *
 * Un partage démarre en dédoublant : la même sortie est alors dans les deux
 * rangées, donc le même identifiant deux fois dans un seul `DndContext` — et
 * dnd-kit ne peut plus dire lequel on tient. On préfixe par le volet.
 *
 * Le séparateur est un octet nul, le seul qu'aucun identifiant de service ni
 * d'exécution ne portera jamais : un `:` se retrouve dans une commande, un `/`
 * dans un chemin.
 */
const SEP = "\u0000";
const tag = (pane: number, id: string) => `${pane}${SEP}${id}`;
const untag = (v: string): [number, string] => {
  const at = v.indexOf(SEP);
  return [Number(v.slice(0, at)), v.slice(at + 1)];
};

/** How often we re-read a running service's output while the bar is open. */
const TICK = 1000;

/**
 * Ce que le projet déclare, tel que `services_read` le rend.
 *
 * On ne nomme que les deux champs qu'on lit, mais l'objet entier est **renvoyé
 * tel quel** à `services_status`, qui prend la liste en argument : le
 * superviseur a besoin de la commande et des verrous pour répondre, pas
 * seulement du nom.
 */
interface Service extends Record<string, unknown> {
  id: string;
  name: string;
}
interface Status {
  id: string;
  running: boolean;
  lastExit: number | null;
}
/** Une exécution ad hoc, telle que `runs_list` la rend. */
interface Run {
  id: string;
  name: string;
  running: boolean;
  code: number | null;
}

/** Une ligne de la liste, quelle que soit sa provenance. */
interface Item {
  id: string;
  name: string;
  /** Ce que la pastille dit. */
  state: "running" | "done" | "failed" | "idle";
}

function stateOfService(st: Status | undefined): Item["state"] {
  if (st?.running) return "running";
  if (st?.lastExit == null) return "idle";
  return st.lastExit === 0 ? "done" : "failed";
}

function stateOfRun(r: Run): Item["state"] {
  if (r.running) return "running";
  return r.code === 0 ? "done" : "failed";
}

/**
 * The bar at the bottom, and for now the one thing it holds: what services are
 * saying.
 *
 * Two faults were fixed by moving the output here, and only one of them was
 * about space:
 *
 *   - **width.** In the side panel a log wrapped every thirty characters. A
 *     build log is not prose; a line that folds four times isn't shortened, it
 *     is destroyed;
 *   - **it was frozen.** The output was read once, when you clicked. A service
 *     that was still writing kept writing into a screen that had stopped
 *     listening, and nothing said so. Here it follows, while it is visible and
 *     not a second longer.
 *
 * It stays in flow rather than floating over the work: a panel that covers what
 * you were reading is a panel you close before you can act on what it told you.
 *
 * **Trois surfaces, et elles ne répondent pas à la même question.** La liste à
 * gauche dit *ce qui existe* — y compris ce qu'on n'a jamais ouvert, qui était
 * invisible d'ici. Les onglets disent *ce qu'on a sorti sur l'établi*, et il y
 * en a un jeu par volet. Les volets disent *ce qu'on lit maintenant*.
 *
 * On a hésité à supprimer les onglets, que la liste semble rendre inutiles ;
 * ils gardent leur raison propre, qui est qu'un arrangement se compose et se
 * garde, alors qu'une liste se subit.
 */
export default function BottomBar({ projectId }: { projectId: string }) {
  const t = useT();
  const { open, panes, focus, height } = useBottom();
  const [asking, setAsking] = useState(false);
  const [services, setServices] = useState<Service[]>([]);
  const [status, setStatus] = useState<Status[]>([]);
  const [runs, setRuns] = useState<Run[]>([]);

  /**
   * Ce que les volets affichent, remonté ici.
   *
   * Le panneau de question a besoin des lignes de celui qu'on regarde, et un
   * volet ne connaît pas son voisin.
   */
  const [shownLines, setShownLines] = useState<Record<number, string[]>>({});

  /**
   * À quel projet cette barre appartient.
   *
   * Avant lui, la disposition vivait sous une clé unique alors que le stockage
   * local est partagé par origine : le dernier projet fermé imposait ses
   * onglets à tous les autres. On rouvrait ici sur le service d'un voisin, qui
   * n'affichait rien puisqu'il n'existe pas ici.
   */
  useEffect(() => {
    bottom.adopt(projectId);
  }, [projectId]);

  /**
   * Les sorties qu'on garde en tête.
   *
   * **Dans le stockage local, pas dans le dépôt**, et c'est la différence avec
   * les favoris du navigateur : une adresse de préproduction est une ressource
   * du projet, que l'équipe partage. « Je surveille ce service-ci » est un
   * arrangement personnel, vrai sur cette machine et cette semaine. Le
   * versionner ferait de mon habitude une décision d'équipe.
   */
  const favKey = `bottom:favs:${projectId}`;
  const [favs, setFavs] = useState<string[]>(() => {
    try {
      return JSON.parse(localStorage.getItem(favKey) ?? "[]") as string[];
    } catch {
      return [];
    }
  });
  const toggleFav = useCallback(
    (id: string) =>
      setFavs((list) => {
        const next = list.includes(id)
          ? list.filter((x) => x !== id)
          : [...list, id];
        localStorage.setItem(favKey, JSON.stringify(next));
        return next;
      }),
    [favKey]
  );

  /**
   * L'onglet qu'on porte, le temps du geste.
   *
   * Gardé ici et pas dans la rangée : le calque est dessiné **au-dessus des deux
   * volets**, comme le contexte de glisser, sinon il serait à nouveau découpé
   * par celui d'où l'onglet part.
   */
  const [carried, setCarried] = useState<TabItem | null>(null);

  // A movement threshold, or a simple click becomes a drag and the tab no
  // longer selects.
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 4 } })
  );

  const onDragStart = (e: DragStartEvent) => {
    const [pane, id] = untag(String(e.active.id));
    const tab = panes[pane]?.tabs.find((x) => x.id === id);
    if (tab) setCarried({ id: tab.id, label: tab.name });
  };

  /**
   * Relâché : même rangée, ou l'autre.
   *
   * On lâche **sur un onglet**, et c'est lui qui désigne la rangée d'arrivée —
   * même règle que les cadres de conversation. Relâcher dans le vide ne fait
   * rien : un glisser abandonné doit ressembler à un glisser abandonné.
   */
  const onDragEnd = (e: DragEndEvent) => {
    setCarried(null);
    const { active: a, over } = e;
    if (!over || a.id === over.id) return;
    const [from, id] = untag(String(a.id));
    const [to, overId] = untag(String(over.id));
    const target = panes[to];
    if (!target) return;
    const index = target.tabs.findIndex((x) => x.id === overId);
    if (index < 0) return;
    if (from === to) return bottom.move(from, id, index);
    bottom.moveTo(from, to, id, index);
  };

  /** Dragging the top edge. The height is the bar's, so it belongs to the bar. */
  const drag = useRef(false);
  const onDown = useCallback((e: React.PointerEvent) => {
    drag.current = true;
    e.preventDefault();
  }, []);

  useEffect(() => {
    const move = (e: PointerEvent) => {
      if (!drag.current) return;
      // Measured from the bottom of the window: that's the bar's height, not
      // the cursor's position, so it stays right whatever the window does.
      bottom.resize(Math.min(700, Math.max(120, window.innerHeight - e.clientY)));
    };
    const up = () => {
      drag.current = false;
      document.body.style.userSelect = "";
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    return () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
    };
  }, []);

  // Ce qui existe, relu au même rythme que les sorties — et rien du tout quand
  // la barre est fermée, comme le reste ici.
  useEffect(() => {
    if (!open) return;
    let alive = true;
    const read = () => {
      // L'état se demande **avec** la liste : le superviseur ne lit pas le
      // fichier, il répond sur ce qu'on lui présente. D'où l'enchaînement
      // plutôt que deux appels côte à côte.
      void invoke<Service[]>("services_read", { projectId })
        .then((l) => {
          if (!alive) return;
          setServices(l);
          return invoke<Status[]>("services_status", {
            projectId,
            services: l,
          }).then((s) => alive && setStatus(s));
        })
        .catch(() => {});
      void invoke<Run[]>("runs_list", { projectId })
        .then((l) => alive && setRuns(l))
        .catch(() => {});
    };
    read();
    const id = window.setInterval(read, TICK);
    return () => {
      alive = false;
      window.clearInterval(id);
    };
  }, [open, projectId]);

  /**
   * Deux groupes, et l'ordre à l'intérieur de chacun n'est pas décoratif.
   *
   * Les favoris en tête, puis ce qui tourne, puis le reste. Sans cet ordre, une
   * commande lancée à l'instant s'insérerait au milieu et bousculerait ce qu'on
   * était en train de regarder — c'est ce remous que les onglets servaient à
   * fuir, et il vaut mieux le supprimer que s'en protéger.
   */
  const groups = useMemo(() => {
    const rank = (it: Item) =>
      (favs.includes(it.id) ? 0 : 2) + (it.state === "running" ? 0 : 1);
    const byId = new Map(status.map((s) => [s.id, s]));
    const svc: Item[] = services.map((s) => ({
      id: s.id,
      name: s.name,
      state: stateOfService(byId.get(s.id)),
    }));
    // Les exécutions arrivent déjà triées par Rust — vivantes d'abord, puis les
    // dernières finies — et on ne redéfait pas ce tri, on ne fait que remonter
    // les favoris.
    const cmd: Item[] = runs.map((r) => ({
      id: r.id,
      name: r.name,
      state: stateOfRun(r),
    }));
    // Tri stable par l'indice d'origine : sans ça, deux lignes de même rang
    // échangeraient leur place d'un battement à l'autre.
    const stable = (list: Item[]) =>
      list
        .map((it, i) => ({ it, i }))
        .sort((a, b) => rank(a.it) - rank(b.it) || a.i - b.i)
        .map((x) => x.it);
    return [
      { title: t("bottom.services"), items: stable(svc) },
      { title: t("bottom.commands"), items: stable(cmd) },
    ].filter((g) => g.items.length > 0);
  }, [services, status, runs, favs, t]);

  if (!open) return null;

  const shownIn = (p: { tabs: Target[]; active: string }) => p.active;
  const at = Math.min(focus, panes.length - 1);
  const lines = shownLines[at] ?? [];
  const shownName =
    panes[at]?.tabs.find((x) => x.id === panes[at].active)?.name ?? "";

  return (
    <div {...cn("BottomBar")} style={{ height }}>
      <div
        {...cn("grip")}
        onPointerDown={(e) => {
          document.body.style.userSelect = "none";
          onDown(e);
        }}
      />

      <DndContext
        sensors={sensors}
        collisionDetection={closestCenter}
        // Horizontal, mais **sans** `restrictToParentElement` : c'est justement
        // de sortir de sa rangée qu'il s'agit.
        modifiers={[restrictToHorizontalAxis]}
        onDragStart={onDragStart}
        onDragEnd={onDragEnd}
      >
      <div {...cn("main")}>
        {/* Tout ce qui a une sortie, ouvert ou non. C'est la réponse à « je
            regarde quoi » : les états se lisent sans rien déplier.

            **Sur toute la hauteur**, et les rangées d'onglets commencent à sa
            droite : la liste ne dépend d'aucun onglet, c'est l'inverse. La
            coiffer d'une rangée qui parle d'autre chose la faisait passer pour
            une colonne de ce qui est ouvert. */}
        {groups.length > 0 && (
          <div {...cn("list")}>
            {groups.map((g) => (
              <div key={g.title} {...cn("group")}>
                <div {...cn("groupTitle")}>{g.title}</div>
                {g.items.map((it) => (
                  <div
                    key={it.id}
                    {...cn("item", {
                      on: panes.some((p) => shownIn(p) === it.id),
                      [it.state]: true,
                    })}
                  >
                    <button
                      {...cn("itemOpen")}
                      title={it.name}
                      onClick={() => bottom.show(it.id, it.name)}
                    >
                      <span {...cn("dot", { [it.state]: true })} />
                      <span {...cn("itemName")}>{it.name}</span>
                    </button>
                    <button
                      {...cn("fav", { on: favs.includes(it.id) })}
                      title={t("bottom.favourite")}
                      onClick={() => toggleFav(it.id)}
                    >
                      {/* Le remplissage se pose **sur l'icône**, pas en CSS
                          hérité : lucide écrit `fill="none"` en attribut sur le
                          `<svg>`, et un attribut de présentation l'emporte sur
                          une valeur héritée du parent. La règle sur le bouton
                          n'avait donc aucun effet. */}
                      <Star
                        size={11}
                        strokeWidth={1.75}
                        fill={favs.includes(it.id) ? "currentColor" : "none"}
                      />
                    </button>
                  </div>
                ))}
              </div>
            ))}
          </div>
        )}

        {/* Un volet, ou deux. Chacun avec sa rangée : c'est ce qui fait du
            partage un vrai partage plutôt qu'un écran dédoublé.

            **Un seul contexte de glisser au-dessus des deux**, exactement comme
            les cadres de conversation : une rangée seule enferme ses onglets, et
            faire passer une sortie de gauche à droite demande un contexte qui
            les voit toutes les deux. D'où `shared` sur chaque rangée. */}
        {panes.map((pane, i) => (
          <div
            key={i}
            {...cn("pane", { focused: panes.length > 1 && at === i })}
            onPointerDown={() => bottom.focusPane(i)}
          >
            {/* The same row as the browser's and the conversations': drag to
                reorder, middle click to close, cross on hover. No renaming — a
                tab here *is* a service, and its name is the service's. */}
            <TabStrip
              shared
              items={pane.tabs.map((x) => ({
                id: tag(i, x.id),
                label: x.name,
                lead: <ScrollText size={11} strokeWidth={1.75} />,
              }))}
              active={tag(i, pane.active)}
              onSelect={(id) => bottom.select(i, untag(id)[1])}
              onClose={(id) => bottom.closeTab(i, untag(id)[1])}
              // Le réordonnancement dans une même rangée seulement : le passage
              // d'un volet à l'autre est tranché plus haut, là où on voit les
              // deux.
              onReorder={(id, to) => bottom.move(i, untag(id)[1], to)}
              className={cn("tabs").className}
            >
              {/* Les actions ne vivent que sur le volet visé : deux jeux de
                  boutons identiques côte à côte poseraient « lequel ? » à
                  chaque clic, pour des gestes qui concernent la barre. */}
              {at === i && (
                <>
                  <button
                    {...cn(":icon", "action", panes.length > 1 ? "active" : undefined)}
                    title={t("bottom.split")}
                    disabled={!pane.active}
                    onClick={bottom.split}
                  >
                    <Columns2 size={13} strokeWidth={1.75} />
                  </button>
                  <button
                    {...cn(":icon", "action", asking ? "active" : undefined)}
                    title={t("services.askOutput")}
                    disabled={lines.length === 0}
                    onClick={() => setAsking((v) => !v)}
                  >
                    <MessageCircleQuestion size={13} strokeWidth={1.75} />
                  </button>
                  <button
                    {...cn(":icon", "action")}
                    title={t("bottom.close")}
                    onClick={bottom.close}
                  >
                    <ChevronDown size={14} strokeWidth={1.75} />
                  </button>
                </>
              )}
            </TabStrip>

            <LogPane
              projectId={projectId}
              serviceId={pane.active}
              name={
                pane.tabs.find((x) => x.id === pane.active)?.name ?? pane.active
              }
              empty={t("services.noOutput")}
              onLines={(l) =>
                setShownLines((prev) => ({ ...prev, [i]: l }))
              }
            />
          </div>
        ))}
      </div>

        {/* Le calque, au niveau du document : une rangée est en `overflow:
            hidden`, donc un onglet tiré vers l'autre volet y serait découpé net
            au bord. Même raison et même remède que dans les conversations. */}
        {createPortal(
          <DragOverlay dropAnimation={null}>
            {carried && <TabGhost item={carried} />}
          </DragOverlay>,
          document.body
        )}
      </DndContext>

      {/* The question is asked where the output is, and takes the last lines
          with it — nobody should have to re-explain what they are looking at. */}
      {asking && lines.length > 0 && (
        <div {...cn("ask")}>
          <AskPanel
            projectId={projectId}
            what={`output of ${shownName}`}
            // Nettoyé : ce qui va à l'agent n'a pas de couleur à lire, et il
            // paierait les échappements en contexte pour du bruit. Ce que
            // l'écran garde et ce qu'on transmet ne sont pas la même chose.
            context={lines.slice(-200).map(stripAnsi).join("\n")}
            placeholder={t("git.whyHint")}
          />
        </div>
      )}
    </div>
  );
}

/**
 * Une sortie, et ce qu'il faut pour la suivre.
 *
 * **Extrait parce qu'il y en a deux.** La lecture périodique et le collage au
 * bas du déroulé sont deux états par volet, pas deux états par barre : partagés,
 * le second volet se serait recalé chaque fois que le premier recevait une
 * ligne, et on aurait perdu sa position de lecture à chaque battement.
 */
function LogPane({
  projectId,
  serviceId,
  name,
  empty,
  onLines,
}: {
  projectId: string;
  serviceId: string;
  /** Ce qu'on lit sur l'onglet : c'est ce nom-là qui part avec la copie. */
  name: string;
  empty: string;
  onLines: (lines: string[]) => void;
}) {
  const [lines, setLines] = useState<string[]>([]);
  const body = useRef<HTMLPreElement>(null);
  const stick = useRef(true);

  // Read now, then follow. The interval dies with the bar and with the tab: a
  // closed panel that keeps polling is a cost nobody can see.
  useEffect(() => {
    if (!serviceId) return;
    let alive = true;
    // A new tab starts at the end of its log — that's where a log is read.
    stick.current = true;
    setLines([]);
    const read = () =>
      void invoke<string[]>("service_logs", { projectId, serviceId })
        .then((l) => alive && setLines(l))
        .catch(() => {});
    read();
    const id = window.setInterval(read, TICK);
    return () => {
      alive = false;
      window.clearInterval(id);
    };
  }, [projectId, serviceId]);

  // It follows the end — until you scroll up, which is the one gesture that
  // means “I'm reading something else”.
  useEffect(() => {
    const el = body.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
    onLines(lines);
    // `onLines` est recréée à chaque rendu du parent : la mettre en dépendance
    // relancerait cet effet en boucle. Ce sont les lignes qui commandent.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [lines]);

  /**
   * Une copie qui dit **d'où elle vient**.
   *
   * Douze lignes de journal collées dans une conversation ne disent ni de quel
   * service ni de quel moment elles sortent, et la première question qu'on
   * reçoit en retour est toujours celle-là. Le nom part avec, plus la position
   * dans ce qui est affiché.
   *
   * **Seulement à partir de deux lignes.** Attraper un port, un identifiant ou
   * un nom de fichier d'un double-clic est le geste le plus courant ici, et il
   * doit rendre exactement ce qu'on a pris — un en-tête collé sur un mot en
   * ferait une citation là où on voulait une valeur.
   *
   * **Les numéros comptent depuis le haut de ce qui est gardé**, et le disent :
   * la mémoire est un anneau de quatre cents lignes, donc « ligne 12 » n'est
   * pas la douzième du fichier et prétendre le contraire enverrait chercher au
   * mauvais endroit. Le fichier complet est nommé juste après, pour qui veut la
   * vérité entière.
   *
   * La couleur est retirée : ce qu'on colle est lu par quelqu'un d'autre, ou
   * par un agent, et des échappements ANSI n'apprennent rien à ni l'un ni
   * l'autre.
   */
  const onCopy = (e: React.ClipboardEvent) => {
    const picked = window.getSelection()?.toString() ?? "";
    const rows = picked.split("\n");
    if (rows.length < 2) return;

    const plain = lines.map(stripAnsi);
    const first = plain.findIndex((l) => l.includes(rows[0].trim()));
    const where =
      first >= 0
        ? `lignes ${first + 1}–${first + rows.length} du tampon`
        : `${rows.length} lignes`;

    e.clipboardData.setData(
      "text/plain",
      `--- ${name} · ${where} · .better-vibes/logs/${serviceId}.log\n${stripAnsi(picked)}`
    );
    e.preventDefault();
  };

  return (
    <pre
      {...cn("body")}
      ref={body}
      onCopy={onCopy}
      onScroll={() => {
        const el = body.current;
        if (el) stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
      }}
    >
      {lines.length ? <Ansi lines={lines} projectId={projectId} /> : empty}
    </pre>
  );
}
