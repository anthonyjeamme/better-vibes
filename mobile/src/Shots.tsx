import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { ImageOff, X } from "lucide-react";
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

export default function Shots({ img }: { img: { p: string; s?: string; far?: true }[] }) {
  const [urls, setUrls] = useState<Record<string, string>>({});
  /** Échec de chargement d'une adresse : effacée depuis, ou pas encore là. */
  const [broken, setBroken] = useState<Set<string>>(new Set());
  const [open, setOpen] = useState<{ url: string; name: string } | null>(null);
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
              <span>{i.far ? "Hors du projet — visible sur le PC" : "Image introuvable"}</span>
              <code>{nameOf(i.p)}</code>
            </div>
          );
        }
        return (
          <button
            key={i.p}
            className="shot"
            onClick={() => url && setOpen({ url, name: nameOf(i.p) })}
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

      {open &&
        createPortal(
          <div className="lightbox" onClick={() => setOpen(null)}>
            <button className="lightbox-x" aria-label="Fermer">
              <X size={18} strokeWidth={2} />
            </button>
            <img src={open.url} alt={open.name} />
            <span className="lightbox-name">{open.name}</span>
          </div>,
          document.body
        )}
    </div>
  );
}
