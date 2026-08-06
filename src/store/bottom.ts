import { useSyncExternalStore } from "react";

/** What a tab is showing. One kind for now; the shape is the extension point. */
export type Target = { kind: "logs"; id: string; name: string };

/**
 * The bar at the bottom: what the machine is saying.
 *
 * It exists for a reason of **width**, not of taste. A service's output was
 * rendered inside the side panel — three hundred pixels — so a build log wrapped
 * every thirty characters and a stack trace became a paragraph. No amount of
 * styling fixes that; a log needs the window.
 *
 * **Tabs, because you compare.** A build that fails and the server that was
 * supposed to answer it are two outputs read one against the other; opening
 * one to lose the other turns reading into remembering. So the bar holds a
 * list, and the same row of tabs as the browser and the conversations — you
 * only learn a gesture once.
 *
 * Its state is shared rather than local because two surfaces drive it: the
 * service list opens tabs, the keyboard toggles the bar, and neither can reach
 * the other. Unlike `openTask` this really is **state** — it stays open, it has
 * a height, it holds a list — so it's a store and not an event.
 */
const KEY = "bottom:height";

/**
 * L'arrangement est **par projet**, et il ne l'était pas.
 *
 * Une seule clé `bottom:layout` pour toutes les fenêtres, alors que le stockage
 * local est partagé par origine : le dernier projet fermé imposait sa rangée à
 * tous les autres au lancement suivant. On rouvrait better-vibes sur un onglet
 * « Admin », service déclaré ailleurs — un identifiant que ce projet ne connaît
 * pas, donc « aucune sortie » pour toujours. Le pire des onglets : celui qui
 * n'a rien à dire et ne dit pas pourquoi.
 *
 * Les favoris juste à côté étaient déjà rangés par projet (`bottom:favs:…`) ;
 * c'est la disposition qu'on avait oubliée.
 *
 * La hauteur, elle, reste commune : c'est une place à l'écran, pas un contenu.
 * Elle vaut pour l'écran, pas pour le dépôt qu'on y regarde.
 */
function layoutKeyOf(projectId: string): string {
  return `bottom:layout:${projectId}`;
}

/** Le projet adopté. Vide tant que la barre n'a pas été rattachée à un. */
let layoutKey = "";

/**
 * Un volet : ses onglets, et celui qu'il montre.
 *
 * **Les onglets appartiennent au volet, pas à la barre.** Une rangée unique
 * pilotant celui qui a le focus ressemblait à un partage sans en être un : les
 * deux côtés se disputaient la même liste, et déplacer un onglet changeait ce
 * que l'autre montrait. Un partage sert à composer deux arrangements — un pour
 * ce qu'on lit, un pour ce qu'on compare — donc chacun a les siens.
 */
interface Pane {
  tabs: Target[];
  /** The tab on screen. Empty when there is none. */
  active: string;
}

interface State {
  open: boolean;
  /**
   * Un volet, ou deux. Jamais plus : trois journaux dans une barre haute de
   * deux cents pixels, ce sont trois colonnes de trente caractères — exactement
   * le défaut que cette barre existe pour corriger.
   */
  panes: Pane[];
  /**
   * Le volet que le prochain clic vise.
   *
   * Sans lui, ouvrir quelque chose pendant un partage remplacerait toujours le
   * même côté, et l'autre deviendrait un cul-de-sac qu'on ne peut plus changer
   * sans refermer le partage.
   */
  focus: number;
  height: number;
}

/**
 * L'arrangement, retrouvé au lancement.
 *
 * Même règle que la hauteur juste à côté, et §7 la dit pour tout : un réglage
 * de disposition se fait **une fois**, pas chaque matin. Composer un partage —
 * le serveur à gauche, le build à droite — et le refaire à chaque démarrage,
 * c'est le travail de rangement qu'on prétend supprimer.
 *
 * **Les exécutions ne sont pas restaurées.** Une commande vit dans le
 * superviseur, qui meurt avec l'application : son onglet rouvrirait sur « aucune
 * sortie », c'est-à-dire sur un mensonge poli. Les services, eux, sont déclarés
 * dans le dépôt et se retrouvent toujours. La convention du préfixe est celle de
 * `runs::is_run`, et elle est publique — l'agent la lit dans chaque identifiant
 * qu'on lui rend.
 *
 * Ce qui n'est pas restauré : **l'ouverture**. Retrouver son arrangement est un
 * service ; se voir imposer un tiers d'écran de journal au démarrage n'en est
 * pas un.
 */
function restore(key: string): Pick<State, "panes" | "focus"> {
  const blank = { panes: [{ tabs: [], active: "" }], focus: 0 };
  try {
    const saved = JSON.parse(localStorage.getItem(key) ?? "null") as {
      panes?: Pane[];
      focus?: number;
    } | null;
    if (!saved?.panes?.length) return blank;
    const panes = saved.panes
      .map((p) => {
        const tabs = (p.tabs ?? []).filter((tb) => !tb.id.startsWith("run-"));
        return {
          tabs,
          active: tabs.some((tb) => tb.id === p.active)
            ? p.active
            : (tabs[0]?.id ?? ""),
        };
      })
      .filter((p) => p.tabs.length > 0);
    if (panes.length === 0) return blank;
    return { panes, focus: Math.min(saved.focus ?? 0, panes.length - 1) };
  } catch {
    // Un stockage illisible ne doit pas empêcher la barre d'exister.
    return blank;
  }
}

