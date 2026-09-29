import {
  useEffect,
  useRef,
  useState,
  type FormEvent,
  type ReactNode,
} from "react";
import type { Session } from "@supabase/supabase-js";
import { Paperclip, Send, X } from "lucide-react";
import { supabase, type Ask, type ConvState, type Conversation } from "./supabase";
import { answer, dismiss, send, useData, type Data } from "./data";
import Markdown from "./Markdown";

export default function App() {
  /** `undefined` : la session gardée n'a pas encore été relue. */
  const [session, setSession] = useState<Session | null | undefined>(undefined);

  useEffect(() => {
    const { data } = supabase.auth.onAuthStateChange((_e, s) => setSession(s));
    return () => data.subscription.unsubscribe();
  }, []);

  if (session === undefined) return null;
  return session ? <Signed email={session.user.email ?? ""} /> : <SignIn />;
}

function SignIn() {
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy || !email.trim() || !password) return;
    setBusy(true);
    setError(null);
    const { error } = await supabase.auth.signInWithPassword({
      email: email.trim(),
      password,
    });
    if (error) setError(error.message);
    setBusy(false);
  };

  return (
    <form className="signin" onSubmit={submit}>
      <img className="logo" src="/icon-256.png" alt="" />
      <h1>Better Vibes</h1>
      <input
        type="email"
        autoComplete="email"
        placeholder="email"
        value={email}
        onChange={(e) => setEmail(e.target.value)}
      />
      <input
        type="password"
        autoComplete="current-password"
        placeholder="mot de passe"
        value={password}
        onChange={(e) => setPassword(e.target.value)}
      />
      <button type="submit" disabled={busy || !email.trim() || !password}>
        {busy ? "…" : "Se connecter"}
      </button>
      {error && <p className="error">{error}</p>}
    </form>
  );
}

/**
 * Où l'on est. Dans l'historique du navigateur plutôt qu'en mémoire : le geste
 * « retour » du téléphone doit remonter d'un écran, pas quitter l'appli.
 */
type Route = { screen: "home" } | { screen: "project"; id: string } | { screen: "conv"; id: string };

function useRoute(): [Route, (r: Route) => void] {
  const [route, setRoute] = useState<Route>(
    () => (history.state as Route | null) ?? { screen: "home" }
  );
  useEffect(() => {
    const pop = (e: PopStateEvent) => setRoute((e.state as Route | null) ?? { screen: "home" });
    window.addEventListener("popstate", pop);
    return () => window.removeEventListener("popstate", pop);
  }, []);
  const go = (r: Route) => {
    history.pushState(r, "");
    setRoute(r);
  };
  return [route, go];
}

/** Un écran : ce qu'on écrit dans la barre du haut, le corps qui défile, et ce
 *  qui reste collé en bas. */
interface Screen {
  title: string;
  subtitle?: ReactNode;
  body: ReactNode;
  footer?: ReactNode;
}

function Signed({ email }: { email: string }) {
  const { data, error, now } = useData();
  const [route, go] = useRoute();
  const [menu, setMenu] = useState(false);

  if (!data) return error ? <p className="error">{error}</p> : null;

  const navigate = (r: Route) => {
    setMenu(false);
    go(r);
  };

  let screen: Screen | null = null;
  if (route.screen === "project") {
    const project = data.projects.find((p) => p.id === route.id);
    if (project) screen = projectScreen(data, project.id, project.name, navigate);
  }
  if (route.screen === "conv") {
    const conv = data.conversations.find((c) => c.id === route.id);
    if (conv) screen = threadScreen(data, conv);
  }
  screen ??= homeScreen(data, email, error, now, navigate);

  return (
    <div className="shell">
      <header className="topbar">
        <button className="menu" aria-label="Menu" onClick={() => setMenu(true)}>
          <span />
          <span />
          <span />
        </button>
        <div className="topbar-title">
          <span>{screen.title}</span>
          {screen.subtitle && <small>{screen.subtitle}</small>}
        </div>
      </header>

      {/* La clé remet le défilement à zéro d'un écran à l'autre. */}
      <main className="content" key={JSON.stringify(route)}>
        {screen.body}
      </main>
      {screen.footer}

      {menu && (
        <Drawer
          data={data}
          email={email}
          now={now}
          route={route}
          go={navigate}
          onClose={() => setMenu(false)}
        />
      )}
    </div>
  );
}

