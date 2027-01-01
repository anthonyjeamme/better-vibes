import ModelBadge from "./ModelBadge";
import {
  useEffect,
  useRef,
  useState,
  type FormEvent,
  type ReactNode,
} from "react";
import type { Session } from "@supabase/supabase-js";
import { Devices } from "./Devices";
import { Archive, ArchiveRestore, Check, ChevronDown, ListChecks, Paperclip, Plus, Send, Smartphone, Users, X } from "lucide-react";
import {
  supabase,
  type Ask,
  type ConvState,
  type Conversation,
  type Item,
  type Knob,
  type Plan,
  type Step,
  sessionExpired,
} from "./supabase";
import {
  ago,
  answer,
  canDecide,
  canWrite,
  dismiss,
  freshId,
  holderOf,
  managed,
  ONLINE,
  reply,
  send,
  setArchived,
  tagOf,
  useData,
  useThread,
  type Data,
} from "./data";
import { splitLinks } from "./links";
import Markdown from "./Markdown";
import Shots from "./Shots";
import Consent, { isConsent } from "./Consent";
import {
  ChainBody,
  ChainComposer,
  DocBody,
  KindIcon,
  NotesBody,
  NotesComposer,
  ReadOnly,
} from "./Work";
import { MyProjects, OrgScreen, Orgs } from "./Admin";

export default function App() {
  /** `undefined` : la session gardée n'a pas encore été relue. */
  const [session, setSession] = useState<Session | null | undefined>(undefined);

  useEffect(() => {
    const { data } = supabase.auth.onAuthStateChange((_e, s) => setSession(s));
    return () => data.subscription.unsubscribe();
  }, []);

  if (session === undefined) return null;
  if (!session) return <SignIn />;
  // Le connecteur vocal demande l'autorisation : connecté d'abord, puis ici.
  if (isConsent()) return <Consent />;
  return <Signed email={session.user.email ?? ""} />;
}