// Vide au démarrage : on ne sait pas encore quel projet cette fenêtre regarde,
// et lire une disposition avant de savoir à qui elle appartient est exactement
// la faute qu'on corrige. C'est `adopt` qui remplit.
let state: State = {
  open: false,
  panes: [{ tabs: [], active: "" }],
  focus: 0,
  // Remembered, like every other size you drag: a layout adjustment is made
  // once, not on every launch (§7).
  height: Number(localStorage.getItem(KEY)) || 240,
};

const listeners = new Set<() => void>();

function set(next: Partial<State>) {
  state = { ...state, ...next };
  // Écrit à chaque changement plutôt qu'à la fermeture : une application qu'on
  // tue — et §6 dit qu'on la tue — n'a pas de fermeture propre où sauver.
  // Rien à écrire tant qu'aucun projet n'est adopté : sans destinataire, on
  // rangerait cet arrangement chez le voisin.
  if (layoutKey && ("panes" in next || "focus" in next)) {
    localStorage.setItem(
      layoutKey,
      JSON.stringify({ panes: state.panes, focus: state.focus })
    );
  }
  listeners.forEach((l) => l());
}

/** Le volet visé, borné : un focus qui déborde vaut le premier volet. */
function focused(): number {
  return Math.min(state.focus, state.panes.length - 1);
}

/** Réécrit un volet, laissant l'autre exactement où il est. */
function patch(at: number, next: Partial<Pane>): Pane[] {
  return state.panes.map((p, i) => (i === at ? { ...p, ...next } : p));
}

/**
 * Poser une sortie **dans le volet visé**, sans que l'appelant sache lequel.
 *
 * Toutes les entrées — la liste, un clic depuis une conversation, le panneau
 * des services — passent par ici, et aucune n'a à connaître l'existence du
 * partage. C'est le seul endroit qui traduit « ouvre ça » en « ouvre ça, à
 * droite ».
 */
function open(id: string, name: string): Pane[] {
  const at = focused();
  const pane = state.panes[at];
  const known = pane.tabs.some((t) => t.id === id);
  return patch(at, {
    active: id,
    tabs: known ? pane.tabs : [...pane.tabs, { kind: "logs", id, name }],
  });
}