/** En ligne si le poste s'est signalé il y a moins de deux minutes : il le
 *  fait chaque minute. */
const ONLINE = 2 * 60_000;

function ago(iso: string, now: number): string {
  const s = Math.max(0, Math.round((now - Date.parse(iso)) / 1000));
  if (s < 60) return "à l'instant";
  const m = Math.round(s / 60);
  if (m < 60) return `il y a ${m} min`;
  const h = Math.round(m / 60);
  if (h < 24) return `il y a ${h} h`;
  return `il y a ${Math.round(h / 24)} j`;
}

/** Ce qui t'attend dans un projet : les fils bloqués sur une permission. */
function waitingIn(data: Data, projectId: string): number {
  return data.conversations.filter((c) => c.project_id === projectId && c.state === "waiting")
    .length;
}

const STATE_LABEL: Record<ConvState, string> = {
  waiting: "t'attend",
  running: "en cours",
  ready: "prête",
};

/** Ce qui t'attend d'abord, puis ce qui tourne, puis le reste. */
const ORDER: Record<ConvState, number> = { waiting: 0, running: 1, ready: 2 };

const convsOf = (data: Data, projectId: string) =>
  data.conversations
    .filter((c) => c.project_id === projectId)
    .sort((a, b) => ORDER[a.state] - ORDER[b.state]);

/**
 * Tout ce qu'on peut ouvrir, d'où qu'on soit : les postes, leurs projets, et
 * les conversations du projet qu'on regarde — ou de celui qu'on déplie.
 */
function Drawer(props: {
  data: Data;
  email: string;
  now: number;
  route: Route;
  go: (r: Route) => void;
  onClose: () => void;
}) {
  const { data, now, route, go } = props;
  const current =
    route.screen === "project"
      ? route.id
      : route.screen === "conv"
        ? data.conversations.find((c) => c.id === route.id)?.project_id
        : undefined;
  const [open, setOpen] = useState<string | undefined>(current);

  return (
    <div className="drawer-back" onClick={props.onClose}>
      <nav className="drawer" onClick={(e) => e.stopPropagation()}>
        <button className="drawer-home" onClick={() => go({ screen: "home" })}>
          <img src="/icon-256.png" alt="" />
          Better Vibes
        </button>

        <div className="drawer-list">
          {data.machines.map((m) => {
            const online = now - Date.parse(m.last_seen) < ONLINE;
            return (
              <div key={m.id} className="drawer-machine">
                <div className="drawer-machine-name">
                  <span className={online ? "dot on" : "dot"} />
                  {m.name}
                </div>
                {data.projects
                  .filter((p) => p.machine_id === m.id)
                  .map((p) => {
                    const waiting = waitingIn(data, p.id);
                    const expanded = open === p.id;
                    return (
                      <div key={p.id}>
                        <button
                          className={p.id === current ? "drawer-project on" : "drawer-project"}
                          onClick={() => setOpen(expanded ? undefined : p.id)}
                        >
                          <span className="fold">{expanded ? "▾" : "▸"}</span>
                          <span className="row-title">{p.name}</span>
                          {waiting > 0 && <span className="badge">{waiting}</span>}
                        </button>
                        {expanded &&
                          convsOf(data, p.id).map((c) => (
                            <button
                              key={c.id}
                              className={
                                route.screen === "conv" && route.id === c.id
                                  ? "drawer-conv on"
                                  : "drawer-conv"
                              }
                              onClick={() => go({ screen: "conv", id: c.id })}
                            >
                              <span className={`state ${c.state}`} />
                              <span className="row-title">{c.title || "Sans titre"}</span>
                            </button>
                          ))}
                      </div>
                    );
                  })}
              </div>
            );
          })}
        </div>

        <div className="drawer-foot">
          <span>{props.email}</span>
          <button className="link" onClick={() => void supabase.auth.signOut()}>
            Se déconnecter
          </button>
        </div>
      </nav>
    </div>
  );
}

