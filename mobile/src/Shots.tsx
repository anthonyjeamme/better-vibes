import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ChevronLeft, ChevronRight, ImageOff, X } from "lucide-react";
import { supabase } from "./supabase";

/**
 * Les images qu'une réponse de l'agent nomme, en vignettes sous le message.
 *
 * Le poste en envoie une copie réduite dans le seau privé `attachments` (voir
 * `src/store/thread.ts` côté PC). Rien n'y est public : on demande pour chaque
 * image une adresse signée, valable une heure, que seul ce compte peut obtenir.
 * Un toucher l'ouvre en plein écran, un autre la referme.
 */

/** Une heure : de quoi relire un fil, pas de quoi faire circuler un lien. */
const TTL = 3600;

/** Les adresses déjà signées, par chemin dans le seau — le fil se redessine souvent. */
const signed = new Map<string, { url: string; until: number }>();

async function sign(paths: string[]): Promise<Record<string, string>> {
  const now = Date.now();
  const out: Record<string, string> = {};
  const todo: string[] = [];
  for (const p of paths) {
    const known = signed.get(p);
    if (known && known.until > now + 60_000) out[p] = known.url;
    else todo.push(p);
  }
  if (todo.length) {
    const { data, error } = await supabase.storage.from("attachments").createSignedUrls(todo, TTL);
    // Toute la demande a échoué (réseau, session) : c'est à retenter, pas un
    // verdict sur les images. Une image absente, elle, revient sans adresse.
    if (error) throw error;
    for (const d of data ?? []) {
      if (!d.path || !d.signedUrl) continue;
      signed.set(d.path, { url: d.signedUrl, until: now + TTL * 1000 });
      out[d.path] = d.signedUrl;
    }
  }
  return out;
}

const nameOf = (p: string) => p.split(/[\\/]/).filter(Boolean).pop() || p;

type Pic = { url: string; name: string };

/**
 * Les images du fil, dans l'ordre de lecture, lues **dans la page** au moment
 * du toucher : chaque message a ses vignettes, mais la visionneuse parcourt
 * toute la conversation.
 */
function galleryFrom(el: Element, self: Pic): { pics: Pic[]; at: number } {
  const scope: ParentNode = el.closest(".thread") ?? document;
  const pics: Pic[] = [];
  for (const n of scope.querySelectorAll<HTMLElement>("[data-shot-url]")) {
    if (pics.some((p) => p.url === n.dataset.shotUrl)) continue;
    pics.push({ url: n.dataset.shotUrl!, name: n.dataset.shotName ?? "" });
  }
  const at = pics.findIndex((p) => p.url === self.url);
  return at < 0 ? { pics: [self], at: 0 } : { pics, at };
}

/** Un balayage, c'est au moins ça en largeur — et plus large que haut. */
const SWIPE = 50;

/**
 * L'image en plein écran, et ses voisines : un balayage du doigt (ou les
 * flèches sur les bords) passe à la précédente ou à la suivante, un toucher
 * ailleurs referme.
 */