export const bottom = {
  /**
   * Rattache la barre au projet de cette fenêtre, et va chercher **sa**
   * disposition.
   *
   * Appelé par la barre elle-même plutôt que par la fenêtre : c'est le seul
   * composant qui existe toujours quand la barre peut servir, et ça évite de
   * demander à l'atelier de connaître un détail de rangement.
   *
   * La barre reste **fermée** en adoptant. Retrouver son arrangement est un
   * service, se le voir imposer n'en est pas un (§7) — et au changement de
   * projet, ouvrir sur la rangée de l'autre serait précisément le bug qu'on
   * répare.
   */
  adopt: (projectId: string) => {
    const key = layoutKeyOf(projectId);
    if (key === layoutKey) return;
    layoutKey = key;
    // L'ancienne clé commune n'est pas migrée : elle contient justement le
    // mélange des projets. La reverser dans l'un d'eux choisirait au hasard
    // lequel hérite des onglets des autres.
    localStorage.removeItem("bottom:layout");
    set({ open: false, ...restore(key) });
  },

  /**
   * Show a service's output.
   *
   * Three cases, and they're the three a single button can have: it isn't open
   * yet, so it opens; it's open behind another, so it comes to the front; it's
   * already the one you're looking at, so the button puts it away. Anything
   * else would be a button that lies about its own state.
   */
  logs: (id: string, name: string) => {
    if (state.open && state.panes[focused()]?.active === id) {
      return set({ open: false });
    }
    set({ open: true, panes: open(id, name) });
  },

  /**
   * Montrer une sortie **sans jamais la refermer**.
   *
   * Le jumeau de `logs`, et la différence est tout le sujet : `logs` est un
   * bouton, donc il bascule — appuyer deux fois range ce qu'on vient d'ouvrir.
   * Ici personne n'appuie. C'est l'agent qui lance une commande, et une seconde
   * commande pendant qu'on lit la première refermerait la barre au moment
   * précis où elle a le plus à dire.
   *
   * Un geste bascule ; une nouvelle se montre.
   */
  show: (id: string, name: string) => {
    set({ open: true, panes: open(id, name) });
  },

  /** Un onglet cliqué : il passe devant, **dans son volet**, qui prend le focus. */
  select: (pane: number, id: string) =>
    set({ focus: pane, panes: patch(pane, { active: id }) }),

  /** Quel volet le prochain clic vise. */
  focusPane: (pane: number) => set({ focus: pane }),

  /**
   * Ouvre — ou referme — le second volet.
   *
   * Il démarre **sur la même sortie que celui d'où il sort**, et c'est
   * délibéré : un volet vide demanderait « et maintenant ? » au moment précis
   * où on vient de dire ce qu'on voulait. On dédouble, puis on change l'un des
   * deux — le geste est le même que dans n'importe quel éditeur.
   *
   * Il part avec **un seul onglet**, pas la copie de la rangée : ce qu'on veut
   * à droite, c'est une chose précise à comparer, pas un double de l'établi.
   *
   * En refermant, c'est le volet **visé** qui part. Fermer toujours le second
   * ferait disparaître ce qu'on regarde quand c'est lui qu'on regardait.
   */
  split: () => {
    if (state.panes.length > 1) {
      const at = focused();
      return set({ panes: state.panes.filter((_, i) => i !== at), focus: 0 });
    }
    const from = state.panes[0];
    const tab = from.tabs.find((t) => t.id === from.active);
    if (!tab) return;
    set({ panes: [from, { tabs: [tab], active: tab.id }], focus: 1 });
  },

  /**
   * Closes a tab. The last one takes its pane with it — an empty pane holding
   * its width for nothing is a strip you'd have to close a second time — and
   * the last pane takes the bar.
   */
  closeTab: (pane: number, id: string) => {
    const p = state.panes[pane];
    if (!p) return;
    const at = p.tabs.findIndex((t) => t.id === id);
    const tabs = p.tabs.filter((t) => t.id !== id);

    if (tabs.length === 0) {
      if (state.panes.length === 1) {
        return set({ panes: [{ tabs: [], active: "" }], open: false });
      }
      return set({ panes: state.panes.filter((_, i) => i !== pane), focus: 0 });
    }

    // The neighbour on the left, failing that the one on the right: the eye
    // stays where the closed tab was rather than jumping to the end.
    const next = tabs[Math.max(0, at - 1)];
    set({
      panes: patch(pane, {
        tabs,
        active: p.active === id ? next.id : p.active,
      }),
    });
  },

  /**
   * Fait passer un onglet **d'un volet à l'autre**.
   *
   * Sans ça, le partage se compose une seule fois — au moment de le créer — et
   * corriger son choix demande de refermer et recommencer. Or c'est en lisant
   * qu'on se rend compte que c'est l'autre sortie qu'on voulait à droite.
   *
   * Déjà présent à l'arrivée : on ne double pas, on l'active. Deux onglets pour
   * la même sortie dans la même rangée, c'est un choix qui n'en est pas un.
   *
   * Un volet vidé par le départ **s'en va**, comme lorsqu'on ferme son dernier
   * onglet : la règle est la même parce que le fait l'est.
   */
  moveTo: (from: number, to: number, id: string, at: number) => {
    if (from === to) return;
    const src = state.panes[from];
    const dst = state.panes[to];
    if (!src || !dst) return;
    const tab = src.tabs.find((t) => t.id === id);
    if (!tab) return;

    const left = src.tabs.filter((t) => t.id !== id);
    const already = dst.tabs.some((t) => t.id === id);
    const landed = already
      ? dst.tabs
      : [...dst.tabs.slice(0, at), tab, ...dst.tabs.slice(at)];

    if (left.length === 0) {
      // Le volet de départ disparaît : il ne reste que celui d'arrivée, qui
      // devient le seul, donc le premier.
      return set({
        panes: [{ tabs: landed, active: id }],
        focus: 0,
      });
    }

    const next = state.panes.map((p, i) => {
      if (i === from) {
        return {
          tabs: left,
          // Celui qui partait était affiché : le volet retombe sur son voisin
          // de gauche plutôt que sur du vide.
          active: p.active === id ? left[Math.max(0, at - 1)]?.id ?? left[0].id : p.active,
        };
      }
      if (i === to) return { tabs: landed, active: id };
      return p;
    });
    set({ panes: next, focus: to });
  },

  move: (pane: number, id: string, to: number) => {
    const p = state.panes[pane];
    if (!p) return;
    const from = p.tabs.findIndex((t) => t.id === id);
    if (from < 0 || to < 0 || to >= p.tabs.length) return;
    const tabs = [...p.tabs];
    tabs.splice(to, 0, ...tabs.splice(from, 1));
    set({ panes: patch(pane, { tabs }) });
  },

  close: () => set({ open: false }),

  /**
   * The keyboard's gesture: back to what it was.
   *
   * With nothing ever opened there is nothing to show, and a bar that opened
   * on an empty strip would be a shortcut that appears to do nothing.
   */
  toggle: () => {
    if (state.panes.every((p) => p.tabs.length === 0)) return;
    set({ open: !state.open });
  },

  resize: (height: number) => {
    set({ height });
    localStorage.setItem(KEY, String(Math.round(height)));
  },
};

export function useBottom(): State {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => {
        listeners.delete(l);
      };
    },
    () => state
  );
}
