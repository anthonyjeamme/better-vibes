import { useEffect, useState } from "react";
import { supabase } from "./supabase";

/**
 * « Autoriser Claude » — la page où l'on accepte qu'un connecteur agisse avec
 * son compte Better Vibes.
 *
 * Supabase Auth y renvoie quand l'app Claude branche le connecteur vocal
 * (`supabase/functions/voice`), avec `?authorization_id=…`. On y arrive
 * connecté : sinon `App` montre d'abord la connexion, sur la même adresse,
 * et on revient ici une fois la session ouverte.
 *
 * Réglé côté Supabase : Authentication › OAuth Server, chemin d'autorisation
 * `/oauth/consent`, relatif au Site URL (voir `docs/vocal.md`).
 */
export const isConsent = () => location.pathname === "/oauth/consent";

type View =
  | { k: "loading" }
  | { k: "ask"; id: string; client: string; email: string }
  | { k: "leaving" }
  | { k: "error"; text: string };

export default function Consent() {
  const [view, setView] = useState<View>({ k: "loading" });
  const id = new URLSearchParams(location.search).get("authorization_id") ?? "";

  useEffect(() => {
    if (!id) {
      setView({ k: "error", text: "Lien incomplet : il manque la demande d'autorisation." });
      return;
    }
    void supabase.auth.oauth.getAuthorizationDetails(id).then(({ data, error }) => {
      if (error?.name === "AuthSessionMissingError") {
        // L'app se croyait connectée mais le client n'a plus de session
        // utilisable : on la ferme localement, `App` remontre la connexion sur
        // cette même adresse, et on revient ici une fois reconnecté.
        void supabase.auth.signOut({ scope: "local" });
      } else if (error || !data) {
        setView({ k: "error", text: error?.message ?? "Demande introuvable." });
      } else if ("authorization_id" in data) {
        setView({
          k: "ask",
          id: data.authorization_id,
          client: data.client.name || "Un connecteur",
          email: data.user.email,
        });
      } else {
        // Déjà autorisé : on repart tout de suite.
        setView({ k: "leaving" });
        location.href = data.redirect_url;
      }
    });
  }, [id]);

  const decide = async (yes: boolean) => {
    if (view.k !== "ask") return;
    setView({ k: "leaving" });
    const o = supabase.auth.oauth;
    const { data, error } = yes
      ? await o.approveAuthorization(view.id, { skipBrowserRedirect: true })
      : await o.denyAuthorization(view.id, { skipBrowserRedirect: true });
    if (error || !data) setView({ k: "error", text: error?.message ?? "Refusé par le serveur." });
    else location.href = data.redirect_url;
  };

  return (
    <div className="signin">
      <img className="logo" src="/icon-256.png" alt="" />
      <h1>Better Vibes</h1>
      {view.k === "loading" && <p className="consent">…</p>}
      {view.k === "leaving" && <p className="consent">Retour à l'application…</p>}
      {view.k === "error" && <p className="error">{view.text}</p>}
      {view.k === "ask" && (
        <>
          <p className="consent">
            <b>{view.client}</b> veut agir avec ton compte <b>{view.email}</b> : voir tes
            projets et tes conversations, y envoyer des demandes, ajouter des notes.
          </p>
          <button type="button" onClick={() => void decide(true)}>
            Autoriser
          </button>
          <button type="button" className="secondary" onClick={() => void decide(false)}>
            Refuser
          </button>
        </>
      )}
    </div>
  );
}
