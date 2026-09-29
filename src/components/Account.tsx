import { useEffect, useState, type KeyboardEvent } from "react";
import { invoke } from "@tauri-apps/api/core";
import { LogIn } from "lucide-react";
import Modal from "./Modal";
import Avatar from "./Avatar";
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
  }, []);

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