function homeScreen(
  data: Data,
  email: string,
  error: string | null,
  now: number,
  go: (r: Route) => void
): Screen {
  return {
    title: "Better Vibes",
    subtitle: email,
    body: (
      <>
        {error && <p className="error">{error}</p>}

        {data.machines.length === 0 && (
          <p className="empty">
            Aucun poste pour l'instant. Connecte-toi dans Better Vibes sur ton PC, puis
            active un projet d'un clic droit.
          </p>
        )}

        {data.machines.map((m) => {
          const online = now - Date.parse(m.last_seen) < ONLINE;
          const mine = data.projects.filter((p) => p.machine_id === m.id);
          return (
            <section key={m.id} className="card">
              <div className="card-head">
                <span className={online ? "dot on" : "dot"} />
                <span className="card-title">{m.name}</span>
                <span className="meta">{online ? "en ligne" : ago(m.last_seen, now)}</span>
              </div>
              {mine.length === 0 ? (
                <p className="none">Aucun projet en remote control.</p>
              ) : (
                mine.map((p) => {
                  const waiting = waitingIn(data, p.id);
                  return (
                    <button
                      key={p.id}
                      className="row"
                      onClick={() => go({ screen: "project", id: p.id })}
                    >
                      <span className="row-title">{p.name}</span>
                      {waiting > 0 && <span className="badge">{waiting}</span>}
                      <span className="chevron">›</span>
                    </button>
                  );
                })
              )}
            </section>
          );
        })}
      </>
    ),
  };
}

function projectScreen(
  data: Data,
  id: string,
  name: string,
  go: (r: Route) => void
): Screen {
  const convs = convsOf(data, id);
  return {
    title: name,
    body:
      convs.length === 0 ? (
        <p className="empty">Aucune conversation dans ce projet.</p>
      ) : (
        <section className="card list">
          {convs.map((c) => (
            <button key={c.id} className="row" onClick={() => go({ screen: "conv", id: c.id })}>
              <span className={`state ${c.state}`} />
              <span className="row-title">{c.title || "Sans titre"}</span>
              <span className="meta">{STATE_LABEL[c.state]}</span>
              <span className="chevron">›</span>
            </button>
          ))}
        </section>
      ),
  };
}

function threadScreen(data: Data, conv: Conversation): Screen {
  const project = data.projects.find((p) => p.id === conv.project_id);
  return {
    title: conv.title || "Sans titre",
    subtitle: (
      <>
        <span className={`state ${conv.state}`} /> {project?.name} · {STATE_LABEL[conv.state]}
      </>
    ),
    body: <ThreadBody data={data} conv={conv} />,
    footer: <Composer data={data} conv={conv} />,
  };
}

/**
 * Le fil : la dernière réponse, puis ce qu'il attend de toi. Ouvert **en bas**,
 * comme sur le PC — c'est là que se trouve ce qui vient d'arriver.
 */
function ThreadBody({ data, conv }: { data: Data; conv: Conversation }) {
  const asks = data.asks.filter((a) => a.conversation_id === conv.id);
  const end = useRef<HTMLDivElement>(null);

  useEffect(() => {
    end.current?.scrollIntoView({ block: "end" });
  }, [conv.id, conv.last_reply, asks.length]);

  return (
    <>
      {conv.last_reply ? (
        <section className="reply">
          <Markdown>{conv.last_reply}</Markdown>
        </section>
      ) : (
        <p className="empty">
          Pas encore de réponse vue d'ici. La dernière réponse de l'agent s'affiche à la fin
          de son prochain tour.
        </p>
      )}

      {asks.map((a) => (
        <Permission key={a.id} ask={a} />
      ))}
      <div ref={end} />
    </>
  );
}

/**
 * Écrire à l'agent, collé en bas de l'écran.
 *
 * Seulement quand il a fini : pendant un tour, le message s'empilerait derrière
 * sans qu'on sache quand il part — et quand il attend une permission, c'est
 * elle qu'il faut donner d'abord.
 */
