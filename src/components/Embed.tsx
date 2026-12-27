import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { AppWindow, Globe, Maximize2, Minimize2, Play, RotateCw } from "lucide-react";
import { errorText } from "../agentIpc";
import { useT } from "../i18n";
import getClassName from "../lib/classname";
import { pageOf, readEmbed, type Embed as Page, type NeedState } from "../lib/embed";
import { canStart, startNeed, stateOf } from "../store/embed";
import styles from "./Embed.module.scss";

const cn = getClassName(styles);

/** Tant qu'il manque quelque chose, on regarde souvent ; ensuite, de loin en loin. */
const WAITING_MS = 1500;
const READY_MS = 6000;
const HEIGHT = 460;

const down = (s: NeedState) => s.state === "down" || s.state === "missing";

/**
 * Une page vivante, là où l'agent l'a posée. Tant qu'un serveur dont elle dépend
 * est arrêté, on dit lequel et on propose de le lancer : jamais une page cassée.
 */
export default function Embed({ source, projectId }: { source: string; projectId: string }) {
  const t = useT();
  const page = useMemo(() => readEmbed(source), [source]);
  if (typeof page === "string") {
    return (
      <div {...cn("bad")}>
        <span>{t(`embed.bad.${page}`)}</span>
        <pre>{source}</pre>
      </div>
    );
  }
  return <Live page={page} projectId={projectId} />;
}

function Live({ page, projectId }: { page: Page; projectId: string }) {
  const t = useT();
  const box = useRef<HTMLDivElement>(null);
  const [seen, setSeen] = useState(false);
  const [visible, setVisible] = useState(false);
  const [states, setStates] = useState<NeedState[] | null>(page.needs.length ? null : []);
  const [error, setError] = useState("");
  const [starting, setStarting] = useState(false);
  const [round, setRound] = useState(0);
  const [full, setFull] = useState(false);
  /** Une sonde manquée sous la charge ne doit pas effacer la page affichée. */
  const misses = useRef(0);

  // Rien ne se charge ni ne se sonde hors de l'écran : un long fil peut porter
  // dix pages.
  useEffect(() => {
    const o = new IntersectionObserver(([e]) => {
      setVisible(e.isIntersecting);
      if (e.isIntersecting) setSeen(true);
    });
    o.observe(box.current!);
    return () => o.disconnect();
  }, []);

  const look = useCallback(async () => {
    const next = await stateOf(projectId, page.needs);
    const ok = next.every((s) => s.state === "ready");
    setStates((was) => {
      const wasOk = !!was && was.every((s) => s.state === "ready");
      if (!ok && wasOk && misses.current++ < 1) return was;
      misses.current = 0;
      return next;
    });
    return ok;
  }, [projectId, page]);

  useEffect(() => {
    if (!visible || !page.needs.length) return;
    let timer = 0;
    let alive = true;
    const tick = async () => {
      let ok = false;
      try {
        ok = await look();
      } catch (e) {
        if (alive) setError(errorText(e));
      }
      if (alive) timer = window.setTimeout(tick, ok ? READY_MS : WAITING_MS);
    };
    void tick();
    return () => {
      alive = false;
      window.clearTimeout(timer);
    };
  }, [visible, look, page, starting]);

  // **La couche du dessus, sans déplacer le cadre.** Sortir l'iframe du fil pour
  // l'agrandir la rechargerait, et le formulaire qu'on remplissait avec elle.
  // `popover` la monte au premier plan là où elle est dans l'arbre.
  useLayoutEffect(() => {
    const el = box.current!;
    if (!full) return;
    el.setAttribute("popover", "manual");
    el.showPopover();
    const key = (e: KeyboardEvent) => e.key === "Escape" && setFull(false);
    window.addEventListener("keydown", key);
    return () => {
      window.removeEventListener("keydown", key);
      if (el.isConnected) el.hidePopover();
      el.removeAttribute("popover");
    };
  }, [full]);

  const start = async () => {
    setError("");
    setStarting(true);
    try {
      for (const [i, n] of page.needs.entries()) {
        if (states?.[i]?.state === "down" && canStart(n)) await startNeed(projectId, n);
      }
      await look();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setStarting(false);
    }
  };

  const ready = !!states && states.every((s) => s.state === "ready");
  const url = ready ? pageOf(page, states) : null;
  // La page de l'app dans l'app : à la même origine, elle aurait nos droits.
  const own = !!url && new URL(url).origin === window.location.origin;
  const title = page.title || url || page.path;
  const startable = !!states?.some((s, i) => s.state === "down" && canStart(page.needs[i]));

  return (
    <div ref={box} {...cn("Embed", { full })}>
      <header>
        <AppWindow size={13} strokeWidth={1.75} />
        <b title={url ?? undefined}>{title}</b>
        {states?.some((s) => s.foreign) && (
          <span {...cn("foreign")} title={t("embed.foreignHint")}>
            {t("embed.foreign")}
          </span>
        )}
        {url && !own && (
          <>
            <button {...cn(":icon")} title={t("embed.reload")} onClick={() => setRound((r) => r + 1)}>
              <RotateCw size={13} strokeWidth={1.75} />
            </button>
            <button
              {...cn(":icon")}
              title={t("embed.browser")}
              onClick={() =>
                void invoke("open_preview", { url, title, projectId }).catch((e) => setError(errorText(e)))
              }
            >
              <Globe size={13} strokeWidth={1.75} />
            </button>
          </>
        )}
        {(full || (url && !own)) && (
          <button
            {...cn(":icon")}
            title={t(full ? "embed.shrink" : "embed.full")}
            onClick={() => setFull(!full)}
          >
            {full ? <Minimize2 size={13} strokeWidth={1.75} /> : <Maximize2 size={13} strokeWidth={1.75} />}
          </button>
        )}
      </header>

      {url && !own ? (
        seen && <Frame key={round} url={url} title={title} page={page} full={full} />
      ) : (
        <div {...cn("wait")}>
          {own && <p>{t("embed.own")}</p>}
          {ready && !url && <p>{t("embed.noAddress", { name: states[0].name })}</p>}
          {!states && !error && <p {...cn("faint")}>{t("embed.checking")}</p>}
          {!ready &&
            states?.map((s, i) => (
              <div key={i} {...cn("need", s.state)}>
                <i />
                <div>
                  <p>
                    <b>{s.name || `localhost:${page.needs[i].port}`}</b>{" "}
                    {s.state === "missing"
                      ? t(page.needs[i].process ? "embed.noServer" : "embed.undeclared")
                      : s.state === "down" && s.code
                        ? t("embed.failed", { code: String(s.code) })
                        : t(`embed.${s.state}`)}
                  </p>
                  {down(s) && s.command && <code>{s.command}</code>}
                  {s.tail.length > 0 && <pre>{s.tail.join("\n")}</pre>}
                </div>
              </div>
            ))}
          {startable && (
            <button {...cn(":btn", "go")} disabled={starting} onClick={() => void start()}>
              <Play size={12} strokeWidth={2} />
              {t("embed.start")}
            </button>
          )}
        </div>
      )}
      {error && <p {...cn("error")}>{error}</p>}
    </div>
  );
}

