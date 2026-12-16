import { useState, type ReactNode } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Copy, LogIn } from "lucide-react";
import { useT } from "../i18n";
import type { About, Requirement } from "../lib/about";

/**
 * Claude Code et Codex, chacun installé puis connecté — **un seul suffit**.
 *
 * Partagé par l'accueil et « À propos » ; chacun garde le dessin de ses lignes
 * (`line`). Pour se connecter : Codex ouvre sa page de connexion dans le
 * navigateur (par `app-server`), Claude Code se connecte dans un terminal —
 * la commande est là, à copier.
 */
export default function ProviderChecks({
  about,
  line,
  onChange,
}: {
  about: About;
  line: (name: string, req: Requirement) => ReactNode;
  /** Après une connexion : relire l'état. */
  onChange: () => void;
}) {
  const t = useT();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState<string | null>(null);

  const codexLogin = async () => {
    setBusy(true);
    setError(null);
    try {
      await invoke("codex_login");
      onChange();
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  };

  const copy = (command: string) => {
    void navigator.clipboard.writeText(command).then(() => setCopied(command));
  };

  return (
    <>
      {about.providers.map((p) => (
        <div key={p.id}>
          {line(p.name, p.installed)}
          {p.account &&
            line(
              `${p.name} · ${t("about.account")}`,
              p.account.ok && p.plan ? { ...p.account, detail: `${p.account.detail} · ${p.plan}` } : p.account
            )}
          {p.account && !p.account.ok && (
            <p style={{ display: "flex", gap: 8, alignItems: "center", margin: "4px 0 8px" }}>
              {p.id === "codex" ? (
                <button className="btn sm primary" disabled={busy} onClick={() => void codexLogin()}>
                  <LogIn size={13} strokeWidth={1.75} />
                  {t(busy ? "providers.waitingLogin" : "providers.login")}
                </button>
              ) : (
                <>
                  <code>{p.loginCommand}</code>
                  <button className="btn sm" onClick={() => copy(p.loginCommand)}>
                    <Copy size={12} strokeWidth={1.75} />
                    {t(copied === p.loginCommand ? "providers.copied" : "providers.copy")}
                  </button>
                </>
              )}
            </p>
          )}
        </div>
      ))}
      {line("Node", about.node)}
      {error && <p style={{ color: "var(--danger, #c33)" }}>{error}</p>}
    </>
  );
}