function Viewer({ pics, start, onClose }: { pics: Pic[]; start: number; onClose: () => void }) {
  const [at, setAt] = useState(start);
  const many = pics.length > 1;
  const pic = pics[at];
  const step = (d: number) => setAt((i) => (i + d + pics.length) % pics.length);
  const touch = useRef<{ x: number; y: number } | null>(null);
  /** Un balayage vient de finir : le clic qui le suit ne referme pas. */
  const swiped = useRef(false);

  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
      else if (e.key === "ArrowLeft" && many) step(-1);
      else if (e.key === "ArrowRight" && many) step(1);
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [many, onClose]);

  // Les voisines se chargent pendant qu'on regarde celle-ci.
  useEffect(() => {
    if (!many) return;
    for (const d of [1, -1]) new Image().src = pics[(at + d + pics.length) % pics.length].url;
  }, [at]);

  return createPortal(
    <div
      className="lightbox"
      onClick={() => {
        if (swiped.current) swiped.current = false;
        else onClose();
      }}
      onTouchStart={(e) => {
        const t = e.touches[0];
        touch.current = e.touches.length === 1 ? { x: t.clientX, y: t.clientY } : null;
      }}
      onTouchEnd={(e) => {
        const from = touch.current;
        touch.current = null;
        if (!from || !many) return;
        const t = e.changedTouches[0];
        const dx = t.clientX - from.x;
        const dy = t.clientY - from.y;
        if (Math.abs(dx) < SWIPE || Math.abs(dx) < Math.abs(dy) * 1.5) return;
        swiped.current = true;
        // Le clic synthétique ne suit pas toujours un balayage : on ne garde
        // pas la marque au-delà de ce geste.
        window.setTimeout(() => (swiped.current = false), 400);
        step(dx < 0 ? 1 : -1);
      }}
    >
      <button className="lightbox-x" aria-label="Fermer">
        <X size={18} strokeWidth={2} />
      </button>
      {many && (
        <>
          <button
            className="lightbox-nav prev"
            aria-label="Précédente"
            onClick={(e) => {
              e.stopPropagation();
              step(-1);
            }}
          >
            <ChevronLeft size={22} strokeWidth={2} />
          </button>
          <button
            className="lightbox-nav next"
            aria-label="Suivante"
            onClick={(e) => {
              e.stopPropagation();
              step(1);
            }}
          >
            <ChevronRight size={22} strokeWidth={2} />
          </button>
        </>
      )}
      <img key={pic.url} src={pic.url} alt={pic.name} />
      <span className="lightbox-name">
        {pic.name}
        {many && ` · ${at + 1} / ${pics.length}`}
      </span>
    </div>,
    document.body
  );
}

export default function Shots({ img }: { img: { p: string; s?: string; far?: true }[] }) {
  const [urls, setUrls] = useState<Record<string, string>>({});
  /** Échec de chargement d'une adresse : effacée depuis, ou pas encore là. */
  const [broken, setBroken] = useState<Set<string>>(new Set());
  const [open, setOpen] = useState<{ pics: Pic[]; at: number } | null>(null);
  const key = img.map((i) => i.s ?? "").join("|");

  useEffect(() => {
    const paths = img.map((i) => i.s).filter((s): s is string => !!s);
    if (!paths.length) return;
    let alive = true;
    // Une adresse refusée par le seau (image effacée depuis) : la vignette dit
    // « introuvable ». Un échec du réseau, lui, se retente — trois fois, cinq
    // secondes d'écart — avant de la dire introuvable.
    let timer: number | undefined;
    const attempt = (left: number) =>
      void sign(paths).then(
        (u) => {
          if (!alive) return;
          setUrls(u);
          setBroken(new Set(paths.filter((p) => !u[p])));
        },
        () => {
          if (!alive) return;
          if (left > 0) timer = window.setTimeout(() => attempt(left - 1), 5000);
          // Les essais épuisés : on le dit plutôt que d'attendre sans fin. Le
          // prochain changement du fil (ou sa réouverture) retentera.
          else setBroken(new Set(paths));
        }
      );
    attempt(3);
    return () => {
      alive = false;
      window.clearTimeout(timer);
    };
    // `key` résume `img`, qui est un nouveau tableau à chaque lecture du fil.
  }, [key]);

  if (!img.length) return null;

  return (
    <div className="shots">
      {img.map((i) => {
        const url = i.s ? urls[i.s] : undefined;
        if (!i.s || broken.has(i.s)) {
          return (
            <div key={i.p} className="shot-lost">
              <ImageOff size={13} strokeWidth={1.75} />
              {/* Hors du projet, le poste ne l'envoie pas : elle reste sur le PC. */}
              <span>{i.far ? "Hors du projet — visible sur le PC :" : "Image introuvable :"}</span>
              <code>{i.p}</code>
            </div>
          );
        }
        return (
          <button
            key={i.p}
            className="shot"
            data-shot-path={i.p}
            data-shot-url={url}
            data-shot-name={nameOf(i.p)}
            onClick={(e) =>
              url && setOpen(galleryFrom(e.currentTarget, { url, name: nameOf(i.p) }))
            }
          >
            {url ? (
              <img
                src={url}
                alt={nameOf(i.p)}
                loading="lazy"
                onError={() => setBroken((b) => new Set(b).add(i.s!))}
              />
            ) : (
              <span className="shot-wait" />
            )}
          </button>
        );
      })}

      {open && <Viewer pics={open.pics} start={open.at} onClose={() => setOpen(null)} />}
    </div>
  );
}
