import { useCallback, useEffect, useState, type KeyboardEvent } from "react";
import { invoke } from "@tauri-apps/api/core";
import { LogIn } from "lucide-react";
import Modal from "./Modal";
import Avatar from "./Avatar";
import CopyButton from "./CopyButton";
import getClassName from "../lib/classname";
import { useT } from "../i18n";
import { NAME, prefs, usePrefs } from "../store/prefs";
import {
  ANON_KEY,
  MACHINE_NAME,
  PROJECTS,
  SERVER_URL,
  URL_KEY,
  enabledProjects,
  remote,
  useRemote,
} from "../store/remote";
import { ipc } from "../ipc";
import { startBridge } from "../store/bridge";
import { senders, type Sender } from "../store/inbox";
import { slackLinks, type SlackLink } from "../store/slack";
import { orgs, startOrgSend, useOrgs, type Org } from "../store/orgs";
import type { Project } from "../types";
import styles from "./Account.module.scss";

const cn = getClassName(styles);

/**
 * Le compte, dans la barre de titre : « Se connecter », ou toi une fois
 * dedans.
 *
 * Dans la barre plutôt que dans les préférences : c'est ce qui dira, le jour où
 * le téléphone parlera à ce poste, si le pont est ouvert. Un état qu'on doit
 * aller chercher dans un menu est un état qu'on ne voit pas.
 */
export default function Account() {
  const t = useT();
  const p = usePrefs();
  const r = useRemote();
  const [open, setOpen] = useState(false);

  // Le battement de présence part d'ici : ce bouton est dans chaque fenêtre
  // principale, et une seule d'entre elles le portera. Voir `remote.start`.
  useEffect(() => {
    remote.start();
    startBridge();
    startOrgSend();
  }, []);

  // Ce que les membres de mes organisations voient de moi, et les invitations
  // faites à mon adresse. À la connexion, et quand le nom change.
  useEffect(() => {
    if (r.email) void orgs.announce();
  }, [r.email, p[NAME]]);

  // Le bouton attend que la session gardée soit relue : « Se connecter » le
  // temps d'un éclair, puis ton nom, se lirait comme une déconnexion. La
  // fenêtre, elle, reste : changer de serveur refait le client, et donc
  // repasse par cette attente pendant qu'on se connecte.
  const waiting = !r.ready;

  return (
    <>
      {waiting ? null : r.email ? (
        <button {...cn("Account", "in")} onClick={() => setOpen(true)} title={r.email}>
          <Avatar size={20} />
          <span {...cn("who")}>{p[NAME] || r.email}</span>
        </button>
      ) : (
        <button {...cn("Account")} onClick={() => setOpen(true)}>
          <LogIn size={13} strokeWidth={1.75} />
          {t("remote.signIn")}
        </button>
      )}
      {open && <AccountModal onClose={() => setOpen(false)} />}
    </>
  );
}

