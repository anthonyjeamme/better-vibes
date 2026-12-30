import { useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { errorText } from "../agentIpc";
import { useT } from "../i18n";
import getClassName from "../lib/classname";
import { CAN_ADD, HUES, identities, identityName, useIdentities, type Identity } from "../store/identities";
import IdentityMark from "./IdentityMark";
import styles from "./Identities.module.scss";

const cn = getClassName(styles);

/**
 * A new identity, or an existing one (`identity`).
 *
 * The same form in the project's settings and in the browser itself: you want a
 * second account when you are in front of the site, not in a settings screen.
 */
export function IdentityForm({
  projectId,
  identity,
  onDone,
}: {
  projectId: string;
  identity?: Identity;
  /** The saved identity, or nothing when they gave up. */
  onDone: (saved?: Identity) => void;
}) {
  const t = useT();
  const { list, accounts } = useIdentities(projectId);
  const [name, setName] = useState(identity?.name ?? "");
  // The first hue nobody has yet: two identities must not look alike.
  const [accent, setAccent] = useState(
    () => identity?.accent ?? HUES.find((h) => !list.some((i) => i.accent === h)) ?? HUES[0]
  );
  const [account, setAccount] = useState(identity?.account ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  // The default one may stay unnamed.
  const complete = !!name.trim() || identity?.id === "";

  const save = async () => {
    setBusy(true);
    setError("");
    try {
      const known = new Set(list.map((i) => i.id));
      const next = await identities.save(projectId, { id: identity?.id ?? "", name, accent, account }, !identity);
      onDone(next.find((i) => (identity ? i.id === identity.id : !known.has(i.id))));
    } catch (e) {
      setError(errorText(e));
      setBusy(false);
    }
  };

  return (
    <form
      {...cn("form")}
      autoComplete="off"
      onSubmit={(e) => {
        e.preventDefault();
        if (complete && !busy) void save();
      }}
      onKeyDown={(e) => {
        if (e.key === "Escape") {
          e.stopPropagation();
          onDone();
        }
      }}
    >
      <label>
        {t("identity.name")}
        <input
          autoFocus
          spellCheck={false}
          placeholder={identity?.id === "" ? t("identity.default") : t("identity.nameExample")}
          value={name}
          onChange={(e) => setName(e.target.value)}
        />
      </label>
      <div {...cn("hues")} role="radiogroup" aria-label={t("identity.color")}>
        {HUES.map((h) => (
          <button
            key={h}
            type="button"
            role="radio"
            aria-checked={accent === h}
            aria-label={`${t("identity.color")} ${h + 1}`}
            data-accent={h}
            {...cn("hue", { on: accent === h })}
            onClick={() => setAccent(h)}
          />
        ))}
      </div>
      <label>
        {t("identity.account")}
        <select value={accounts.some((a) => a.id === account) ? account : ""} onChange={(e) => setAccount(e.target.value)}>
          <option value="">{t("identity.noAccount")}</option>
          {accounts.map((a) => (
            <option key={a.id} value={a.id}>
              {a.name}
            </option>
          ))}
        </select>
      </label>
      <div {...cn("actions")}>
        <button type="submit" {...cn(":btn", ":sm", ":primary")} disabled={!complete || busy}>
          {busy ? "…" : t(identity ? "vault.save" : "identity.create")}
        </button>
        <button type="button" {...cn(":btn", ":sm", ":ghost")} onClick={() => onDone()}>
          {t("common.cancel")}
        </button>
      </div>
      {error && <p {...cn("error")}>{error}</p>}
    </form>
  );
}

/** The project's identities, in its settings. */
export default function Identities({ projectId }: { projectId: string }) {
  const t = useT();
  const { list, accounts } = useIdentities(projectId);
  /** The open form: an identity's id, or `"new"`. */
  const [edit, setEdit] = useState<string | null>(null);
  /** What a second click will do: both sign out for good. */
  const [asking, setAsking] = useState("");
  const [busy, setBusy] = useState("");
  const [done, setDone] = useState("");
  const [error, setError] = useState("");

  const twice = async (key: string, run: () => Promise<unknown>, said = "") => {
    setDone("");
    setError("");
    if (asking !== key) return setAsking(key);
    setAsking("");
    setBusy(key);
    try {
      await run();
      setDone(said);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy("");
    }
  };

  return (
    <div {...cn("Identities")}>
      {list.map((i) => {
        if (edit === i.id) return <IdentityForm key={i.id} projectId={projectId} identity={i} onDone={() => setEdit(null)} />;
        const account = accounts.find((a) => a.id === i.account);
        const clear = `clear:${i.id}`;
        const gone = `delete:${i.id}`;
        return (
          <div key={i.id} {...cn("entry")}>
            <div {...cn("what")}>
              <IdentityMark identity={i} />
              {i.temp && <span>{t("identity.temp")}</span>}
              {account && !i.temp && !i.paused && <span>{t("identity.linked", { name: account.name })}</span>}
              {account && i.paused && <span {...cn("error")}>{t("identity.paused", { name: account.name })}</span>}
            </div>
            {!i.temp && (
              <button {...cn("link")} onClick={() => setEdit(i.id)}>
                {t("vault.edit")}
              </button>
            )}
            {!i.temp && <button
              {...cn("link", { danger: asking === clear })}
              disabled={!!busy}
              onClick={() =>
                void twice(
                  clear,
                  () => invoke("browser_clear", { projectId, identity: i.id }),
                  t("browserData.done", { name: identityName(i) })
                )
              }
            >
              {t(busy === clear ? "browserData.busy" : asking === clear ? "browserData.confirm" : "browserData.clear")}
            </button>}
            {i.id && (
              <button
                {...cn("link", { danger: asking === gone })}
                disabled={!!busy}
                onClick={() => void twice(gone, () => identities.remove(projectId, i.id))}
              >
                {t(busy === gone ? "browserData.busy" : asking === gone ? "identity.confirm" : "identity.delete")}
              </button>
            )}
          </div>
        );
      })}
      {edit === "new" ? (
        <IdentityForm projectId={projectId} onDone={() => setEdit(null)} />
      ) : (
        CAN_ADD && (
          <button {...cn(":btn", ":sm")} onClick={() => setEdit("new")}>
            {t("identity.add")}
          </button>
        )
      )}
      {done && <p {...cn("done")}>{done}</p>}
      {error && <p {...cn("error")}>{error}</p>}
    </div>
  );
}