function Composer({ data, conv }: { data: Data; conv: Conversation }) {
  const [text, setText] = useState("");
  const [files, setFiles] = useState<File[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const picker = useRef<HTMLInputElement>(null);
  const mine = data.requests.filter((r) => r.conversation_id === conv.id);
  const inFlight = mine.some((r) => r.status === "pending");
  const failed = mine.filter((r) => r.status === "failed");
  const open = conv.state === "ready" && !inFlight;
  const ready = open && !busy && (text.trim() !== "" || files.length > 0);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!ready) return;
    setBusy(true);
    const err = await send(conv.project_id, conv.id, text.trim(), files);
    setError(err);
    if (!err) {
      setText("");
      setFiles([]);
    }
    setBusy(false);
  };

  return (
    <form className="composer" onSubmit={submit}>
      {failed.map((r) => (
        <div key={r.id} className="failed">
          <p>
            Non envoyé : « {r.payload.text || "image"} »
            <br />
            <span className="meta">{r.result?.error}</span>
          </p>
          <button type="button" className="link" onClick={() => void dismiss(r.id)}>
            Retirer
          </button>
        </div>
      ))}
      {mine
        .filter((r) => r.status === "pending")
        .map((r) => (
          // Tant que le poste ne l'a pas pris, on peut encore le reprendre :
          // un PC fermé le garde en attente, et l'enverrait à sa réouverture.
          <div key={r.id} className="pending">
            <p>Envoi au poste… « {r.payload.text || "image"} »</p>
            <button type="button" className="link" onClick={() => void dismiss(r.id)}>
              Annuler
            </button>
          </div>
        ))}
      {files.length > 0 && (
        <div className="thumbs">
          {files.map((f, i) => (
            <Thumb key={i} file={f} onRemove={() => setFiles(files.filter((_, j) => j !== i))} />
          ))}
        </div>
      )}
      <div className="composer-row">
        <input
          ref={picker}
          type="file"
          accept="image/*"
          multiple
          hidden
          onChange={(e) => {
            setFiles([...files, ...Array.from(e.target.files ?? [])]);
            e.target.value = "";
          }}
        />
        <button
          type="button"
          className="attach"
          aria-label="Joindre une image"
          disabled={!open}
          onClick={() => picker.current?.click()}
        >
          <Paperclip size={20} strokeWidth={1.75} />
        </button>
        <textarea
          rows={1}
          placeholder={
            conv.state === "running"
              ? "L'agent travaille…"
              : conv.state === "waiting"
                ? "Réponds d'abord à la permission."
                : "Écrire à l'agent…"
          }
          value={text}
          disabled={!open}
          onChange={(e) => setText(e.target.value)}
        />
        {/* La même icône que sur le PC (`Conversations.tsx`). */}
        <button type="submit" className="send" aria-label="Envoyer" disabled={!ready}>
          {busy ? "…" : <Send size={18} strokeWidth={1.75} />}
        </button>
      </div>
      {error && <p className="error">{error}</p>}
    </form>
  );
}

/** Une image choisie, pas encore envoyée : on la voit, on peut la retirer. */
function Thumb({ file, onRemove }: { file: File; onRemove: () => void }) {
  const [url, setUrl] = useState("");
  useEffect(() => {
    const u = URL.createObjectURL(file);
    setUrl(u);
    return () => URL.revokeObjectURL(u);
  }, [file]);
  return (
    <div className="thumb">
      {url && <img src={url} alt="" />}
      <button type="button" aria-label="Retirer" onClick={onRemove}>
        <X size={14} strokeWidth={2} />
      </button>
    </div>
  );
}

/** Une permission : l'agent attend, sur le PC, que tu choisisses. */
function Permission({ ask }: { ask: Ask }) {
  const [error, setError] = useState<string | null>(null);
  const sent = ask.answer !== null;

  const pick = async (optionId: string) => {
    setError(await answer(ask, optionId));
  };

  return (
    <section className="card ask">
      <p className="ask-label">Permission demandée</p>
      <p className="ask-question">{ask.question}</p>
      {sent ? (
        <p className="meta">Réponse envoyée au poste…</p>
      ) : (
        <div className="ask-options">
          {ask.options.map((o) => (
            <button
              key={o.id}
              className={o.kind.startsWith("reject") ? "opt reject" : "opt"}
              onClick={() => void pick(o.id)}
            >
              {o.label}
            </button>
          ))}
        </div>
      )}
      {error && <p className="error">{error}</p>}
    </section>
  );
}