function SignIn() {
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const expired = sessionExpired();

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
      {expired && (
        <p className="error">
          Ta session a pris fin (déconnectée depuis un autre appareil, ou trop ancienne). Reconnecte-toi.
        </p>
      )}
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
type Route =
  | { screen: "home" }
  | { screen: "project"; id: string }
  | { screen: "conv"; id: string }
  | { screen: "new"; project: string }
  | { screen: "notes"; project: string }
  | { screen: "orgs" }
  | { screen: "org"; id: string }
  | { screen: "shares" }
  | { screen: "devices" };

function useRoute(): [Route, (r: Route, replace?: boolean) => void] {
  const [route, setRoute] = useState<Route>(
    () => (history.state as Route | null) ?? { screen: "home" }
  );
  useEffect(() => {
    const pop = (e: PopStateEvent) => setRoute((e.state as Route | null) ?? { screen: "home" });
    window.addEventListener("popstate", pop);
    return () => window.removeEventListener("popstate", pop);
  }, []);
  const go = (r: Route, replace = false) => {
    // Remplacer plutôt qu'empiler quand l'écran d'avant n'a plus de sens :
    // un fil tout juste ouvert remplace le brouillon qui l'a lancé.
    if (replace) history.replaceState(r, "");
    else history.pushState(r, "");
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
  const { data, error, now, reload } = useData();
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
  if (route.screen === "new") {
    const project = data.projects.find((p) => p.id === route.project);
    // Sans le droit d'écrire, pas de brouillon : on retombe sur le projet.
    if (project) {
      screen = canWrite(data, project.id)
        ? newScreen(data, project.id, project.name, go)
        : projectScreen(data, project.id, project.name, navigate);
    }
  }
  if (route.screen === "notes") {
    const project = data.projects.find((p) => p.id === route.project);
    if (project) {
      screen = {
        title: "Notes",
        subtitle: project.name,
        body: <NotesBody data={data} project={project} />,
        footer: canWrite(data, project.id) ? (
          <NotesComposer data={data} project={project} />
        ) : (
          <ReadOnly />
        ),
      };
    }
  }
  if (route.screen === "orgs") {
    screen = {
      title: "Organisations",
      subtitle: email,
      body: (
        <Orgs
          data={data}
          reload={reload}
          onOpen={(id) => navigate({ screen: "org", id })}
          onShares={() => navigate({ screen: "shares" })}
        />
      ),
    };
  }
  if (route.screen === "org") {
    const org = data.orgs.find((o) => o.id === route.id);
    if (org) {
      screen = {
        title: org.name,
        subtitle: "Organisation",
        body: (
          <OrgScreen
            data={data}
            org={org}
            now={now}
            reload={reload}
            // Partie : l'écran n'a plus de sens, la liste le remplace.
            onLeft={() => go({ screen: "orgs" }, true)}
          />
        ),
      };
    }
  }
  if (route.screen === "devices") {
    screen = {
      title: "Mes appareils",
      subtitle: "Ceux qui parlent en direct aux postes en ton nom",
      body: <Devices />,
    };
  }
  if (route.screen === "shares") {
    screen = {
      title: "Mes projets",
      subtitle: "Ce que tu ouvres aux organisations",
      body: <MyProjects data={data} reload={reload} onOrgs={() => navigate({ screen: "orgs" })} />,
    };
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

const KIND_LABEL: Record<string, string> = {
  chain: "enchaînement",
  doc: "document",
};

/** Devant un onglet : l'état d'un fil d'agent, l'icône de tout le reste. */
function Lead({ conv }: { conv: Conversation }) {
  if (conv.kind) {
    return (
      <span className="lead">
        <KindIcon kind={conv.kind} size={14} />
      </span>
    );
  }
  return <span className={`state ${conv.state}`} />;
}

/** Ce qui t'attend d'abord, puis ce qui tourne, puis le reste. */
const ORDER: Record<ConvState, number> = { waiting: 0, running: 1, ready: 2 };

const convsOf = (data: Data, projectId: string) =>
  data.conversations
    .filter((c) => c.project_id === projectId && !c.archived_at)
    .sort((a, b) => ORDER[a.state] - ORDER[b.state]);

/** Les rangées, la plus récemment rangée d'abord. */
const archivedOf = (data: Data, projectId: string) =>
  data.conversations
    .filter((c) => c.project_id === projectId && !!c.archived_at)
    .sort((a, b) => (b.archived_at ?? "").localeCompare(a.archived_at ?? ""));

/**
 * Archiver ou désarchiver, depuis la conversation. Refusé tant qu'elle
 * travaille ou attend une réponse — le poste le refuserait aussi.
 */
function ArchiveToggle({ conv }: { conv: Conversation }) {
  const [busy, setBusy] = useState(false);
  const archived = !!conv.archived_at;
  const act = async () => {
    if (!archived && conv.state !== "ready") {
      window.alert("Pas archivée : elle travaille ou attend une réponse.");
      return;
    }
    setBusy(true);
    const err = await setArchived(conv, !archived);
    setBusy(false);
    if (err) window.alert(err);
  };
  return (
    <button className="link archive-toggle" disabled={busy} onClick={() => void act()}>
      {archived ? <ArchiveRestore size={13} strokeWidth={1.75} /> : <Archive size={13} strokeWidth={1.75} />}
      {archived ? " Désarchiver" : " Archiver"}
    </button>
  );
}

/** La section « Archivées » du menu : repliée, elle ne compte qu'un chiffre. */
function ArchivedList(props: { data: Data; project: string; route: Route; go: (r: Route) => void }) {
  const [open, setOpen] = useState(false);
  const list = archivedOf(props.data, props.project);
  if (!list.length) return null;
  return (
    <>
      <button className="drawer-new drawer-archived" onClick={() => setOpen(!open)}>
        <Archive size={16} strokeWidth={1.75} />
        Archivées ({list.length})
        <ChevronDown size={14} strokeWidth={1.75} className={open ? "picker-chevron open" : "picker-chevron"} />
      </button>
      {open &&
        list.map((c) => (
          <button
            key={c.id}
            className={
              props.route.screen === "conv" && props.route.id === c.id ? "drawer-conv archived on" : "drawer-conv archived"
            }
            onClick={() => props.go({ screen: "conv", id: c.id })}
          >
            <Lead conv={c} />
            <span className="row-title">{c.title || "Sans titre"}</span>
          </button>
        ))}
    </>
  );
}

/** Le dernier projet choisi dans le menu, retrouvé à la prochaine ouverture. */
const FOCUS = "better-vibes.focus";

/**
 * Le menu : **un** projet en haut, ses conversations dessous.
 *
 * Un projet à la fois, parce qu'on vient presque toujours pour un sujet
 * précis, et qu'une conversation noyée parmi celles de tous les projets ne se
 * retrouve plus. Changer de projet passe par le sélecteur, qui dit aussi où
 * quelque chose attend.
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
  const here =
    route.screen === "project"
      ? route.id
      : route.screen === "conv"
        ? data.conversations.find((c) => c.id === route.id)?.project_id
        : undefined;
  const exists = (id: string | null | undefined) =>
    id && data.projects.some((p) => p.id === id) ? id : undefined;
  const [focus, setFocus] = useState<string | undefined>(
    () => exists(here) ?? exists(localStorage.getItem(FOCUS)) ?? data.projects[0]?.id
  );
  const [picking, setPicking] = useState(false);
  const project = data.projects.find((p) => p.id === focus);
  const machine = data.machines.find((m) => m.id === project?.machine_id);

  const choose = (id: string) => {
    setFocus(id);
    localStorage.setItem(FOCUS, id);
    setPicking(false);
  };

  return (
    <div className="drawer-back" onClick={props.onClose}>
      <nav className="drawer" onClick={(e) => e.stopPropagation()}>
        <button className="drawer-home" onClick={() => go({ screen: "home" })}>
          <img src="/icon-256.png" alt="" />
          Better Vibes
        </button>

        {data.projects.length === 0 ? (
          <p className="none drawer-none">Aucun projet en remote control.</p>
        ) : (
          <div className="picker">
            <button
              className={picking ? "picker-current open" : "picker-current"}
              onClick={() => setPicking(!picking)}
            >
              <span className="picker-text">
                <span className="picker-name">{project?.name ?? "Choisir un projet"}</span>
                {machine && <span className="picker-machine">{machine.name}</span>}
              </span>
              {data.projects.some((p) => p.id !== focus && waitingIn(data, p.id) > 0) && (
                <span className="dot warn" />
              )}
              <ChevronDown size={16} strokeWidth={1.75} className="picker-chevron" />
            </button>

            {/* Toucher à côté referme la liste, comme un vrai menu. */}
            {picking && <div className="picker-shield" onClick={() => setPicking(false)} />}
            {picking && (
              <div className="picker-menu">
                {data.machines.map((m) => {
                  const mine = data.projects.filter((p) => p.machine_id === m.id);
                  if (!mine.length) return null;
                  const online = now - Date.parse(m.last_seen) < ONLINE;
                  const holder = holderOf(data, m);
                  return (
                    <div key={m.id}>
                      <div className="picker-group">
                        <span className={online ? "dot on" : "dot"} />
                        {m.name}
                        {holder && ` · ${holder}`}
                      </div>
                      {mine.map((p) => {
                        const waiting = waitingIn(data, p.id);
                        const tag = tagOf(data, p.id);
                        return (
                          <button
                            key={p.id}
                            className={p.id === focus ? "picker-option on" : "picker-option"}
                            onClick={() => choose(p.id)}
                          >
                            <span className="row-title">{p.name}</span>
                            {tag && <span className="tag">{tag}</span>}
                            {waiting > 0 && <span className="badge">{waiting}</span>}
                            {p.id === focus && <Check size={15} strokeWidth={2} />}
                          </button>
                        );
                      })}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        )}

        <div className="drawer-list">
          {project && canWrite(data, project.id) && (
            <button
              className="drawer-new"
              onClick={() => go({ screen: "new", project: project.id })}
            >
              <Plus size={16} strokeWidth={2} />
              Nouvelle conversation
            </button>
          )}
          {project && (
            <button
              className={
                route.screen === "notes" && route.project === project.id
                  ? "drawer-new on"
                  : "drawer-new"
              }
              onClick={() => go({ screen: "notes", project: project.id })}
            >
              <KindIcon kind="notes" size={16} />
              Notes
            </button>
          )}
          {project &&
            (convsOf(data, project.id).length === 0 ? (
              <p className="none drawer-none">Aucune conversation dans ce projet.</p>
            ) : (
              convsOf(data, project.id).map((c) => (
                <button
                  key={c.id}
                  className={
                    route.screen === "conv" && route.id === c.id ? "drawer-conv on" : "drawer-conv"
                  }
                  onClick={() => go({ screen: "conv", id: c.id })}
                >
                  <Lead conv={c} />
                  <span className="row-title">{c.title || "Sans titre"}</span>
                  {!c.kind && <ModelBadge conv={c} />}
                  {!c.kind && c.state !== "ready" && (
                    <span className="meta">{STATE_LABEL[c.state]}</span>
                  )}
                </button>
              ))
            ))}
          {project && <ArchivedList data={data} project={project.id} route={route} go={go} />}
        </div>

        <button
          className={
            route.screen === "orgs" || route.screen === "org" || route.screen === "shares"
              ? "drawer-new drawer-orgs on"
              : "drawer-new drawer-orgs"
          }
          onClick={() => go({ screen: "orgs" })}
        >
          <Users size={16} strokeWidth={1.75} />
          Organisations
        </button>

        <div className="drawer-foot">
          <span>{props.email}</span>
          {/* Local : se déconnecter du téléphone ne déconnecte pas les postes
              du même compte (une déconnexion globale les révoquait tous). */}
          <button className="link" onClick={() => void supabase.auth.signOut({ scope: "local" })}>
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
          const holder = holderOf(data, m);
          return (
            <section key={m.id} className="card">
              <div className="card-head">
                <span className={online ? "dot on" : "dot"} />
                <span className="card-title">{m.name}</span>
                <span className="meta">
                  {holder && `${holder} · `}
                  {online ? "en ligne" : ago(m.last_seen, now)}
                </span>
              </div>
              {mine.length === 0 ? (
                <p className="none">Aucun projet en remote control.</p>
              ) : (
                mine.map((p) => {
                  const waiting = waitingIn(data, p.id);
                  const tag = tagOf(data, p.id);
                  return (
                    <button
                      key={p.id}
                      className="row"
                      onClick={() => go({ screen: "project", id: p.id })}
                    >
                      <span className="row-title">{p.name}</span>
                      {tag && <span className="tag">{tag}</span>}
                      {waiting > 0 && <span className="badge">{waiting}</span>}
                      <span className="chevron">›</span>
                    </button>
                  );
                })
              )}
            </section>
          );
        })}

        {/* Avec qui l'on travaille, et ce qu'on leur ouvre. */}
        <section className="card list">
          <button className="row" onClick={() => go({ screen: "devices" })}>
            <span className="lead">
              <Smartphone size={14} strokeWidth={1.75} />
            </span>
            <span className="row-title">Mes appareils</span>
            <span className="chevron">›</span>
          </button>
          <button className="row" onClick={() => go({ screen: "orgs" })}>
            <span className="lead">
              <Users size={14} strokeWidth={1.75} />
            </span>
            <span className="row-title">Organisations</span>
            <span className="chevron">›</span>
          </button>
          {managed(data).length > 0 && (
            <button className="row" onClick={() => go({ screen: "shares" })}>
              <span className="lead">
                <KindIcon kind="doc" size={14} />
              </span>
              <span className="row-title">Mes projets</span>
              <span className="meta">droits</span>
              <span className="chevron">›</span>
            </button>
          )}
        </section>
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
  const write = canWrite(data, id);
  return {
    title: name,
    body: (
      <>
        <div className="project-actions">
          {write && (
            <button className="new-conv" onClick={() => go({ screen: "new", project: id })}>
              <Plus size={16} strokeWidth={2} />
              Nouvelle conversation
            </button>
          )}
          <button className="new-conv" onClick={() => go({ screen: "notes", project: id })}>
            <KindIcon kind="notes" size={16} />
            Notes
          </button>
        </div>
        {convs.length === 0 ? (
          <p className="empty">Aucune conversation dans ce projet.</p>
        ) : (
          <section className="card list">
            {convs.map((c) => (
              <button key={c.id} className="row" onClick={() => go({ screen: "conv", id: c.id })}>
                <Lead conv={c} />
                <span className="row-title">{c.title || "Sans titre"}</span>
                {!c.kind && <ModelBadge conv={c} />}
                <span className="meta">{c.kind ? KIND_LABEL[c.kind] ?? "" : STATE_LABEL[c.state]}</span>
                <span className="chevron">›</span>
              </button>
            ))}
          </section>
        )}
      </>
    ),
    footer: write ? undefined : <ReadOnly />,
  };
}

function newScreen(
  data: Data,
  project: string,
  name: string,
  go: (r: Route, replace?: boolean) => void
): Screen {
  return {
    title: "Nouvelle conversation",
    subtitle: name,
    body: <NewBody data={data} project={project} />,
    footer: (
      <NewComposer data={data} project={project} onOpen={(id) => go({ screen: "conv", id }, true)} />
    ),
  };
}

function NewBody({ data, project }: { data: Data; project: string }) {
  const waiting = data.requests.some(
    (r) => r.payload.fresh && r.status === "pending" && r.project_id === project
  );
  return (
    <p className="empty">
      {waiting
        ? "Le poste ouvre la conversation…"
        : "Le premier message ouvre une conversation sur le PC, et l'agent s'y met aussitôt."}
    </p>
  );
}

/**
 * Le champ d'un fil qui n'existe pas encore. Il attend que le poste l'ait
 * ouvert et publié — on le reconnaît à l'identifiant tiré ici — puis y mène,
 * à la place de ce brouillon.
 */
function NewComposer(props: { data: Data; project: string; onOpen: (row: string) => void }) {
  const [asked, setAsked] = useState<string | null>(null);
  const born = asked ? props.data.conversations.find((c) => c.local_id === asked) : undefined;
  const { onOpen } = props;

  useEffect(() => {
    if (born) onOpen(born.id);
  }, [born, onOpen]);

  return <Composer data={props.data} project={props.project} onFresh={setAsked} />;
}

function threadScreen(data: Data, conv: Conversation): Screen {
  const project = data.projects.find((p) => p.id === conv.project_id);
  if (conv.kind === "chain" && project) {
    return {
      title: conv.title || "Enchaînement",
      subtitle: (
        <>
          <KindIcon kind="chain" size={12} /> {project.name}
          {!project.live && " · fenêtre fermée sur le PC"}
        </>
      ),
      body: <ChainBody data={data} conv={conv} project={project} />,
      footer: canWrite(data, project.id) ? (
        <ChainComposer data={data} conv={conv} project={project} />
      ) : (
        <ReadOnly />
      ),
    };
  }
  if (conv.kind === "doc") {
    return {
      title: conv.title || "Document",
      subtitle: (
        <>
          <KindIcon kind="doc" size={12} /> {project?.name}
        </>
      ),
      body: <DocBody conv={conv} />,
    };
  }
  return {
    title: conv.title || "Sans titre",
    subtitle: (
      <>
        <span className={`state ${conv.state}`} /> {project?.name} · {STATE_LABEL[conv.state]}
        {conv.archived_at && " · archivée"}
        {canWrite(data, conv.project_id) && <> · <ArchiveToggle conv={conv} /></>}
      </>
    ),
    body: <ThreadBody data={data} conv={conv} />,
    footer: canWrite(data, conv.project_id) ? (
      <Composer data={data} project={conv.project_id} conv={conv} />
    ) : (
      <ReadOnly />
    ),
  };
}

/**
 * Le fil : tes messages et les réponses de l'agent, puis ce qui est en cours,
 * puis ce qu'il attend de toi. Ouvert **en bas**, comme sur le PC — c'est là
 * que se trouve ce qui vient d'arriver.
 */
function ThreadBody({ data, conv }: { data: Data; conv: Conversation }) {
  const asks = data.asks.filter((a) => a.conversation_id === conv.id);
  const items = useThread(conv.id, conv.updated_at);
  const end = useRef<HTMLDivElement>(null);
  const steps = conv.activity ?? [];
  // Répondre à ce que l'agent attend, c'est « décider » : sans ce droit, on
  // voit la question, pas ses boutons.
  const can = canDecide(data, conv.project_id);

  useEffect(() => {
    end.current?.scrollIntoView({ block: "end" });
  }, [conv.id, items?.length, asks.length, steps.length, conv.state]);

  if (!items) return null;

  // Un fil publié par une version qui ne tenait pas encore l'historique : la
  // dernière réponse, faute de mieux.
  const shown: Item[] =
    items.length || !conv.last_reply ? items : [{ k: "agent", t: conv.last_reply }];

  return (
    <div className="thread">
      {shown.length === 0 && (
        <p className="empty">Rien d'écrit dans cette conversation pour l'instant.</p>
      )}

      {shown.map((m, i) =>
        m.k === "user" ? (
          <div key={i} className={m.steering ? "msg user steering" : "msg user"}>
            <div className="bubble">
              {splitLinks(m.t).map((p, j) =>
                p.href ? (
                  <a key={j} href={p.href} target="_blank" rel="noreferrer">
                    {p.text}
                  </a>
                ) : (
                  p.text
                )
              )}
            </div>
            {(m.phone || m.voice || m.steering || m.by) && (
              <div className="msg-meta">
                {m.by && <span className="via">{m.by}</span>}
                {m.phone && <Smartphone size={11} strokeWidth={1.75} />}
                {m.voice && <span className="via">via assistant vocal</span>}
                {m.steering && "glissé en cours de route"}
              </div>
            )}
          </div>
        ) : (
          <div key={i} className="msg agent">
            <Markdown project={conv.project_id}>{m.t}</Markdown>
            {m.img && <Shots img={m.img} />}
          </div>
        )
      )}

      {conv.state === "running" && <Working steps={steps} />}

      {asks.map((a) => {
        const first = a.options[0];
        if (first?.kind === "plan" && first.plan)
          return <PlanAsk key={a.id} ask={a} plan={first.plan} can={can} />;
        if (first?.kind === "push") return <PushAsk key={a.id} ask={a} can={can} />;
        if (!first || first.kind === "ask") return <Question key={a.id} ask={a} can={can} />;
        return <Permission key={a.id} ask={a} can={can} />;
      })}
      <div ref={end} />
    </div>
  );
}

/** Ce que l'agent est en train de faire : ses derniers outils, le dernier en cours. */
function Working({ steps }: { steps: Step[] }) {
  return (
    <section className="working">
      <div className="working-head">
        <span className="spinner" />
        Travail en cours
      </div>
      {steps.map((s, i) => (
        <div key={i} className={s.done ? "working-step done" : "working-step"}>
          {s.done ? <Check size={13} strokeWidth={2} /> : <span className="spinner small" />}
          <span>{s.title}</span>
        </div>
      ))}
    </section>
  );
}

/**
 * Écrire à l'agent, collé en bas de l'écran.
 *
 * Pendant un tour, le message se glisse dedans, entre deux outils, comme
 * depuis le PC. Fermé seulement quand l'agent attend une permission : c'est
 * elle qu'il faut donner d'abord.
 */
function Composer(props: {
  data: Data;
  project: string;
  /** Absent : le message ouvre un nouveau fil sur le poste. */
  conv?: Conversation;
  /** Un nouveau fil vient d'être demandé, sous cet identifiant. */
  onFresh?: (id: string) => void;
}) {
  const { data, project, conv } = props;
  const [text, setText] = useState("");
  const [files, setFiles] = useState<File[]>([]);
  const [picked, setPicked] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const picker = useRef<HTMLInputElement>(null);
  const mine = data.requests.filter((r) =>
    conv
      ? r.conversation_id === conv.id
      : r.conversation_id === null && r.payload.fresh && r.project_id === project
  );
  const inFlight = mine.some((r) => r.status === "pending");
  const failed = mine.filter((r) => r.status === "failed");
  const open = conv ? conv.state !== "waiting" && !inFlight : !inFlight;
  const ready = open && !busy && (text.trim() !== "" || files.length > 0);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!ready) return;
    setBusy(true);
    const fresh = conv ? undefined : freshId();
    const err = await send(project, conv?.id ?? null, text.trim(), files, fresh, picked);
    setError(err);
    if (!err && fresh) props.onFresh?.(fresh);
    if (!err) {
      setText("");
      setFiles([]);
      // Posé avec ce message : c'est désormais ce que le poste publie.
      setPicked({});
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
      <Knobs
        data={data}
        project={project}
        conv={conv}
        picked={picked}
        // Pas pendant un tour : on ne change pas de modèle sous une réponse
        // en train de s'écrire.
        disabled={!open || conv?.state === "running"}
        onPick={setPicked}
      />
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
            !conv
              ? "Que doit faire l'agent ?"
              : conv.state === "running"
                ? "Glisser un message dans le tour…"
                : conv.state === "waiting"
                ? canDecide(data, project)
                  ? "Réponds d'abord à la permission."
                  : "L'agent attend une réponse."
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

/**
 * Le modèle et l'effort du prochain message, comme sous le champ du PC.
 *
 * Les listes viennent du poste, qui les tient de l'agent. Un fil que le poste
 * n'a pas encore ouvert — ou qui n'existe pas encore — n'a pas les siennes :
 * on prend celles d'un autre fil du projet, c'est le même agent, mais sans
 * prétendre savoir ce qui y est en place.
 *
 * Le choix ne part qu'avec le message : rien ne bouge sur le poste tant qu'on
 * n'a pas écrit.
 */
function Knobs(props: {
  data: Data;
  project: string;
  conv?: Conversation;
  picked: Record<string, string>;
  disabled: boolean;
  onPick: (p: Record<string, string>) => void;
}) {
  const { data, project, conv, picked } = props;
  const own = conv?.config?.length ? conv.config : null;
  const base =
    own ??
    data.conversations
      .filter((c) => c.project_id === project && c.config?.length)
      .sort((a, b) => b.updated_at.localeCompare(a.updated_at))[0]?.config;
  if (!base) return null;

  const model = base.find((k) => k.id === "model");
  const effort = base.find((k) => k.id === "effort");
  const current = (k: Knob | undefined) => (own ? k?.currentValue : undefined);
  const chosenModel = picked.model ?? current(model);
  // La liste des efforts dépend du modèle : elle ne vaut que pour celui avec
  // lequel l'agent l'a annoncée.
  const showEffort = !!effort && (!model || chosenModel === model.currentValue);

  const select = (k: Knob, value: string | undefined, onChange: (v: string) => void) => (
    <label className="knob">
      <select
        aria-label={k.name}
        value={value ?? ""}
        disabled={props.disabled}
        onChange={(e) => onChange(e.target.value)}
      >
        {value === undefined && <option value="">{k.name} par défaut</option>}
        {k.options.map((o) => (
          <option key={o.value} value={o.value}>
            {o.name}
          </option>
        ))}
      </select>
      <ChevronDown size={13} strokeWidth={1.75} />
    </label>
  );

  return (
    <div className="knobs">
      {model &&
        select(model, chosenModel, (v) => {
          // Un autre modèle : l'effort choisi pour l'ancien n'a plus de sens.
          const { effort: _, ...rest } = picked;
          props.onPick(v ? { ...rest, model: v } : {});
        })}
      {effort &&
        showEffort &&
        select(effort, picked.effort ?? current(effort), (v) =>
          props.onPick({ ...picked, effort: v })
        )}
    </div>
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

/** À la place des boutons, pour qui voit la question sans pouvoir y répondre. */
function Denied() {
  return <p className="meta">Tu n'as pas le droit d'y répondre.</p>;
}

/** Une permission : l'agent attend, sur le PC, que tu choisisses. */
function Permission({ ask, can }: { ask: Ask; can: boolean }) {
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
      ) : !can ? (
        <Denied />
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

/**
 * Écrire sa propre réponse, sous une question ou un plan. Le champ du bas est
 * fermé tant que l'agent attend : c'est ici qu'on lui répond.
 */
function Answer({ ask, label }: { ask: Ask; label: string }) {
  const [text, setText] = useState("");
  const [error, setError] = useState<string | null>(null);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!text.trim()) return;
    setError(await reply(ask, text.trim()));
  };
  return (
    <form className="ask-free" onSubmit={submit}>
      <textarea
        rows={2}
        placeholder={label}
        value={text}
        onChange={(e) => setText(e.target.value)}
      />
      {text.trim() && (
        <button type="submit" className="opt reject">
          Envoyer
        </button>
      )}
      {error && <p className="error">{error}</p>}
    </form>
  );
}

/** Une question de l'agent : ses options, ou ta réponse à toi. */
function Question({ ask, can }: { ask: Ask; can: boolean }) {
  const [error, setError] = useState<string | null>(null);
  const sent = ask.answer !== null;
  return (
    <section className="card ask">
      <p className="ask-label">L'agent te demande</p>
      <p className="ask-question">{ask.question}</p>
      {sent ? (
        <p className="meta">Réponse envoyée au poste…</p>
      ) : !can ? (
        <Denied />
      ) : (
        <>
          <div className="ask-options">
            {ask.options.map((o, i) => (
              <button
                key={o.id}
                className="opt"
                onClick={async () => setError(await reply(ask, o.label, i))}
              >
                {o.label}
                {o.hint && <span className="opt-hint">{o.hint}</span>}
              </button>
            ))}
          </div>
          <Answer ask={ask} label="…ou écris ta propre réponse" />
        </>
      )}
      {error && <p className="error">{error}</p>}
    </section>
  );
}

/**
 * Le plan que l'agent propose, comme l'encadré du PC (`PlanCard`) : ce qu'il
 * va faire, ce qu'il laisse, et chaque décision avec ses options — la première
 * est sa recommandation. « Valider » envoie tes choix ; écrire corrige.
 */
function PlanAsk({ ask, plan, can }: { ask: Ask; plan: Plan; can: boolean }) {
  const [picked, setPicked] = useState<number[]>(() => plan.choices.map(() => 0));
  const [error, setError] = useState<string | null>(null);
  const sent = ask.answer !== null;

  const validate = async () => {
    const lines = plan.choices.map(
      (c, i) => `- ${c.question} → ${c.options[picked[i]] ?? c.options[0] ?? ""}`
    );
    setError(
      await reply(ask, lines.length ? `Validé.\nChoix :\n${lines.join("\n")}` : "Validé.")
    );
  };

  return (
    <section className="card ask">
      <p className="ask-label">
        <ListChecks size={13} strokeWidth={1.75} /> Plan à valider
      </p>
      <p className="ask-question plan-title">{ask.question}</p>
      <ol className="plan-steps">
        {plan.steps.map((s, i) => (
          <li key={i}>{s}</li>
        ))}
      </ol>
      {plan.skip.length > 0 && (
        <>
          <p className="plan-label">Ce que je ne fais pas</p>
          <ul className="plan-skip">
            {plan.skip.map((s, i) => (
              <li key={i}>{s}</li>
            ))}
          </ul>
        </>
      )}
      {plan.choices.map((c, i) => (
        <div key={i} className="plan-choice">
          <p className="plan-label">{c.question}</p>
          <div className="plan-options">
            {c.options.map((o, j) => (
              <button
                key={j}
                className={picked[i] === j ? "plan-option on" : "plan-option"}
                disabled={sent || !can}
                onClick={() => setPicked((p) => p.map((v, k) => (k === i ? j : v)))}
              >
                {o}
              </button>
            ))}
          </div>
        </div>
      ))}
      {sent ? (
        <p className="meta">Réponse envoyée au poste…</p>
      ) : !can ? (
        <Denied />
      ) : (
        <>
          <div className="ask-options">
            <button className="opt" onClick={() => void validate()}>
              <Check size={14} strokeWidth={2} /> Valider
            </button>
          </div>
          <Answer ask={ask} label="…ou écris ta correction" />
        </>
      )}
      {error && <p className="error">{error}</p>}
    </section>
  );
}

/**
 * Une publication demandée. La relecture et l'envoi vivent sur le PC ; d'ici,
 * on peut la laisser partir **en autonome** — les mêmes vérifications
 * tournent, et rien ne part si elles relèvent quoi que ce soit — ou refuser.
 */
function PushAsk({ ask, can }: { ask: Ask; can: boolean }) {
  const [error, setError] = useState<string | null>(null);
  const sent = ask.answer !== null;
  const why = ask.options[0]?.push?.why;
  const say = async (text: string) => setError(await reply(ask, text));
  return (
    <section className="card ask">
      <p className="ask-label">Publication demandée</p>
      <p className="ask-question">
        {ask.question}
        {why && <> — {why}</>}
      </p>
      {sent ? (
        <p className="meta">Réponse envoyée au poste…</p>
      ) : !can ? (
        <Denied />
      ) : (
        <>
          <div className="ask-options">
            <button
              className="opt"
              onClick={() =>
                void say(
                  "Pas poussé : l'humain répond depuis son téléphone, sans la relecture sous les yeux. Rappelle `push` avec `autonome` à vrai : ça partira si la relecture ne relève rien de bloquant."
                )
              }
            >
              Pousser après relecture auto
            </button>
            <button
              className="opt reject"
              onClick={() => void say("Pas poussé : l'humain a refusé. Rien n'est parti.")}
            >
              Ne pas pousser
            </button>
          </div>
          <Answer ask={ask} label="…ou écris ta réponse" />
        </>
      )}
      {error && <p className="error">{error}</p>}
    </section>
  );
}
