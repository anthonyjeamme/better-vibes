import { useRef, useState, type ReactNode, type RefObject } from "react";
import { ListTodo, MessagesSquare } from "lucide-react";
import { matching, refables, type Refable } from "../../lib/refable";
import { useContextMenu, type ContextMenuItem } from "../ContextMenu";
import type { ComposerHandle } from "./Composer";

/** Quarante au plus : au-delà, on cherche par le clavier, pas par l'œil. */
const MOST = 40;

/**
 * `/` propose ce qu'on peut nommer, et pose une puce.
 *
 * Écrit pour les notes, puis sorti de `Notes` tel quel le jour où le champ des
 * conversations a voulu le même geste. Les deux surfaces sont **le même
 * `Composer`** : la puce, son clic, son chemin rendu à l'envoi existaient déjà
 * des deux côtés, il ne manquait que le déclencheur. Le recopier aurait donné
 * deux menus qui divergent — et ils divergent en silence, sur la règle qu'on a
 * corrigée d'un seul côté.
 *
 * Ce que ça remplace : coller un identifiant à quatorze chiffres pour désigner
 * une tâche à l'agent. C'est précisément ce que les puces existent pour éviter.
 */
export function useRefMenu({
  projectId,
  editor,
  taken,
}: {
  projectId: string;
  /** Le champ où ça s'écrit : c'est là que le mot tapé s'efface et que la puce
   *  se pose. */
  editor: RefObject<ComposerHandle | null>;
  /**
   * La barre appartient déjà à quelqu'un d'autre, ici et maintenant.
   *
   * Dans une conversation, un message qui commence par `/` est une commande, et
   * une liste la propose déjà pendant la frappe. Deux menus sur la même touche
   * ne s'ouvrent jamais ensemble : la surface qui a un autre usage de la barre
   * est la seule à savoir quand, donc c'est elle qui le dit.
   */
  taken?: () => boolean;
}): {
  /** À enchaîner dans le `onKey` du champ. `true` mange la touche. */
  onKey: (e: KeyboardEvent) => boolean;
  /**
   * Ouvert, donc prioritaire.
   *
   * Pour que la surface qui porte une autre liste puisse s'effacer — l'affichage
   * comme le clavier. `taken` suffit à ce que les deux ne s'ouvrent pas ensemble
   * dans les cas prévus ; ceci le garantit dans ceux qu'on n'a pas prévus.
   */
  open: boolean;
  portal: ReactNode;
} {
  /**
   * Ce qu'on peut nommer, et le mot tapé depuis le `/`.
   *
   * La liste est relue à chaque ouverture : une tâche change d'état, une
   * conversation est renommée, et une liste gardée en mémoire proposerait les
   * titres d'hier. Deux lectures de fichier sur une frappe — le disque n'est
   * devant rien.
   */
  const [choices, setChoices] = useState<Refable[] | null>(null);
  const [typed, setTyped] = useState("");

  const shown = matching(choices ?? [], typed).slice(0, MOST);

  const items: ContextMenuItem[] = shown.map((r) => ({
    label: r.label,
    icon:
      r.kind === "task" ? (
        <ListTodo size={12} strokeWidth={1.75} />
      ) : (
        <MessagesSquare size={12} strokeWidth={1.75} />
      ),
    onSelect: () => {
      // Ce qu'on a tapé s'en va avec le choix : la barre et le mot ont servi à
      // trouver, ils n'ont rien à faire dans le texte.
      editor.current?.dropTyped(typed.length + 1);
      editor.current?.insertRef(r.path, r.label);
      setChoices(null);
    },
  }));

  const pick = useContextMenu(items, { onClose: () => setChoices(null) });

  // `onKey` part vivre dans le champ, qui la range dans une boîte : on la lit
  // depuis une boîte à nous plutôt que de compter sur la fraîcheur de la sienne.
  const open = choices !== null;
  const openMenu = useRef(open);
  openMenu.current = open;

  /**
   * `/` propose ; ce qui suit affine.
   *
   * **Seulement en début de mot**, jamais au milieu : un texte est plein de
   * `et/ou`, de `24/08` et de chemins, et un menu qui s'ouvre là est un menu
   * qu'on referme. La barre continue de s'écrire — on ne détourne pas une
   * touche, on ajoute une proposition à côté d'elle, et si on l'ignore il ne
   * s'est rien passé.
   */
  const onKey = (e: KeyboardEvent) => {
    if (e.key === "/" && !e.ctrlKey && !e.metaKey && !e.altKey) {
      if (taken?.()) return false;
      const at = editor.current?.caret();
      if (at && at.before && !/\s/.test(at.before)) return false;
      setTyped("");
      void refables(projectId).then((list) => {
        if (list.length === 0) return;
        setChoices(list);
        const now = editor.current?.caret() ?? at;
        if (now) pick.openAt(now.x, now.y + 4);
      });
      return false;
    }

    if (!openMenu.current) return false;

    // Une espace clôt la recherche : on cherche un titre, pas une phrase, et
    // continuer à écrire est la façon la plus naturelle de dire « laisse-moi ».
    // Échap n'est pas ici : le menu le prend en capture, avant nous, et nous
    // rappelle par `onClose`. Le traiter aux deux endroits, c'est le traiter
    // deux fois.
    if (e.key === " ") {
      setChoices(null);
      return false;
    }
    // Les touches que le menu s'est réservées ne nous parviennent que lorsqu'il
    // n'a rien à en faire — plus rien ne correspond à ce qu'on tape. Elles ne
    // sont pas de la frappe, donc elles ne grossissent pas le mot cherché ; et
    // on referme, sinon une boîte vide resterait à l'écran par-dessus le
    // message qu'Entrée vient d'envoyer.
    if (e.key === "ArrowDown" || e.key === "ArrowUp" || e.key === "Enter") {
      setChoices(null);
      return false;
    }
    if (e.key === "Backspace") {
      if (!typed) setChoices(null);
      else setTyped(typed.slice(0, -1));
      return false;
    }
    if (e.key.length === 1) setTyped(typed + e.key);
    return false;
  };

  return { onKey, open, portal: pick.portal };
}
