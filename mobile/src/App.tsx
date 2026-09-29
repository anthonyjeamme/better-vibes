import { useEffect, useState, type FormEvent } from "react";
import type { Session } from "@supabase/supabase-js";
import { supabase, type Ask, type ConvState, type Conversation } from "./supabase";
import { answer, dismiss, send, useData, type Data } from "./data";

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
    window.scrollTo(0, 0);
  };
  return [route, go];
}

function Signed({ email }: { email: string }) {
  const { data, error, now } = useData();
  const [route, go] = useRoute();

  if (!data) return error ? <p className="error">{error}</p> : null;

  if (route.screen === "project") {
    const project = data.projects.find((p) => p.id === route.id);
    if (project) return <Project data={data} id={project.id} name={project.name} go={go} />;
  }
  if (route.screen === "conv") {
    const conv = data.conversations.find((c) => c.id === route.id);
    if (conv) return <Thread data={data} conv={conv} />;
  }
  return <Home data={data} email={email} error={error} now={now} go={go} />;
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

function Home(props: {
  data: Data;
  email: string;
  error: string | null;
  now: number;
  go: (r: Route) => void;
}) {
  const { data, now, go } = props;
  return (
    <div className="page">
      <header>
        <h1>Better Vibes</h1>
        <button className="link" onClick={() => void supabase.auth.signOut()}>
          Se déconnecter
        </button>
      </header>
      <p className="who">{props.email}</p>

      {props.error && <p className="error">{props.error}</p>}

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
    </div>
  );
}

const STATE_LABEL: Record<ConvState, string> = {
  waiting: "t'attend",
  running: "en cours",
  ready: "prête",
};

/** Ce qui t'attend d'abord, puis ce qui tourne, puis le reste. */
const ORDER: Record<ConvState, number> = { waiting: 0, running: 1, ready: 2 };

function Project(props: { data: Data; id: string; name: string; go: (r: Route) => void }) {
  const convs = props.data.conversations
    .filter((c) => c.project_id === props.id)
    .sort((a, b) => ORDER[a.state] - ORDER[b.state]);

  return (
    <div className="page">
      <Back />
      <h1>{props.name}</h1>

      {convs.length === 0 ? (
        <p className="empty">Aucune conversation dans ce projet.</p>
      ) : (
        <section className="card list">
          {convs.map((c) => (
            <button key={c.id} className="row" onClick={() => props.go({ screen: "conv", id: c.id })}>
              <span className={`state ${c.state}`} />
              <span className="row-title">{c.title || "Sans titre"}</span>
              <span className="meta">{STATE_LABEL[c.state]}</span>
              <span className="chevron">›</span>
            </button>
          ))}
        </section>
      )}
    </div>
  );
}

function Thread({ data, conv }: { data: Data; conv: Conversation }) {
  const asks = data.asks.filter((a) => a.conversation_id === conv.id);

  return (
    <div className="page">
      <Back />
      <h1>{conv.title || "Sans titre"}</h1>
      <p className="who">
        <span className={`state ${conv.state}`} /> {STATE_LABEL[conv.state]}
      </p>

      {asks.map((a) => (
        <Permission key={a.id} ask={a} />
      ))}

      {conv.last_reply ? (
        <section className="card reply">{conv.last_reply}</section>
      ) : (
        <p className="empty">
          Pas encore de réponse vue d'ici. La dernière réponse de l'agent s'affiche à la fin
          de son prochain tour.
        </p>
      )}

      <Composer data={data} conv={conv} />
    </div>
  );
}

/**
 * Écrire à l'agent.
 *
 * Seulement quand il a fini : pendant un tour, le message s'empilerait derrière
 * sans qu'on sache quand il part — et quand il attend une permission, c'est
 * elle qu'il faut donner d'abord.
 */
function Composer({ data, conv }: { data: Data; conv: Conversation }) {
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const mine = data.requests.filter((r) => r.conversation_id === conv.id);
  const inFlight = mine.some((r) => r.status === "pending");
  const failed = mine.filter((r) => r.status === "failed");
  const open = conv.state === "ready" && !inFlight;

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!open || busy || !text.trim()) return;
    setBusy(true);
    const err = await send(conv.project_id, conv.id, text.trim());
    setError(err);
    if (!err) setText("");
    setBusy(false);
  };

  return (
    <form className="composer" onSubmit={submit}>
      {failed.map((r) => (
        <div key={r.id} className="failed">
          <p>
            Non envoyé : « {r.payload.text} »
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
            <p>
              Envoi au poste… « {r.payload.text} »
            </p>
            <button type="button" className="link" onClick={() => void dismiss(r.id)}>
              Annuler
            </button>
          </div>
        ))}
      <textarea
        rows={3}
        placeholder={
          conv.state === "running"
            ? "L'agent travaille — attends la fin du tour."
            : conv.state === "waiting"
              ? "Réponds d'abord à la permission."
              : "Écrire à l'agent…"
        }
        value={text}
        disabled={!open}
        onChange={(e) => setText(e.target.value)}
      />
      <button type="submit" disabled={!open || busy || !text.trim()}>
        {busy ? "…" : "Envoyer"}
      </button>
      {error && <p className="error">{error}</p>}
    </form>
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

function Back() {
  return (
    <button className="back" onClick={() => history.back()}>
      ‹ Retour
    </button>
  );
}
