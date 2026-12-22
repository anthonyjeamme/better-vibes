/**
 * **Une session morte ne se redemande pas.**
 *
 * Quand le serveur refuse un jeton de renouvellement — effacé par une
 * déconnexion ailleurs, déjà utilisé, session révoquée —, il ne l'acceptera
 * plus jamais. Le 21 décembre 2026, un Mac a pourtant redemandé le même jeton
 * mort chaque minute pendant dix heures : 400 sur `/auth/v1/token`, sans fin,
 * et l'humain voyait une application bloquée sans savoir pourquoi.
 *
 * Ce garde se place sous le client Supabase (`global.fetch`) :
 *   - il reconnaît un refus définitif, retient le jeton refusé et prévient
 *     (`onDead`) : l'appli se déconnecte proprement et redemande la connexion ;
 *   - un jeton déjà retenu ne repart plus sur le réseau : la réponse de refus
 *     est rendue sur place, quelle que soit la boucle qui le redemande.
 *
 * **Copie** de `src/lib/deadSession.ts` (le téléphone est un autre projet) :
 * c'est l'original qui est exercé par `scripts/try-deadsession.ts`. Changer
 * l'un, c'est changer l'autre.
 */

/** Les refus qui ne se rattrapent pas en réessayant. */
export const DEAD_CODES = new Set([
  "refresh_token_not_found",
  "refresh_token_already_used",
  "session_not_found",
  "session_expired",
]);

export interface DeadStore {
  has(token: string): boolean;
  add(token: string): void;
}

/** Les jetons refusés, gardés dans le stockage du navigateur pour survivre à
 *  un redémarrage. Les vingt derniers suffisent. */
export function localDeadStore(storage: Storage | null, key = "better-vibes.dead-refresh"): DeadStore {
  let mem: string[] = [];
  const read = (): string[] => {
    try {
      const v = JSON.parse(storage?.getItem(key) ?? "[]");
      return Array.isArray(v) ? v.filter((x) => typeof x === "string") : [];
    } catch {
      return mem;
    }
  };
  return {
    has: (t) => read().includes(t),
    add: (t) => {
      const next = [...read().filter((x) => x !== t), t].slice(-20);
      mem = next;
      try {
        storage?.setItem(key, JSON.stringify(next));
      } catch {
        /* stockage indisponible : la mémoire suffit pour cette vie */
      }
    },
  };
}

/** Le jeton de renouvellement d'une demande `grant_type=refresh_token`. */
export function refreshTokenOf(url: string, body: unknown): string | null {
  if (!url.includes("/auth/v1/token") || !url.includes("grant_type=refresh_token")) return null;
  if (typeof body !== "string") return null;
  try {
    const v = JSON.parse(body) as { refresh_token?: unknown };
    return typeof v.refresh_token === "string" && v.refresh_token ? v.refresh_token : null;
  } catch {
    return null;
  }
}

/** Le code d'erreur d'une réponse d'authentification, s'il dit « morte ». */
export function deadCode(status: number, body: unknown): string | null {
  if (status !== 400 && status !== 401 && status !== 403) return null;
  if (!body || typeof body !== "object") return null;
  const code = (body as { error_code?: unknown; code?: unknown }).error_code ?? (body as { code?: unknown }).code;
  return typeof code === "string" && DEAD_CODES.has(code) ? code : null;
}

/** Ce que le serveur aurait répondu : rendu sur place pour un jeton connu mort. */
export function deadResponse(): Response {
  return new Response(
    JSON.stringify({
      code: 400,
      error_code: "refresh_token_not_found",
      msg: "Invalid Refresh Token: Refresh Token Not Found",
    }),
    { status: 400, headers: { "content-type": "application/json" } }
  );
}

export function guardFetch(
  base: typeof fetch,
  store: DeadStore,
  onDead: (code: string) => void
): typeof fetch {
  return async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const token = refreshTokenOf(url, init?.body);
    if (token && store.has(token)) {
      onDead("refresh_token_not_found");
      return deadResponse();
    }
    const res = await base(input, init);
    // `/logout` refusé faute de session, c'est la déconnexion qu'on voulait :
    // le signaler relancerait une déconnexion.
    if (url.includes("/auth/v1/") && !url.includes("/logout") && res.status >= 400 && res.status < 500) {
      const body = await res
        .clone()
        .json()
        .catch(() => null);
      const code = deadCode(res.status, body);
      if (code) {
        if (token) store.add(token);
        onDead(code);
      }
    }
    return res;
  };
}