/**
 * Le cadre, à la largeur demandée. Plus large que la colonne, la page est
 * réduite plutôt que coupée : `width: 1280` doit montrer sa mise en page de
 * bureau, même dans une colonne de quatre cents pixels.
 *
 * `sandbox` sans `allow-top-navigation` : la page ne peut pas remplacer l'app.
 */
function Frame({ url, title, page, full }: { url: string; title: string; page: Page; full: boolean }) {
  const hold = useRef<HTMLDivElement>(null);
  const [room, setRoom] = useState({ w: 0, h: 0 });
  useLayoutEffect(() => {
    const el = hold.current!;
    const measure = () => setRoom({ w: el.clientWidth, h: el.clientHeight });
    measure();
    const o = new ResizeObserver(measure);
    o.observe(el);
    return () => o.disconnect();
  }, []);

  const width = page.width ?? room.w;
  const scale = room.w && width > room.w ? room.w / width : 1;
  return (
    <div
      ref={hold}
      {...cn("hold")}
      style={full ? undefined : { height: page.height ? page.height * scale : HEIGHT }}
    >
      <iframe
        src={url}
        title={title}
        sandbox="allow-scripts allow-same-origin allow-forms allow-modals allow-popups allow-downloads"
        style={{
          width,
          height: room.h / scale,
          left: Math.max(0, (room.w - width * scale) / 2),
          transform: scale < 1 ? `scale(${scale})` : undefined,
        }}
      />
    </div>
  );
}
