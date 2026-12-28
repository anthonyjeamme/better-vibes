import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { errorText } from "../agentIpc";
import { useT } from "../i18n";
import getClassName from "../lib/classname";
import { VAULT_CHANGED } from "../store/identities";
import styles from "./Vault.module.scss";

const cn = getClassName(styles);

/** Miroir de `vault.rs`. Ni identifiant ni mot de passe : ils ne remontent jamais. */
interface Entry {
  id: string;
  name: string;
  url: string;
  note: string;
}

const EMPTY: Entry = { id: "", name: "", url: "", note: "" };

/**
 * Les comptes du projet, avec lesquels Better Vibes se connecte à la place de
 * l'agent. Chacun porte la consigne que l'agent relit à chaque usage.
 */
export default function Vault({ projectId }: { projectId: string }) {
  const t = useT();
  const [list, setList] = useState<Entry[]>([]);
  /** La fiche ouverte. `id` vide : une nouvelle. */
  const [edit, setEdit] = useState<Entry | null>(null);
  const [login, setLogin] = useState("");
  const [password, setPassword] = useState("");
  const [asking, setAsking] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    void invoke<Entry[]>("vault_list", { projectId })
      .then(setList)
      .catch((e) => setError(errorText(e)));
  }, [projectId]);

  const start = (e: Entry | null) => {
    setEdit(e);
    setLogin("");
    setPassword("");
    setAsking("");
    setError("");
  };

  const run = async (cmd: string, args: Record<string, unknown>) => {
    setBusy(true);
    setError("");
    try {
      setList(await invoke<Entry[]>(cmd, { projectId, ...args }));
      // Une identité liée à ce compte montre son nom, et s'il a été refusé.
      window.dispatchEvent(new Event(VAULT_CHANGED));
      start(null);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  const known = !!edit?.id;
  const complete = !!edit && !!edit.name.trim() && !!edit.url.trim() && (known || (!!login.trim() && !!password));

  return (
    <div {...cn("Vault")}>
      {list.map((e) =>
        edit?.id === e.id ? null : (
          <div key={e.id} {...cn("entry")}>
            <div {...cn("what")}>
              <b>{e.name}</b>
              <span {...cn("url")}>{e.url}</span>
              {e.note && <p>{e.note}</p>}
            </div>
            <button {...cn("link")} onClick={() => start(e)}>
              {t("vault.edit")}
            </button>
            <button
              {...cn("link", { danger: asking === e.id })}
              disabled={busy}
              onClick={() => (asking === e.id ? void run("vault_delete", { id: e.id }) : setAsking(e.id))}
            >
              {t(asking === e.id ? "vault.confirm" : "common.remove")}
            </button>
          </div>
        )
      )}

      {edit ? (
        <form
          {...cn("form")}
          autoComplete="off"
          onSubmit={(e) => {
            e.preventDefault();
            if (complete && !busy) void run("vault_save", { entry: edit, login, password });
          }}
        >
          <label>
            {t("vault.name")}
            <input
              autoFocus
              spellCheck={false}
              placeholder={t("vault.nameExample")}
              value={edit.name}
              onChange={(e) => setEdit({ ...edit, name: e.target.value })}
            />
          </label>
          <label>
            {t("vault.url")}
            <input
              spellCheck={false}
              placeholder="https://app.exemple.fr/login"
              value={edit.url}
              onChange={(e) => setEdit({ ...edit, url: e.target.value })}
            />
          </label>
          <label>
            {t("vault.login")}
            <input
              spellCheck={false}
              autoComplete="off"
              placeholder={known ? t("vault.unchanged") : ""}
              value={login}
              onChange={(e) => setLogin(e.target.value)}
            />
          </label>
          <label>
            {t("vault.password")}
            <input
              type="password"
              autoComplete="new-password"
              placeholder={known ? t("vault.unchanged") : ""}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
            />
          </label>
          <label>
            {t("vault.note")}
            <textarea
              rows={3}
              placeholder={t("vault.noteExample")}
              value={edit.note}
              onChange={(e) => setEdit({ ...edit, note: e.target.value })}
            />
          </label>
          <div {...cn("actions")}>
            <button type="submit" {...cn(":btn", ":sm", ":primary")} disabled={!complete || busy}>
              {busy ? "…" : t("vault.save")}
            </button>
            <button type="button" {...cn(":btn", ":sm", ":ghost")} onClick={() => start(null)}>
              {t("common.cancel")}
            </button>
          </div>
        </form>
      ) : (
        <button {...cn(":btn", ":sm")} onClick={() => start(EMPTY)}>
          {t("vault.add")}
        </button>
      )}
      {error && <p {...cn("error")}>{error}</p>}
    </div>
  );
}