function AccountModal({ onClose }: { onClose: () => void }) {
  const t = useT();
  const p = usePrefs();
  const r = useRemote();
  const [url, setUrl] = useState(p[URL_KEY] ?? "");
  const [key, setKey] = useState(p[ANON_KEY] ?? "");
  /** Ouvert d'emblée seulement si un autre serveur est déjà désigné : sinon,
   *  personne n'a à savoir qu'il y en a un. */
  const [server, setServer] = useState(Boolean(p[URL_KEY]));
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const signIn = async () => {
    if (busy || !email.trim() || !password) return;
    setBusy(true);
    setError(null);
    try {
      // Les préférences d'abord : c'est d'elles que le client est tiré. Vide,
      // on revient au serveur Better Vibes.
      prefs.write(URL_KEY, url.trim());
      prefs.write(ANON_KEY, key.trim());
      await remote.signIn(email, password);
      setPassword("");
      onClose();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const enter = (e: KeyboardEvent) => {
    if (e.key === "Enter") void signIn();
  };

  if (r.email) {
    return (
      <Modal title={t("remote.title")} onClose={onClose}>
        <div {...cn("body")}>
          <div {...cn("me")}>
            <Avatar size={32} />
            <div>
              <div {...cn("meName")}>{p[NAME] || r.email}</div>
              <div {...cn("meMail")}>{r.email}</div>
            </div>
          </div>

          <Machine />
          <RemoteProjects />
          <Senders />
          <Slack />
          <Orgs />

          <button
            {...cn(":btn", ":sm")}
            onClick={() => void remote.signOut().then(onClose)}
          >
            {t("remote.signOut")}
          </button>
        </div>
      </Modal>
    );
  }

  return (
    <Modal title={t("remote.title")} onClose={onClose}>
      <div {...cn("body")}>
        <div {...cn("field")}>
          <input
            type="email"
            autoFocus
            spellCheck={false}
            placeholder={t("remote.email")}
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            onKeyDown={enter}
          />
        </div>
        <div {...cn("field")}>
          <input
            type="password"
            placeholder={t("remote.password")}
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            onKeyDown={enter}
          />
        </div>

        {/* Un autre serveur que le nôtre : l'équipe qui tient sa propre base.
            Replié, parce que c'est l'exception — et laissé vide, on revient
            au serveur Better Vibes. */}
        {server ? (
          <>
            <label {...cn("label")}>{t("remote.server")}</label>
            <div {...cn("field")}>
              <input
                spellCheck={false}
                autoComplete="off"
                placeholder={SERVER_URL}
                value={url}
                onChange={(e) => setUrl(e.target.value)}
                onKeyDown={enter}
              />
            </div>
            <div {...cn("field")}>
              <input
                spellCheck={false}
                autoComplete="off"
                placeholder={t("remote.serverKey")}
                value={key}
                onChange={(e) => setKey(e.target.value)}
                onKeyDown={enter}
              />
            </div>
          </>
        ) : (
          <button {...cn("other")} onClick={() => setServer(true)}>
            {t("remote.otherServer")}
          </button>
        )}

        <button
          {...cn(":btn", ":sm", ":primary")}
          disabled={busy || !email.trim() || !password}
          onClick={() => void signIn()}
        >
          {busy ? "…" : t("remote.signIn")}
        </button>

        {error && <p {...cn("error")}>{error}</p>}
      </div>
    </Modal>
  );
}

/** Le nom sous lequel ce poste apparaît sur le téléphone. */
function Machine() {
  const t = useT();
  const p = usePrefs();
  const [host, setHost] = useState("");

  useEffect(() => {
    void invoke<string>("host_name").then(setHost).catch(() => {});
  }, []);

  return (
    <>
      <label {...cn("label")}>{t("remote.machine")}</label>
      <div {...cn("field")}>
        <input
          spellCheck={false}
          autoComplete="off"
          placeholder={host || "PC"}
          value={p[MACHINE_NAME] ?? ""}
          onChange={(e) => remote.rename(e.target.value)}
          // Annoncé en quittant le champ, pas à chaque lettre.
          onBlur={() => void remote.sync()}
        />
      </div>
    </>
  );
}

/** Les projets que le téléphone peut voir. Aucun par défaut. */
function RemoteProjects() {
  const t = useT();
  const p = usePrefs();
  const [projects, setProjects] = useState<Project[] | null>(null);
  const on = enabledProjects(p[PROJECTS]);

  useEffect(() => {
    void ipc.listProjects().then(setProjects).catch(() => setProjects([]));
  }, []);

  return (
    <>
      <label {...cn("label")}>{t("remote.projects")}</label>
      <div {...cn("projects")}>
        {(projects ?? [])
          .filter((x) => !x.missing)
          .map((x) => (
            <label key={x.id} {...cn("project")}>
              <input
                type="checkbox"
                checked={on.includes(x.id)}
                onChange={(e) => remote.toggle(x.id, e.target.checked)}
              />
              {x.name}
            </label>
          ))}
      </div>
    </>
  );
}

/**
 * Qui peut écrire dans l'inbox de chaque projet accessible : une URL de
 * webhook par expéditeur. Seulement pour les projets cochés au-dessus — la
 * fonction refuse les autres.
 */
function Senders() {
  const t = useT();
  const p = usePrefs();
  const on = enabledProjects(p[PROJECTS]);
  const [projects, setProjects] = useState<Project[]>([]);

  useEffect(() => {
    void ipc.listProjects().then(setProjects).catch(() => {});
  }, []);

  const shown = projects.filter((x) => !x.missing && on.includes(x.id));
  if (!shown.length) return null;

  return (
    <>
      <label {...cn("label")}>{t("inbox.senders")}</label>
      <p {...cn("hint")}>{t("inbox.sendersHint")}</p>
      {shown.map((x) => (
        <ProjectSenders key={x.id} project={x} />
      ))}
    </>
  );
}

function ProjectSenders({ project }: { project: Project }) {
  const t = useT();
  const [list, setList] = useState<Sender[]>([]);
  const [name, setName] = useState("");
  /** L'URL qu'on vient de créer : montrée une fois, la base n'en garde que
   *  l'empreinte. */
  const [url, setUrl] = useState("");
  const [error, setError] = useState<string | null>(null);

  const reload = useCallback(() => {
    void senders.list(project.id).then(setList);
  }, [project.id]);
  useEffect(reload, [reload]);

  const fail = (e: unknown) => setError(e instanceof Error ? e.message : String(e));

  const add = async () => {
    if (!name.trim()) return;
    setError(null);
    try {
      setUrl(await senders.add(project.id, name));
      setName("");
      reload();
    } catch (e) {
      fail(e);
    }
  };

  return (
    <div {...cn("senders")}>
      <div {...cn("sendersOf")}>{project.name}</div>
      {list.map((s) => (
        <div key={s.id} {...cn("sender")}>
          <span>{s.name}</span>
          <button
            {...cn(":btn", ":sm")}
            onClick={() => void senders.revoke(s.id).then(reload, fail)}
          >
            {t("inbox.revoke")}
          </button>
        </div>
      ))}
      <div {...cn("field")}>
        <input
          spellCheck={false}
          autoComplete="off"
          placeholder={t("inbox.senderName")}
          value={name}
          onChange={(e) => setName(e.target.value)}
          onKeyDown={(e) => e.key === "Enter" && void add()}
        />
        <button {...cn(":btn", ":sm")} disabled={!name.trim()} onClick={() => void add()}>
          {t("inbox.addSender")}
        </button>
      </div>
      {url && (
        <div {...cn("url")}>
          <span>{t("inbox.urlOnce")}</span>
          <div {...cn("urlLine")}>
            <code>{url}</code>
            <CopyButton text={url} />
          </div>
        </div>
      )}
      {error && <p {...cn("error")}>{error}</p>}
    </div>
  );
}

/**
 * Slack : un message dans le canal d'une app Slack ouvre une conversation sur
 * ce projet, et la réponse de l'agent revient dans le fil du message. Les deux
 * clés de l'app d'abord — Slack vérifie l'URL dès qu'on la colle, et c'est le
 * signing secret qui permet de lui répondre.
 */
function Slack() {
  const t = useT();
  const p = usePrefs();
  const on = enabledProjects(p[PROJECTS]);
  const [projects, setProjects] = useState<Project[]>([]);

  useEffect(() => {
    void ipc.listProjects().then(setProjects).catch(() => {});
  }, []);

  const shown = projects.filter((x) => !x.missing && on.includes(x.id));
  if (!shown.length) return null;

  return (
    <>
      <label {...cn("label")}>{t("slack.title")}</label>
      <p {...cn("hint")}>{t("slack.hint")}</p>
      {shown.map((x) => (
        <ProjectSlack key={x.id} project={x} />
      ))}
    </>
  );
}

function ProjectSlack({ project }: { project: Project }) {
  const t = useT();
  const [link, setLink] = useState<SlackLink | null>(null);
  const [secret, setSecret] = useState("");
  const [token, setToken] = useState("");
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    void slackLinks.get(project.id).then(setLink);
  }, [project.id]);

  const attempt = async (go: () => Promise<void>) => {
    setError(null);
    try {
      await go();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  const ready = !!secret.trim() && token.trim().startsWith("xoxb-");
  const add = () =>
    attempt(async () => {
      setLink(await slackLinks.set(project.id, secret, token));
      setSecret("");
      setToken("");
    });

  return (
    <div {...cn("senders")}>
      <div {...cn("sendersOf")}>{project.name}</div>
      {link ? (
        <>
          <div {...cn("url")}>
            <span>{t("slack.urlHint")}</span>
            <div {...cn("urlLine")}>
              <code>{slackLinks.url(link.id)}</code>
              <CopyButton text={slackLinks.url(link.id)} />
            </div>
          </div>
          <div {...cn("sender")}>
            <span>{t("slack.linked")}</span>
            <button
              {...cn(":btn", ":sm")}
              onClick={() =>
                void attempt(async () => {
                  await slackLinks.remove(project.id, link.id);
                  setLink(null);
                })
              }
            >
              {t("slack.remove")}
            </button>
          </div>
        </>
      ) : (
        <>
          <div {...cn("field")}>
            <input
              type="password"
              spellCheck={false}
              autoComplete="off"
              placeholder={t("slack.secret")}
              value={secret}
              onChange={(e) => setSecret(e.target.value)}
            />
          </div>
          <div {...cn("field")}>
            <input
              type="password"
              spellCheck={false}
              autoComplete="off"
              placeholder={t("slack.token")}
              value={token}
              onChange={(e) => setToken(e.target.value)}
              onKeyDown={(e) => e.key === "Enter" && ready && void add()}
            />
            <button {...cn(":btn", ":sm")} disabled={!ready} onClick={() => void add()}>
              {t("slack.add")}
            </button>
          </div>
        </>
      )}
      {error && <p {...cn("error")}>{error}</p>}
    </div>
  );
}

/**
 * Les organisations : qui en fait partie, et de quoi en ajouter. Le
 * propriétaire invite par email ; la personne n'a qu'à se connecter avec cette
 * adresse.
 */
function Orgs() {
  const t = useT();
  const { orgs: list, reload } = useOrgs();
  const [name, setName] = useState("");
  const [error, setError] = useState<string | null>(null);

  const attempt = async (go: () => Promise<void>) => {
    setError(null);
    try {
      await go();
      reload();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  if (list === null) return null;

  return (
    <>
      <label {...cn("label")}>{t("orgs.title")}</label>
      <p {...cn("hint")}>{t("orgs.hint")}</p>
      {list.map((o) => (
        <OrgBlock key={o.id} org={o} onChange={reload} onError={setError} />
      ))}
      <div {...cn("field", "orgNew")}>
        <input
          spellCheck={false}
          autoComplete="off"
          placeholder={t("orgs.newName")}
          value={name}
          onChange={(e) => setName(e.target.value)}
          onKeyDown={(e) =>
            e.key === "Enter" && name.trim() && void attempt(() => orgs.create(name)).then(() => setName(""))
          }
        />
        <button
          {...cn(":btn", ":sm")}
          disabled={!name.trim()}
          onClick={() => void attempt(() => orgs.create(name)).then(() => setName(""))}
        >
          {t("orgs.create")}
        </button>
      </div>
      {error && <p {...cn("error")}>{error}</p>}
    </>
  );
}

function OrgBlock({
  org,
  onChange,
  onError,
}: {
  org: Org;
  onChange: () => void;
  onError: (e: string | null) => void;
}) {
  const t = useT();
  const r = useRemote();
  const [email, setEmail] = useState("");
  const owner = org.role === "owner";
  const mine = (r.email ?? "").toLowerCase();

  const attempt = async (go: () => Promise<void>) => {
    onError(null);
    try {
      await go();
      onChange();
    } catch (e) {
      onError(e instanceof Error ? e.message : String(e));
    }
  };

  const invite = () =>
    void attempt(() => orgs.invite(org.id, email)).then(() => setEmail(""));

  return (
    <div {...cn("senders")}>
      <div {...cn("sendersOf")}>{org.name}</div>
      {org.members.map((m) => {
        const self = m.email === mine;
        return (
          <div key={m.email} {...cn("sender")}>
            <span>
              {m.name || m.email}
              {m.name && <span {...cn("muted")}> · {m.email}</span>}
              {!m.user_id && <span {...cn("muted")}> · {t("orgs.invited")}</span>}
              {m.role === "owner" && <span {...cn("muted")}> · {t("orgs.owner")}</span>}
            </span>
            {(self ? !owner : owner) && (
              <button
                {...cn(":btn", ":sm")}
                onClick={() => void attempt(() => orgs.remove(org.id, m.email))}
              >
                {t(self ? "orgs.leave" : "orgs.remove")}
              </button>
            )}
          </div>
        );
      })}
      {owner && (
        <div {...cn("field")}>
          <input
            type="email"
            spellCheck={false}
            autoComplete="off"
            placeholder={t("orgs.inviteEmail")}
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            onKeyDown={(e) => e.key === "Enter" && email.trim() && invite()}
          />
          <button {...cn(":btn", ":sm")} disabled={!email.trim()} onClick={invite}>
            {t("orgs.invite")}
          </button>
        </div>
      )}
    </div>
  );
}
