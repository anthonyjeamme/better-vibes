import { useEffect, useMemo, useRef, useState } from "react";
import { AppWindow, ExternalLink, Maximize2, Minimize2, RotateCw } from "lucide-react";
import { ask } from "./direct";
import { isLocal, pageOf, readEmbed, type Embed, type NeedState } from "./embed";

/**
 * Une page vivante posée par l'agent (`src/components/Embed.tsx` côté PC).
 *
 * **Au téléphone, « localhost » n'est pas le bon.** Une page servie par le PC se
 * joint par son adresse sur le réseau local, si le serveur y écoute ; et cette
 * app, servie en https, n'a pas le droit d'afficher une page http : le
 * navigateur l'interdit. On demande donc l'état au poste, et on montre la page,
 * ou un lien, ou la raison. Voir `docs/embeds.md`.
 */
const EVERY_MS = 8000;

type Seen = { url: string; frame: boolean } | { why: string };

const BAD = "Page illisible : le bloc écrit par l'agent n'est pas valide.";

function sayDown(s: NeedState): string {
  const name = `« ${s.name || "Le serveur"} »`;
  if (s.state === "missing") return `${name} n'existe pas, ou plus, sur le PC.`;
  if (s.state === "starting") return `${name} démarre sur le PC…`;
  if (s.code) return `${name} s'est arrêté sur une erreur (code ${s.code}).`;
  return `${name} est arrêté. Lance-le depuis le PC, ou demande-le à l'agent.`;
}

async function look(e: Embed, project: string): Promise<Seen> {
  if (e.needs.length) {
    const r = await ask({ kind: "embed", project_id: project, payload: { needs: e.needs } });
    const states = r && "result" in r ? (r.result as { states?: NeedState[] } | null)?.states : undefined;
    if (!states) {
      if (!isLocal(e)) return { url: e.url, frame: true };
      return {
        why:
          r && "error" in r
            ? `Le PC n'a pas pu répondre : ${r.error}. S'il a une version d'avant les pages intégrées, mets-la à jour.`
            : "Le PC n'est pas joignable en direct : impossible de savoir si cette page tourne.",
      };
    }
    const off = states.filter((s) => s.state !== "ready");
    if (off.length) return { why: off.map(sayDown).join(" ") };
    if (isLocal(e)) {
      const url = e.url ? null : pageOf(e, states, true);
      if (!url) {
        return {
          why: "La page tourne, mais seulement pour le PC : son serveur n'écoute pas sur le réseau local (souvent, il lui manque « --host »).",
        };
      }
      return { url, frame: false };
    }
  } else if (isLocal(e)) return { why: "Cette page n'existe que sur le PC." };
  return { url: e.url, frame: true };
}

/**
 * `button` : un bloc `tester`. Au PC c'est un bouton qui ouvre le navigateur
 * intégré ; ici, un lien vers la page, jamais la page dans le fil.
 */
export default function EmbedView({ source, project, button = false }: { source: string; project: string; button?: boolean }) {
  const page = useMemo(() => readEmbed(source), [source]);
  const [seen, setSeen] = useState<Seen | null>(null);
  const [round, setRound] = useState(0);
  const [full, setFull] = useState(false);
  const [visible, setVisible] = useState(false);
  const box = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const o = new IntersectionObserver(([e]) => setVisible(e.isIntersecting));
    o.observe(box.current!);
    return () => o.disconnect();
  }, []);

  useEffect(() => {
    if (!visible || typeof page === "string") return;
    let alive = true;
    let timer = 0;
    const tick = async () => {
      const next = await look(page, project).catch((): Seen => ({ why: "Le PC n'a pas répondu." }));
      if (!alive) return;
      setSeen((was) => (JSON.stringify(was) === JSON.stringify(next) ? was : next));
      if (page.needs.length) timer = window.setTimeout(tick, EVERY_MS);
    };
    void tick();
    return () => {
      alive = false;
      window.clearTimeout(timer);
    };
  }, [visible, page, project]);

  // Au premier plan sans déplacer le cadre : déplacé, il se rechargerait.
  useEffect(() => {
    const el = box.current!;
    if (!full) return;
    el.setAttribute("popover", "manual");
    el.showPopover();
    return () => {
      if (el.isConnected) el.hidePopover();
      el.removeAttribute("popover");
    };
  }, [full]);

  const url = seen && "url" in seen ? seen.url : null;
  const online = !!seen && "url" in seen && seen.frame;
  const frame = online && !button;
  const account = typeof page !== "string" && button ? page.account : "";
  const title = (typeof page !== "string" && page.title) || url || "Page";

  return (
    <div ref={box} className={full ? "embed full" : "embed"}>
      <div className="embed-head">
        <AppWindow size={14} strokeWidth={1.75} />
        <b>{title}</b>
        {frame && (
          <button aria-label="Recharger" onClick={() => setRound((r) => r + 1)}>
            <RotateCw size={15} strokeWidth={1.75} />
          </button>
        )}
        {url && frame && (
          <a href={url} target="_blank" rel="noreferrer" aria-label="Ouvrir dans le navigateur">
            <ExternalLink size={15} strokeWidth={1.75} />
          </a>
        )}
        {(frame || full) && (
          <button aria-label={full ? "Réduire" : "Plein écran"} onClick={() => setFull(!full)}>
            {full ? <Minimize2 size={15} strokeWidth={1.75} /> : <Maximize2 size={15} strokeWidth={1.75} />}
          </button>
        )}
      </div>
      {frame ? (
        <iframe
          key={round}
          src={url!}
          title={title}
          sandbox="allow-scripts allow-same-origin allow-forms allow-modals allow-popups allow-downloads"
        />
      ) : (
        <div className="embed-why">
          {typeof page === "string" ? (
            BAD
          ) : !seen ? (
            "Je demande au PC…"
          ) : "why" in seen ? (
            seen.why
          ) : (
            <>
              {!online && (
                <p>
                  Cette page est servie par le PC, sur son réseau local. Elle s'ouvre si ton
                  téléphone est sur le même Wi-Fi.
                </p>
              )}
              {button && typeof page !== "string" && page.profile && (
                <p>L'agent a préparé cette page dans un profil qui n'existe que sur le PC. Ici, elle s'ouvre sans cette préparation.</p>
              )}
              {button && typeof page !== "string" && page.identity && (
                <p>À ouvrir avec l'identité « {page.identity} », qui n'existe que sur le PC.</p>
              )}
              {account && (
                <p>Connecte-toi toi-même : le compte « {account} » n'est rempli tout seul que sur le PC.</p>
              )}
              <a className="embed-open" href={seen.url} target="_blank" rel="noreferrer">
                <ExternalLink size={14} strokeWidth={1.75} /> {button ? "Ouvrir pour tester" : "Ouvrir la page"}
              </a>
            </>
          )}
        </div>
      )}
    </div>
  );
}
