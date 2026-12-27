// Le connecteur vocal : l'app Claude (en vocal, au téléphone) parle à
// better-vibes comme le fait l'app mobile.
//
// Un serveur MCP (Streamable HTTP, sans état : une requête JSON, une réponse
// JSON). Il lit les projets et les conversations que les postes publient
// (`schema.sql`), et dépose dans `requests` ce que le poste exécutera — le même
// chemin que le téléphone : rien de neuf côté poste (`bridge.ts`, `handle`).
//
// Qui appelle : l'app Claude, avec un jeton OAuth délivré par le serveur
// OAuth 2.1 de Supabase Auth, au nom de l'humain qui a dit « Autoriser » sur la
// page `/oauth/consent` de l'app mobile. Sans jeton, on répond 401 avec
// l'adresse de nos métadonnées : c'est ce qui lance la connexion.
//
// Déployé sans vérification de JWT par la passerelle — la découverte arrive
// sans jeton, et c'est nous qui vérifions :
//
//   supabase functions deploy voice --no-verify-jwt
//
// Peu d'outils (quatorze), exprès : en vocal, l'app Claude n'en montre qu'une partie
// quand un connecteur en a beaucoup. Et chaque appel rend la main vite : elle
// abandonne un outil au bout d'une trentaine de secondes.
//
// Voir `docs/vocal.md`.

import { createClient, type SupabaseClient } from "jsr:@supabase/supabase-js@2";
import { relay } from "./relay.ts";
import { verdict } from "./pending.ts";
import { absolute, forTarget, matchModel, providerOf, type Knob } from "./models.ts";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
/** Sert seulement à vérifier le jeton : rien ne se lit ni ne s'écrit avec. */
const admin = createClient(SUPABASE_URL, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, {
  auth: { persistSession: false },
});

/**
 * La base, **vue par celui qui parle**. Chaque appel porte son jeton : ce sont
 * les règles de `supabase/access.sql` qui disent ce qu'il voit et ce qu'il peut
 * déposer, les mêmes que pour l'app mobile. Rien ici ne filtre par compte — un
 * filtre oublié ne peut donc rien ouvrir.
 */
type Db = SupabaseClient;
const dbFor = (token: string): Db =>
  createClient(SUPABASE_URL, Deno.env.get("SUPABASE_ANON_KEY")!, {
    auth: { persistSession: false, autoRefreshToken: false },
    global: { headers: { Authorization: `Bearer ${token}` } },
  });

/** Un refus des règles d'accès, dit pour être entendu. */
function refusal(e: { code?: string; message: string }, what: string) {
  return e.code === "42501" || /row-level security/i.test(e.message)
    ? new Error(
        `Tu n'as pas le droit de ${what} dans ce projet : rien n'est parti. C'est un admin de l'organisation qui donne ce droit.`
      )
    : new Error(e.message);
}

/** Mon niveau sur un projet : 1 lire, 2 écrire, 3 décider, 4 c'est ma machine. */
async function levelOf(user: Db, project: string) {
  const r = await user.rpc("my_level", { p: project });
  return r.error ? 0 : (r.data as number);
}

/** L'adresse publique du connecteur : celle qu'on colle dans l'app Claude. */
const RESOURCE = `${SUPABASE_URL}/functions/v1/voice`;
const METADATA = `${RESOURCE}/.well-known/oauth-protected-resource`;
const ISSUER = `${SUPABASE_URL}/auth/v1`;

const VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];

/** Un poste qui n'a pas battu depuis ça est fermé (il bat chaque minute). */
const ALIVE_MS = 3 * 60_000;
/** Ce qu'on attend qu'un poste prenne une demande avant de rendre la main. */
const WAIT_MS = 10_000;

/** D'où vient ce qu'on dépose : le poste en fait un badge pour l'humain et
 *  une ligne pour l'agent (`bridge.ts`, `VOICE_NOTE`) — rien dans le texte. */
const SOURCE = "voice";

const CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-headers":
    "authorization, content-type, mcp-protocol-version, mcp-session-id",
  "access-control-expose-headers": "www-authenticate, mcp-session-id",
};

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", ...CORS, ...headers },
  });

// ─── Ce que Claude lit ───────────────────────────────────────────────────────

const INSTRUCTIONS = `Better Vibes fait travailler des agents de code sur les PC de l'humain, un fil (une « conversation ») par sujet, rangés par projet. Tu es son relais à la voix : il te dit quoi faire, tu le déposes dans la bonne conversation.

- Avant d'envoyer, regarde les conversations (voir_conversations) et choisis celle qui parle du même sujet. Dis-lui à voix haute où tu envoies (« je mets ça dans la conversation sur le login ») avant d'appeler envoyer. Si deux conversations conviennent, ou aucune, demande-lui : une nouvelle, ou laquelle.
- Le texte envoyé est lu par un agent de code qui n'a pas entendu votre échange : reformule en une demande claire et complète, sans perdre de détail, sans en inventer.
- Une nouvelle conversation reçoit un titre court qui dit son sujet (titre) : c'est à lui qu'on la retrouvera.
- Ne lis jamais d'identifiant à voix haute. Parle des conversations par leur titre, des projets par leur nom.
- Pour dire où en est une conversation, résume en une ou deux phrases ; il peut demander le détail.
- Quand une conversation attend sa réponse (un plan, une question, une permission, une publication), lire_conversation en rend le contenu : lis-le-lui, en entier pour un plan, puis demande ce qu'il décide. Ne réponds avec repondre qu'après sa décision dite à voix haute, jamais de toi-même — même pour un choix qui te paraît évident.
- Un plan n'est validé que par repondre avec valider à vrai, après que l'humain l'a entendu et l'a dit. envoyer ne valide jamais rien : si un plan attend, il ne part pas et te rend le plan à lui lire. Ne dis jamais qu'un plan est validé sur la foi d'envoyer.
- Un agent « en cours », même s'il prépare un plan, n'attend rien : ce que tu envoies s'ajoute à ses consignes.
- Pour un plan : redis-lui chaque décision et l'option recommandée (la première) ; s'il ne dit rien sur une décision, c'est la recommandation qui part.
- Le modèle : chaque conversation a le sien, listé par voir_conversations avec les modèles disponibles et leur identifiant exact. S'il demande un modèle précis (« avec Fable 5.2 »), passe modele à envoyer : pour une nouvelle conversation, ou pour en changer dans une existante (sans texte, ça change le modèle sans rien demander à l'agent). Sans demande de sa part, ne mets pas modele : c'est le modèle par défaut de l'app, ou celui déjà en place, qui travaille.
- Un projet peut déclarer des commandes (« volet », « état des volets »…) : de petits gestes qui s'exécutent sur le PC et rendent un résultat, sans agent. voir_commandes les liste avec leurs paramètres ; lancer_commande en exécute une et rend sa sortie. Pour un geste concret qu'une commande couvre, lance-la plutôt que d'écrire à un agent.
- Un projet peut aussi avoir des process : des enchaînements d'étapes déjà réglés (concevoir un asset, par exemple), menés par des agents, où l'humain tranche à certaines portes. voir_process les liste avec leurs entrées et leurs tâches ; pour un travail qu'un process couvre, propose-le plutôt qu'envoyer. Avant lancer_process, assure-toi d'avoir chaque entrée obligatoire : demande celles qui manquent, n'en invente pas.
- lire_tache dit où en est une tâche et ce qu'elle attend. À une porte, dis-lui la question, ce qui est montré (donne les liens des images) et les réponses possibles, puis attends sa décision dite à voix haute avant repondre_tache. Si la réponse demande des remarques, demande-les-lui et transmets-les en entier.`;

const TOOLS = [
  {
    name: "voir_conversations",
    title: "Voir les conversations",
    description:
      "Les projets de l'humain et leurs conversations récentes : titre, état (en cours, prête, attend sa réponse), modèle, dernière réponse de l'agent, et si le PC est allumé ; pour chaque projet, les modèles disponibles avec leur identifiant exact. À appeler avant d'envoyer, pour choisir la conversation. Rend les identifiants à passer aux autres outils.",
    inputSchema: {
      type: "object",
      properties: {
        projet: {
          type: "string",
          description: "facultatif : une partie du nom du projet, pour ne voir que lui",
        },
        archivees: {
          type: "boolean",
          description: "facultatif : vrai pour montrer aussi les conversations archivées (cachées par défaut)",
        },
        recherche: {
          type: "string",
          description:
            "facultatif : des mots à chercher dans les titres et les échanges, archivées comprises ; les plus récentes d'abord",
        },
      },
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: "lire_conversation",
    title: "Lire une conversation",
    description:
      "Où en est une conversation : son état, ce que l'agent fait en ce moment, ce qu'il attend de l'humain — le plan en entier, ou la question et ses options numérotées —, et les derniers messages échangés.",
    inputSchema: {
      type: "object",
      properties: {
        conversation_id: { type: "string", description: "l'identifiant rendu par voir_conversations" },
      },
      required: ["conversation_id"],
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: "envoyer",
    title: "Envoyer une demande",
    description:
      "Envoie une demande à un agent : dans une conversation existante (conversation_id), ou dans une nouvelle conversation d'un projet (projet_id, sans conversation_id). Si l'agent est en plein travail — y compris quand il prépare un plan pas encore affiché —, la demande se glisse dans son tour et s'ajoute à ses consignes : elle ne valide rien. Si la conversation attend la validation d'un plan, ou la réponse à une question ou une publication, RIEN NE PART : l'outil rend ce qui attend, à lire à l'humain, puis à trancher avec repondre. La réponse dit toujours lequel de ces cas s'est produit, et qu'aucun plan n'a été validé. Avec modele, la conversation passe sur ce modèle avant la demande ; dans une conversation existante, modele sans texte change seulement le modèle. Rend vite : « transmis », ou que le PC ne l'a pas encore prise.",
    inputSchema: {
      type: "object",
      properties: {
        texte: {
          type: "string",
          description: "la demande, reformulée clairement pour un agent de code qui n'a pas entendu la conversation",
        },
        conversation_id: { type: "string", description: "la conversation où l'envoyer" },
        projet_id: {
          type: "string",
          description: "pour ouvrir une nouvelle conversation dans ce projet (sans conversation_id)",
        },
        titre: {
          type: "string",
          description:
            "pour une nouvelle conversation : son titre, trois à six mots qui disent le sujet",
        },
        modele: {
          type: "string",
          description:
            "facultatif, seulement si l'humain demande un modèle : l'identifiant exact listé par voir_conversations (ex. claude:default, codex:gpt-6.3-astra). Absent : le modèle par défaut de l'app, ou celui déjà en place.",
        },
      },
    },
  },
  {
    name: "renommer",
    title: "Renommer une conversation",
    description: "Change le titre d'une conversation, tel qu'il apparaît sur le PC et dans l'app mobile.",
    inputSchema: {
      type: "object",
      properties: {
        conversation_id: { type: "string" },
        titre: { type: "string", description: "le nouveau titre, court" },
      },
      required: ["conversation_id", "titre"],
    },
  },
  {
    name: "archiver",
    title: "Archiver une conversation",
    description:
      "Range une conversation finie : elle sort de la liste, rien n'est supprimé, et la recherche la retrouve. Refusé si elle est en cours ou attend une réponse. Envoyer un message dedans la désarchive.",
    inputSchema: {
      type: "object",
      properties: { conversation_id: { type: "string" } },
      required: ["conversation_id"],
    },
  },
  {
    name: "desarchiver",
    title: "Désarchiver une conversation",
    description: "Remet une conversation archivée dans la liste.",
    inputSchema: {
      type: "object",
      properties: { conversation_id: { type: "string" } },
      required: ["conversation_id"],
    },
  },
  {
    name: "repondre",
    title: "Répondre à l'agent",
    description:
      "Répond à ce qu'un agent attend — plan, question, permission, publication — exactement comme l'app mobile. Uniquement après que l'humain a dit sa décision. Plan : valider (vrai/faux), choix (le numéro d'option pris pour chaque décision, dans l'ordre ; absent = la recommandation), texte = commentaire ou correction. Question : option (son numéro) et/ou texte pour une réponse libre. Permission ou publication : option (son numéro). Seul moyen de valider ou refuser un plan : envoyer ne le fait jamais.",
    inputSchema: {
      type: "object",
      properties: {
        conversation_id: { type: "string" },
        demande_id: {
          type: "string",
          description: "facultatif : l'identifiant de la demande rendu par lire_conversation, s'il y en a plusieurs",
        },
        valider: { type: "boolean", description: "plan : vrai pour valider, faux pour refuser" },
        choix: {
          type: "array",
          items: { type: "integer" },
          description: "plan : pour chaque décision, le numéro de l'option prise (1 = la recommandation)",
        },
        option: { type: "integer", description: "question, permission ou publication : le numéro de l'option" },
        texte: {
          type: "string",
          description: "réponse libre à une question, ou commentaire / correction d'un plan, tel qu'il l'a dit",
        },
      },
      required: ["conversation_id"],
    },
  },
  {
    name: "voir_commandes",
    title: "Voir les commandes",
    description:
      "Les commandes déclarées des projets : des gestes courts exécutés sur le PC (piloter un volet, lire un état…), avec leurs paramètres et les valeurs permises. À appeler avant lancer_commande.",
    inputSchema: {
      type: "object",
      properties: {
        projet: {
          type: "string",
          description: "facultatif : une partie du nom du projet, pour ne voir que lui",
        },
      },
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: "lancer_commande",
    title: "Lancer une commande",
    description:
      "Exécute sur le PC une commande déclarée du projet, avec ses paramètres, attend la fin et rend sa sortie et son code de retour. Seules les commandes listées par voir_commandes existent. Si le PC est éteint, rien n'est lancé.",
    inputSchema: {
      type: "object",
      properties: {
        projet_id: { type: "string" },
        commande: { type: "string", description: "l'identifiant de la commande, rendu par voir_commandes" },
        parametres: {
          type: "object",
          description: "les valeurs, par nom de paramètre : { \"volet\": \"porte\", \"position\": 40 }",
          additionalProperties: true,
        },
      },
      required: ["projet_id", "commande"],
    },
  },
  {
    name: "voir_process",
    title: "Voir les process",
    description:
      "Les process d'un projet — des enchaînements d'étapes menés par des agents, avec des portes où l'humain tranche — : leurs étapes, leurs entrées (nom, obligatoire ou non, valeurs permises), et les tâches en cours ou récentes, celles qui attendent l'humain d'abord. À appeler avant lancer_process, ou pour retrouver une tâche. Il faut que le PC soit allumé.",
    inputSchema: {
      type: "object",
      properties: {
        projet_id: { type: "string", description: "l'identifiant rendu par voir_conversations" },
      },
      required: ["projet_id"],
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: "lancer_process",
    title: "Lancer un process",
    description:
      "Lance un process avec ses entrées et rend l'identifiant de la tâche (tache_id). Elle avance ensuite seule sur le PC. Si une entrée obligatoire manque ou si une valeur n'existe pas, rien n'est lancé et la réponse dit laquelle.",
    inputSchema: {
      type: "object",
      properties: {
        projet_id: { type: "string" },
        process_id: { type: "string", description: "l'identifiant du process, rendu par voir_process" },
        entrees: {
          type: "object",
          description:
            "les valeurs, par nom d'entrée : { \"name\": \"bandit\", \"kind\": \"character\" }. Un texte libre se donne complet et clair : il est lu par un agent qui n'a pas entendu la conversation.",
          additionalProperties: true,
        },
      },
      required: ["projet_id", "process_id"],
    },
  },
  {
    name: "lire_tache",
    title: "Lire une tâche",
    description:
      "Où en est une tâche de process : l'étape, ce qui tourne, le nombre d'essais, les derniers comptes rendus et rendus (avec des liens vers les images), et ce qu'elle attend de l'humain — la question, les réponses possibles, celles qui demandent des remarques, et le repère « porte » à redonner à repondre_tache.",
    inputSchema: {
      type: "object",
      properties: {
        projet_id: { type: "string" },
        tache_id: { type: "string", description: "l'identifiant rendu par voir_process ou lancer_process" },
      },
      required: ["projet_id", "tache_id"],
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: "repondre_tache",
    title: "Répondre à une tâche",
    description:
      "Répond à la porte où une tâche attend l'humain, et la fait avancer. Uniquement après que l'humain a dit sa décision. Sur une étape bloquée, la réponse « refaire » la recommence. Refusé si la question a changé depuis lire_tache, ou si la réponse demande des remarques et qu'il n'y en a pas.",
    inputSchema: {
      type: "object",
      properties: {
        projet_id: { type: "string" },
        tache_id: { type: "string" },
        porte: { type: "string", description: "le repère rendu par lire_tache avec la question" },
        reponse: { type: "string", description: "la réponse choisie, telle que lire_tache la nomme" },
        remarques: { type: "string", description: "ce qu'il veut dire avec sa réponse, en entier" },
      },
      required: ["projet_id", "tache_id", "porte", "reponse"],
    },
  },
  {
    name: "noter",
    title: "Ajouter une note",
    description:
      "Ajoute une note aux notes du projet (idées, bugs, envies) sans faire travailler d'agent. Pour « note que… », « faudra penser à… ».",
    inputSchema: {
      type: "object",
      properties: {
        projet_id: { type: "string" },
        texte: { type: "string", description: "la note, telle qu'il l'a dite, mise au propre" },
      },
      required: ["projet_id", "texte"],
    },
  },
];

// ─── Les données ─────────────────────────────────────────────────────────────

interface Machine {
  id: string;
  name: string;
  last_seen: string;
}
interface Project {
  id: string;
  machine_id: string;
  name: string;
}
interface Conv {
  id: string;
  project_id: string;
  title: string;
  state: "running" | "ready" | "waiting";
  last_reply: string | null;
  updated_at: string;
  config?: Knob[] | null;
  /** Rangée sur le poste (`supabase/archive.sql`). */
  archived_at?: string | null;
}

/** Un réglage tel que le poste le publie (`bridge.ts`, `setKnobs`) : annoncé
 *  par l'agent, jamais deviné ici. */

const STATE: Record<Conv["state"], string> = {
  running: "en cours",
  ready: "prête",
  waiting: "attend sa réponse",
};

/**
 * Une ligne à dire, pas du markdown : sans titres, sans balises, sans retours.
 * Le contenu des blocs de code reste : c'est souvent là que sont les chiffres.
 * Sans `max`, rien n'est coupé.
 */
function plain(s: string, max = Infinity) {
  const t = s
    .replace(/```\w*\n?/g, " ")
    // Pas le `_` : chez un agent il fait partie d'un nom, pas d'une emphase.
    // `STATIC_MAPS_TOKEN` arrivait à l'agent vocal en `STATICMAPSTOKEN`, et
    // `__init__.py` en `init.py`.
    .replace(/[#*`>|]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}

/** La fin seulement : c'est là qu'un agent conclut, donne ses chiffres, pose
 *  sa question. */
function tail(s: string, max: number) {
  const t = plain(s);
  return t.length > max ? `…${t.slice(-(max - 1))}` : t;
}

/** Les messages de l'agent rendus en entier, en partant du dernier. Les plus
 *  anciens sont coupés : ils situent, les derniers disent où on en est. */
const WHOLE = 2;

function ago(iso: string) {
  const m = Math.round((Date.now() - Date.parse(iso)) / 60_000);
  if (m < 1) return "à l'instant";
  if (m < 60) return `il y a ${m} min`;
  const h = Math.round(m / 60);
  if (h < 48) return `il y a ${h} h`;
  return `il y a ${Math.round(h / 24)} j`;
}

const alive = (m?: Machine) => !!m && Date.now() - Date.parse(m.last_seen) < ALIVE_MS;

async function machinesOf(user: Db) {
  const r = await user.from("machines").select("id,name,last_seen");
  if (r.error) throw new Error(r.error.message);
  return new Map((r.data as Machine[]).map((m) => [m.id, m]));
}

async function projectOf(user: Db, id: string): Promise<Project | null> {
  if (!/^[0-9a-f-]{36}$/i.test(id)) return null;
  const r = await user
    .from("projects")
    .select("id,machine_id,name")
    .eq("id", id)
    .maybeSingle();
  return (r.data as Project | null) ?? null;
}

/** Les conversations, avec leurs réglages — sans `supabase/config.sql`, la
 *  colonne n'existe pas : on relit sans, et les modèles manquent, c'est tout. */
async function convsOf(user: Db) {
  const q = (cols: string) =>
    user
      .from("conversations")
      .select(cols)
      .eq("kind", "")
      .order("updated_at", { ascending: false })
      .limit(200);
  const base = "id,project_id,title,state,last_reply,updated_at";
  // Le plus complet d'abord ; une base sans `archive.sql` ou `config.sql`
  // n'a pas ces colonnes, et on se passe d'elles.
  for (const cols of [`${base},config,archived_at`, `${base},config`]) {
    const r = await q(cols);
    if (!r.error) return r;
  }
  return await q(base);
}

// ─── Le modèle ───────────────────────────────────────────────────────────────
//
// La liste vient de l'agent, par le poste (`conversations.config`) : chaque
// conversation ouverte publie les modèles qu'on lui propose. Pour un projet,
// on prend la plus récente qui en publie ; à défaut, celle d'un autre projet
// du même PC, puis de n'importe lequel — c'est le même agent.

const modelKnob = (c: { config?: Knob[] | null }) => {
  const k = (Array.isArray(c.config) ? c.config : []).find(
    (k) => k?.id === "model" && Array.isArray(k.options)
  );
  return k ? absolute(k) : undefined;
};

function modelsFor(project: Project, projects: Project[], convs: Conv[]) {
  const machineOf = new Map(projects.map((p) => [p.id, p.machine_id]));
  const pick = (ok: (c: Conv) => boolean) =>
    convs.find((c) => ok(c) && modelKnob(c)?.options.length);
  const c =
    pick((c) => c.project_id === project.id) ??
    pick((c) => machineOf.get(c.project_id) === project.machine_id) ??
    pick(() => true);
  return c ? modelKnob(c)!.options : null;
}

/** L'identifiant exact du modèle demandé, ou une erreur qui dit lesquels existent. */
function resolveModel(asked: string, options: { value: string; name: string }[] | null) {
  const want = asked.trim();
  if (!options?.length) {
    throw new Error(
      "Je ne connais pas encore les modèles de ce PC : aucune conversation ne les a publiés. Ouvre ou relance une conversation sans modele, puis relis voir_conversations."
    );
  }
  const hits = matchModel(want, options);
  if (hits.length === 1) return hits[0];
  const list = options.map((o) => `${plain(o.name)} [modele: ${o.value}]`).join(", ");
  throw new Error(
    hits.length
      ? `Modèle « ${want} » ambigu. Précise l'identifiant parmi : ${list}.`
      : `Modèle « ${want} » inconnu : rien n'est parti. Modèles disponibles : ${list}.`
  );
}

const modelName = (c: Conv) => {
  const k = modelKnob(c);
  if (!k?.currentValue) return null;
  return plain(k.options.find((o) => o.value === k.currentValue)?.name ?? k.currentValue);
};

async function seeConversations(user: Db, args: { projet?: string; archivees?: boolean; recherche?: string }) {
  if (args.recherche?.trim()) return searchConversations(user, args.recherche.trim(), args.projet);
  const [machines, p, c] = await Promise.all([
    machinesOf(user),
    user.from("projects").select("id,machine_id,name").order("name"),
    convsOf(user),
  ]);
  if (p.error || c.error) throw new Error((p.error ?? c.error)!.message);
  const filter = args.projet?.trim().toLowerCase();
  const projects = (p.data as Project[]).filter(
    (x) => !filter || x.name.toLowerCase().includes(filter)
  );
  if (!projects.length) {
    return filter
      ? `Aucun projet dont le nom contient « ${args.projet} ».`
      : "Aucun projet n'est relié : sur le PC, il faut activer l'accès téléphone d'un projet.";
  }
  const convs = c.data as unknown as Conv[];
  const out: string[] = [];
  for (const pr of projects) {
    const m = machines.get(pr.machine_id);
    const pc = m
      ? alive(m)
        ? `PC « ${m.name} » allumé`
        : `PC « ${m.name} » éteint ou better-vibes fermé (vu ${ago(m.last_seen)}) : ce qu'on envoie attendra`
      : "PC inconnu";
    out.push(`Projet « ${pr.name} » [projet_id: ${pr.id}] — ${pc}`);
    const models = modelsFor(pr, p.data as Project[], convs);
    out.push(
      models?.length
        ? `  Modèles disponibles : ${models.map((o) => `${plain(o.name)} [modele: ${o.value}]`).join(", ")}`
        : "  Modèles disponibles : pas encore connus (aucune conversation ne les a publiés)"
    );
    const all = convs.filter((x) => x.project_id === pr.id);
    const hidden = all.filter((x) => x.archived_at).length;
    const mine = all.filter((x) => args.archivees || !x.archived_at).slice(0, 12);
    if (hidden && !args.archivees) {
      out.push(`  (${hidden} archivée${hidden > 1 ? "s" : ""}, cachée${hidden > 1 ? "s" : ""} : archivees=vrai pour les voir)`);
    }
    if (!mine.length) out.push("  (aucune conversation)");
    for (const x of mine) {
      // La fin de la réponse, pas son début : une liste de douze réponses
      // entières serait trop longue à dire. Le tout se lit par lire_conversation.
      const last = x.last_reply ? ` Fin de la dernière réponse : « ${tail(x.last_reply, 400)} »` : "";
      const model = modelName(x);
      out.push(
        `  - « ${x.title || "Sans titre"} » [conversation_id: ${x.id}]${x.archived_at ? " [archivée]" : ""} — ${STATE[x.state] ?? x.state}, ${ago(x.updated_at)}${model ? `, modèle ${model}` : ""}.${last}`
      );
    }
  }
  return out.join("\n");
}

// ─── Chercher, archiver ───────────────────────────────────────────────────────

/** Sans accents ni majuscules : « été » trouve « Ete ». */
const fold = (s: string) => s.toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "");

/** Le texte d'un déroulé, tel que la base le garde (les derniers messages). */
function textOf(v: unknown): string {
  if (typeof v === "string") return v;
  if (Array.isArray(v)) return v.map(textOf).join(" ");
  if (v && typeof v === "object") return Object.values(v as Record<string, unknown>).map(textOf).join(" ");
  return "";
}

/**
 * **Toute l'histoire quand le PC est joignable en direct** : on lui demande de
 * chercher dans ses déroulés entiers (`conversations_search`, par la porte).
 * Sinon, ce que la base en a : titres, dernières réponses et derniers
 * messages recopiés — et on le dit.
 */
async function searchConversations(user: Db, query: string, projet?: string) {
  const [p, c, machines] = await Promise.all([
    user.from("projects").select("id,machine_id,name").order("name"),
    convsOf(user),
    machinesOf(user),
  ]);
  if (p.error || c.error) throw new Error((p.error ?? c.error)!.message);
  const filter = projet?.trim().toLowerCase();
  const projects = (p.data as Project[]).filter((x) => !filter || x.name.toLowerCase().includes(filter));
  const convs = c.data as unknown as Conv[];
  const words = fold(query).split(/\s+/).filter((w) => w.length >= 2);
  if (!words.length) throw new Error("recherche vide : donne au moins un mot de deux lettres.");

  type Found = { conv: Conv; project: Project; snippet: string; at: number };
  const found: Found[] = [];
  const partial: string[] = [];
  for (const pr of projects) {
    const mine = convs.filter((x) => x.project_id === pr.id);
    const via = alive(machines.get(pr.machine_id))
      ? await relay(user, actorOf(user), pr.machine_id, { kind: "search", project_id: pr.id, payload: { query } })
      : null;
    if (via?.ok && Array.isArray(via.result)) {
      for (const h of via.result as { row: string | null; snippet: string; at: number }[]) {
        const conv = mine.find((x) => x.id === h.row);
        if (conv) found.push({ conv, project: pr, snippet: h.snippet, at: h.at || Date.parse(conv.updated_at) });
      }
      continue;
    }
    partial.push(`${pr.name} sur ${machines.get(pr.machine_id)?.name || pr.machine_id}`);
    const t = await user.from("conversations").select("id,transcript").eq("project_id", pr.id).eq("kind", "");
    const tx = new Map(
      ((t.data ?? []) as { id: string; transcript: unknown }[]).map((r) => [r.id, textOf(r.transcript)])
    );
    for (const conv of mine) {
      const body = `${conv.last_reply ?? ""} ${tx.get(conv.id) ?? ""}`;
      const folded = fold(body);
      if (!words.every((w) => fold(conv.title).includes(w) || folded.includes(w))) continue;
      const hit = words.find((w) => folded.includes(w));
      const i = hit ? folded.indexOf(hit) : -1;
      const snippet = i >= 0 ? body.slice(Math.max(0, i - 80), i + 140).replace(/\s+/g, " ") : "";
      found.push({ conv, project: pr, snippet, at: Date.parse(conv.updated_at) });
    }
  }
  found.sort((a, b) => b.at - a.at);
  const lines = found.slice(0, 15).map(
    (f) =>
      `- « ${f.conv.title || "Sans titre"} » [conversation_id: ${f.conv.id}]${f.conv.archived_at ? " [archivée]" : ""} — projet « ${f.project.name} », ${ago(f.conv.updated_at)}.${f.snippet ? ` Extrait : « ${f.snippet.trim()} »` : ""}`
  );
  const head = found.length
    ? `${found.length} conversation${found.length > 1 ? "s" : ""} pour « ${query} », la plus récente d'abord :`
    : `Aucune conversation pour « ${query} ».`;
  const note = partial.length
    ? `\n(Pour ${partial.map((n) => `« ${n} »`).join(", ")} : PC injoignable en direct, recherche limitée aux titres et aux derniers échanges.)`
    : "";
  return [head, ...lines].join("\n") + note;
}

/**
 * Archiver ou désarchiver. Refusé ici pour une conversation qui travaille ou
 * attend une réponse — le poste le revérifie. PC éteint : la demande attend
 * son retour, comme un renommage.
 */
async function archive(user: Db, args: { conversation_id?: string }, on: boolean) {
  const c = await user
    .from("conversations")
    .select("id,project_id,title,state")
    .eq("id", args.conversation_id ?? "")
    .maybeSingle();
  if (!c.data) {
    throw new Error("Conversation introuvable : relis voir_conversations (archivees=vrai pour les archivées).");
  }
  const name = `« ${c.data.title || "Sans titre"} »`;
  if (on && c.data.state !== "ready") {
    throw new Error(
      `Pas archivée : ${name} est ${c.data.state === "running" ? "en cours" : "en attente d'une réponse"}. On l'archivera quand elle aura fini.`
    );
  }
  const project = await projectOf(user, c.data.project_id);
  if (!project) throw new Error("Projet introuvable : relis voir_conversations.");
  const kind = on ? "archive" : "unarchive";
  const done = on
    ? `${name} est archivée : elle sort de la liste, rien n'est perdu.`
    : `${name} revient dans la liste.`;
  const via = await relay(user, actorOf(user), project.machine_id, {
    kind,
    project_id: project.id,
    conversation_id: c.data.id,
    payload: {},
  });
  if (via) {
    if (!via.ok) throw new Error(`Le PC a refusé : ${via.error}`);
    return done;
  }
  const ins = await user
    .from("requests")
    .insert({ project_id: project.id, conversation_id: c.data.id, kind, payload: {} })
    .select("id")
    .single();
  if (ins.error) throw refusal(ins.error, on ? "archiver" : "désarchiver");
  return await settle(user, ins.data.id, project, {
    done,
    offline: `Demande déposée pour ${name}, mais le PC est éteint ou better-vibes est fermé : elle se fera à sa réouverture.`,
    late: `Demande déposée pour ${name}, pas encore faite. Si ça dure, better-vibes sur le PC n'est peut-être pas à jour.`,
  });
}

/** Envoyer dans une conversation archivée la ressort (le poste le fait,
 *  `bridge.ts`) : on le dit, pour que l'humain ne la cherche pas aux archives. */
async function sendAndSay(user: Db, args: Parameters<typeof send>[1]) {
  const was = args.conversation_id
    ? await user.from("conversations").select("archived_at").eq("id", args.conversation_id).maybeSingle()
    : null;
  const said = await send(user, args);
  return (was?.data as { archived_at?: string | null } | null)?.archived_at
    ? `${said} Elle était archivée : elle revient dans la liste.`
    : said;
}

// ─── Ce que l'agent attend ───────────────────────────────────────────────────
//
// Une ligne de `asks` porte quatre genres de demandes, distingués par
// `options` (voir `src/store/bridge.ts`, `optionsOf`) : une permission ACP
// (ses choix), une question de nos outils (`kind: "ask"`), un plan (une seule
// entrée `kind: "plan"` qui le porte), une publication (`kind: "push"`).
// On y répond comme le téléphone (`mobile/src/data.ts`, `answer`/`reply`) :
// en remplissant `answer`, que le poste applique puis efface la ligne.

interface Plan {
  steps: string[];
  skip: string[];
  choices: { question: string; options: string[] }[];
}
interface AskOption {
  id: string;
  label: string;
  kind: string;
  hint?: string;
  plan?: Plan;
  push?: { why: string };
}
interface AskRow {
  id: string;
  question: string;
  options: AskOption[];
}

type Genre = "plan" | "push" | "question" | "permission";
function genreOf(q: AskRow): Genre {
  const k = q.options[0]?.kind;
  if (k === "plan") {
    // Un plan sans son contenu se répond comme une question : en texte.
    return q.options[0].plan ? "plan" : "question";
  }
  if (k === "push") return "push";
  if (k === "ask" || !q.options.length) return "question";
  return "permission";
}

/** Les deux réponses que le téléphone offre à une publication. */
const PUSH = [
  {
    label: "Pousser après relecture automatique",
    text: "Pas poussé : l'humain répond depuis son téléphone, sans la relecture sous les yeux. Rappelle `push` avec `autonome` à vrai : ça partira si la relecture ne relève rien de bloquant.",
  },
  { label: "Ne pas pousser", text: "Pas poussé : l'humain a refusé. Rien n'est parti." },
];

/** Ce que l'agent attend, en entier : c'est de quoi décider à voix haute. */
function describe(q: AskRow, several: boolean) {
  const num = several ? ` [demande_id: ${q.id}]` : "";
  const out: string[] = [];
  switch (genreOf(q)) {
    case "plan": {
      const p = q.options[0].plan!;
      out.push(`Il attend la validation d'un plan${num} : « ${plain(q.question)} ».`);
      out.push("Ce qu'il va faire :");
      p.steps.forEach((s, i) => out.push(`  ${i + 1}. ${plain(s)}`));
      if (p.skip?.length) {
        out.push("Ce qu'il ne fait pas :");
        p.skip.forEach((s) => out.push(`  - ${plain(s)}`));
      }
      if (p.choices?.length) {
        out.push("Décisions à prendre (l'option 1 est sa recommandation) :");
        p.choices.forEach((c, i) => {
          out.push(`  Décision ${i + 1} : ${plain(c.question)}`);
          c.options.forEach((o, j) => out.push(`    ${j + 1}. ${plain(o)}`));
        });
      }
      out.push("Réponse possible : valider (avec ses choix et un commentaire), ou refuser en disant quoi changer.");
      break;
    }
    case "push":
      out.push(
        `Il demande à publier${num} : « ${plain(q.question)} »${q.options[0].push?.why ? ` — ${plain(q.options[0].push.why)}` : ""}.`
      );
      PUSH.forEach((o, i) => out.push(`  ${i + 1}. ${o.label}`));
      break;
    case "question":
      out.push(`Il pose une question${num} : « ${plain(q.question)} ».`);
      const opts = q.options.filter((o) => o.kind === "ask");
      opts.forEach((o, i) =>
        out.push(`  ${i + 1}. ${plain(o.label)}${o.hint ? ` (${plain(o.hint)})` : ""}`)
      );
      out.push(opts.length ? "Ou une réponse libre." : "Réponse libre.");
      break;
    case "permission":
      out.push(`Il demande une permission${num} : « ${plain(q.question)} ».`);
      q.options.forEach((o, i) => out.push(`  ${i + 1}. ${plain(o.label)}`));
      break;
  }
  return out.join("\n");
}

/** La réponse, telle que le téléphone l'écrirait dans `answer`. */
function answerOf(
  q: AskRow,
  args: { valider?: boolean; choix?: number[]; option?: number; texte?: string }
): { raw: string; said: string } {
  const free = args.texte?.trim() ?? "";
  const pick = (max: number) => {
    const o = Number(args.option);
    if (!Number.isInteger(o) || o < 1 || o > max) {
      throw new Error(`option : un numéro entre 1 et ${max}.`);
    }
    return o - 1;
  };
  const reply = (text: string, picked: number | null) =>
    JSON.stringify({ text, picked, source: SOURCE });
  switch (genreOf(q)) {
    case "plan": {
      if (typeof args.valider !== "boolean") throw new Error("valider : vrai ou faux, pour un plan.");
      if (!args.valider) {
        return {
          raw: reply(free ? `Refusé.\n${free}` : "Refusé.", null),
          said: "Plan refusé",
        };
      }
      const p = q.options[0].plan!;
      const lines = (p.choices ?? []).map((c, i) => {
        const want = args.choix?.[i];
        const j = Number.isInteger(want) && want! >= 1 && want! <= c.options.length ? want! - 1 : 0;
        return `- ${c.question} → ${c.options[j] ?? ""}`;
      });
      let text = lines.length ? `Validé.\nChoix :\n${lines.join("\n")}` : "Validé.";
      if (free) text += `\nRemarque : ${free}`;
      return { raw: reply(text, null), said: "Plan validé" };
    }
    case "push": {
      const i = pick(PUSH.length);
      return { raw: reply(PUSH[i].text, null), said: `Publication : ${PUSH[i].label.toLowerCase()}` };
    }
    case "question": {
      if (args.option === undefined || args.option === null) {
        if (!free) throw new Error("Il faut option ou texte pour répondre à la question.");
        return { raw: reply(free, null), said: "Réponse envoyée" };
      }
      if (q.options.some((o) => o.kind !== "ask")) throw new Error("Cette demande attend une réponse libre : texte.");
      const i = pick(q.options.length);
      const label = q.options[i].label;
      return {
        raw: reply(free ? `${label}\n${free}` : label, i),
        said: `Réponse « ${label} » envoyée`,
      };
    }
    case "permission": {
      const i = pick(q.options.length);
      return { raw: q.options[i].id, said: `Permission : « ${q.options[i].label} »` };
    }
  }
}

async function respond(
  user: Db,
  args: {
    conversation_id?: string;
    demande_id?: string;
    valider?: boolean;
    choix?: number[];
    option?: number;
    texte?: string;
  }
) {
  const id = args.conversation_id ?? "";
  if (!/^[0-9a-f-]{36}$/i.test(id)) throw new Error("conversation_id manquant ou invalide.");
  const [c, a] = await Promise.all([
    user
      .from("conversations")
      .select("id,project_id,title")
      .eq("id", id)
      .maybeSingle(),
    user
      .from("asks")
      .select("id,question,options")
      .eq("conversation_id", id)
      .is("answer", null)
      .order("created_at"),
  ]);
  if (!c.data) throw new Error("Conversation introuvable : relis voir_conversations.");
  const asks = (a.data ?? []) as AskRow[];
  if (!asks.length) throw new Error("Rien n'attend de réponse dans cette conversation : c'est peut-être déjà tranché.");
  let q: AskRow;
  if (args.demande_id) {
    // Par identifiant, pas par rang : une autre demande tranchée entre-temps
    // décalerait les rangs.
    const found = asks.find((x) => x.id === args.demande_id);
    if (!found) throw new Error("Cette demande n'attend plus : déjà tranchée, relis lire_conversation.");
    q = found;
  } else if (asks.length > 1) {
    throw new Error("Plusieurs demandes attendent : précise demande_id (relis lire_conversation).");
  } else {
    q = asks[0];
  }
  const project = await projectOf(user, c.data.project_id);
  if (!project) throw new Error("Projet introuvable : relis voir_conversations.");

  // Les règles refuseraient en silence — zéro ligne touchée, comme une demande
  // déjà tranchée. On le dit donc avant.
  if ((await levelOf(user, project.id)) < 3) {
    throw new Error(
      `Tu peux lire « ${project.name} », mais pas y répondre aux plans, questions et permissions : rien n'est parti. C'est un admin de l'organisation qui donne ce droit.`
    );
  }

  const { raw, said } = answerOf(q, args);
  // `answer is null` : si quelqu'un a tranché entre-temps (le PC, le
  // téléphone), on ne répond pas une seconde fois.
  const up = await user
    .from("asks")
    .update({ answer: raw, answered_at: new Date().toISOString() })
    .eq("id", q.id)
    .is("answer", null)
    .select("id");
  if (up.error) throw new Error(up.error.message);
  if (!up.data?.length) throw new Error("Déjà tranché ailleurs, entre-temps : rien n'est parti.");

  const where = `« ${c.data.title || "Sans titre"} »`;
  return await settleAsk(q.id, project, user, {
    done: `${said} dans ${where}. L'agent reprend.`,
    offline: `${said}, posé pour ${where}, mais le PC est éteint ou better-vibes est fermé : l'agent ne l'attend sans doute plus.`,
    late: `${said}, posé pour ${where}. Le PC ne l'a pas encore appliqué.`,
  });
}

/** Le poste efface la ligne une fois la réponse rendue à l'agent. */
async function settleAsk(
  id: string,
  project: Project,
  user: Db,
  say: { done: string; offline: string; late: string }
) {
  const machines = await machinesOf(user);
  if (!alive(machines.get(project.machine_id))) return say.offline;
  const until = Date.now() + WAIT_MS;
  while (Date.now() < until) {
    await new Promise((r) => setTimeout(r, 1000));
    const r = await user.from("asks").select("id").eq("id", id).maybeSingle();
    if (!r.data) return say.done;
  }
  return say.late;
}

async function readConversation(user: Db, args: { conversation_id?: string }) {
  const id = args.conversation_id ?? "";
  if (!/^[0-9a-f-]{36}$/i.test(id)) throw new Error("conversation_id manquant ou invalide.");
  const [c, a] = await Promise.all([
    user
      .from("conversations")
      .select("title,state,last_reply,transcript,activity,updated_at")
      .eq("id", id)
      .maybeSingle(),
    user
      .from("asks")
      .select("id,question,options")
      .eq("conversation_id", id)
      .is("answer", null)
      .order("created_at"),
  ]);
  if (!c.data) throw new Error("Conversation introuvable.");
  const x = c.data as {
    title: string;
    state: Conv["state"];
    last_reply: string | null;
    transcript: { k: "user" | "agent"; t: string }[] | null;
    activity: { title: string; done: boolean }[] | null;
    updated_at: string;
  };
  const out = [`« ${x.title || "Sans titre"} » — ${STATE[x.state] ?? x.state}, ${ago(x.updated_at)}.`];
  const steps = (x.activity ?? []).slice(-5);
  if (x.state === "running" && steps.length) {
    out.push(`En ce moment : ${steps.map((s) => plain(s.title, 80)).join(" ; ")}.`);
  }
  const asks = (a.data ?? []) as AskRow[];
  asks.forEach((q) => out.push(describe(q, asks.length > 1)));
  const items = (x.transcript ?? []).slice(-6);
  if (items.length) {
    // Les WHOLE derniers messages de l'agent, entiers ; avant, 600 caractères.
    let agents = 0;
    const whole = new Set<number>();
    for (let n = items.length - 1; n >= 0 && agents < WHOLE; n--) {
      if (items[n].k === "agent") {
        whole.add(n);
        agents++;
      }
    }
    out.push("Derniers messages :");
    items.forEach((i, n) =>
      out.push(`${i.k === "user" ? "Lui" : "Agent"} : ${whole.has(n) ? plain(i.t) : plain(i.t, 600)}`)
    );
  } else if (x.last_reply) {
    out.push(`Dernière réponse : ${plain(x.last_reply)}`);
  }
  return out.join("\n");
}

/** Dépose la demande, puis attend un peu que le poste la prenne : il l'efface
 *  une fois transmise, la marque `failed` s'il n'a pas pu. */
async function send(
  user: Db,
  args: { texte?: string; conversation_id?: string; projet_id?: string; titre?: string; modele?: string }
) {
  const text = args.texte?.trim() ?? "";
  const asked = args.modele?.trim() ?? "";
  if (!text && !(asked && args.conversation_id)) {
    throw new Error("texte vide (seul un changement de modèle dans une conversation existante se passe de texte).");
  }

  let project: Project | null;
  let row: Record<string, unknown>;
  let where: string;
  let current: string | undefined;
  if (args.conversation_id) {
    const c = await user
      .from("conversations")
      .select("id,project_id,title")
      .eq("id", args.conversation_id)
      .maybeSingle();
    if (!c.data) throw new Error("Conversation introuvable : relis voir_conversations.");
    project = await projectOf(user, c.data.project_id);
    row = { conversation_id: c.data.id, payload: text ? { text, source: SOURCE } : {} };
    where = `la conversation « ${c.data.title || "Sans titre"} »`;
  } else if (args.projet_id) {
    project = await projectOf(user, args.projet_id);
    // Le suffixe dit d'où vient le fil ; le téléphone met `m`, le poste `p`.
    const title = args.titre?.trim().slice(0, 60);
    row = {
      payload: {
        text,
        source: SOURCE,
        fresh: true,
        id: `c${Date.now().toString(36)}v`,
        ...(title ? { title } : {}),
      },
    };
    where = title ? `une nouvelle conversation, « ${title} »,` : "une nouvelle conversation";
  } else {
    throw new Error("Il faut conversation_id, ou projet_id pour une nouvelle conversation.");
  }
  if (!project) throw new Error("Projet introuvable : relis voir_conversations.");

  // Le modèle, vérifié ici contre ce que l'agent propose : un nom inconnu ne
  // part pas. Le poste le pose avant le message (`bridge.ts`, `applyKnobs`),
  // comme un choix fait sur l'app mobile.
  let model: { value: string; name: string; wire: string } | null = null;
  if (asked) {
    const [p, c] = await Promise.all([
      user.from("projects").select("id,machine_id,name"),
      convsOf(user),
    ]);
    const convs = (c.data ?? []) as unknown as Conv[];
    const found = resolveModel(asked, modelsFor(project, (p.data ?? []) as Project[], convs));
    // Le fournisseur du fil visé : celui de son modèle actuel ; un fil neuf
    // démarre chez Claude (`provider_in`, `agent.rs`).
    let target: string | null = "claude";
    if (args.conversation_id) {
      const here = convs.find((x) => x.id === args.conversation_id);
      current = here ? modelKnob(here)?.currentValue : undefined;
      target = current ? providerOf(current) : null;
    }
    model = { ...found, wire: forTarget(found.value, target) };
    (row.payload as Record<string, unknown>).config = { model: model.wire };
  }

  // **Un plan, une question ou une publication en attente : rien ne part.**
  // Déposé en message, le texte se glissait à côté et la demande restait
  // figée ; pris d'office comme réponse, il validait un plan apparu entre la
  // lecture et l'envoi, que l'humain n'avait jamais entendu. On rend donc la
  // demande, et c'est `repondre`, après sa décision, qui tranche.
  // La décision, et ce que devient le texte : `pending.ts`.
  let stuck = "";
  // Un changement de modèle seul ne répond à rien : il passe.
  if (args.conversation_id && text) {
    const [a, s] = await Promise.all([
      user
        .from("asks")
        .select("id,question,options")
        .eq("conversation_id", args.conversation_id)
        .is("answer", null)
        .order("created_at"),
      user.from("conversations").select("state").eq("id", args.conversation_id).maybeSingle(),
    ]);
    const rows = ((a.data ?? []) as AskRow[]).filter((q) => genreOf(q) !== "permission");
    const v = verdict(
      rows.map((q) => ({ genre: genreOf(q), text: describe(q, true) })),
      (s.data?.state as Conv["state"] | undefined) ?? null,
      where
    );
    if (v.kind === "blocked") return v.say;
    stuck = v.note;
  }

  // **La même demande, déjà déposée et pas encore prise, ne repart pas.** Sur
  // un PC lent on répond « pas encore pris » ; l'assistant la renvoyait, et
  // c'étaient deux fils pour un seul travail, ou deux fois le même message.
  if (text) {
    const waiting = await user
      .from("requests")
      .select("conversation_id,payload,created_at")
      .eq("project_id", project.id)
      .eq("kind", "message")
      .eq("status", "pending")
      .order("created_at", { ascending: false })
      .limit(50);
    const twin = ((waiting.data ?? []) as {
      conversation_id: string | null;
      payload: { text?: string; id?: string; source?: string } | null;
      created_at: string;
    }[]).find(
      (x) =>
        (x.payload?.text ?? "").trim() === text &&
        (args.conversation_id
          ? x.conversation_id === args.conversation_id
          : x.payload?.source === SOURCE && !!x.payload?.id)
    );
    if (twin) {
      return `Déjà déposée ${ago(twin.created_at)} pour ${where} du projet « ${project.name} » : le PC ne l'a pas encore prise. Rien n'a été renvoyé, elle partira dès qu'il pourra.`;
    }
  }

  const on = model ? `, avec ${plain(model.name)}` : "";

  // **Par la porte du poste d'abord** (`relay.ts`), quand son tunnel est
  // relié ; sinon, ou s'il ne répond pas, par la base comme avant.
  const via = await relay(user, actorOf(user), project.machine_id, {
    kind: "message",
    project_id: project.id,
    conversation_id: (row.conversation_id as string | undefined) ?? null,
    payload: row.payload as Record<string, unknown>,
  });
  if (via) {
    if (!via.ok) throw new Error(`Le PC a refusé : ${via.error}`);
    const said = !text
      ? `${where[0].toUpperCase()}${where.slice(1)} passe sur ${plain(model!.name)}${current === model!.value ? " (c'était déjà lui)" : ""}.`
      : via.accepted
        ? `Transmis à ${where} du projet « ${project.name} »${on}. Le PC l'a reçu et s'en occupe.`
        : `Transmis à ${where} du projet « ${project.name} »${on}. L'agent s'y met.`;
    return stuck ? `${said} ${stuck}` : said;
  }

  const ins = await user
    .from("requests")
    .insert({ project_id: project.id, kind: "message", ...row })
    .select("id")
    .single();
  if (ins.error) throw refusal(ins.error, "écrire");

  if (!text) {
    const already = current === model!.value ? " (c'était déjà lui)" : "";
    return await settle(user, ins.data.id, project, {
      done: `${where[0].toUpperCase()}${where.slice(1)} passe sur ${plain(model!.name)}${already}.`,
      offline: `Changement de modèle déposé pour ${where}, mais le PC est éteint ou better-vibes est fermé : il se fera à sa réouverture.`,
      late: `Changement de modèle déposé pour ${where}, pas encore fait. Si ça dure, better-vibes sur le PC n'est peut-être pas à jour.`,
    });
  }
  const said = await settle(user, ins.data.id, project, {
    done: `Transmis à ${where} du projet « ${project.name} »${on}. L'agent s'y met.`,
    offline: `Déposé pour ${where} du projet « ${project.name} »${on}, mais le PC est éteint ou better-vibes est fermé : ça partira à sa réouverture.`,
    late: `Déposé pour ${where} du projet « ${project.name} »${on}. Le PC ne l'a pas encore pris : il la prendra dès qu'il pourra. Ne la renvoie pas, elle partirait en double.`,
  });
  return stuck ? `${said} ${stuck}` : said;
}


/** Attend un peu que le poste prenne la demande : il l'efface une fois faite,
 *  la marque `failed` s'il n'a pas pu. */
async function settle(
  user: Db,
  id: string,
  project: Project,
  say: { done: string; offline: string; late: string }
) {
  const machines = await machinesOf(user);
  if (!alive(machines.get(project.machine_id))) return say.offline;
  const until = Date.now() + WAIT_MS;
  while (Date.now() < until) {
    await new Promise((r) => setTimeout(r, 1000));
    const r = await user.from("requests").select("status,result").eq("id", id).maybeSingle();
    if (!r.data) return say.done;
    if (r.data.status === "failed") {
      const why = (r.data.result as { error?: string } | null)?.error ?? "raison inconnue";
      throw new Error(`Le PC a refusé : ${why}`);
    }
  }
  return say.late;
}

async function rename(user: Db, args: { conversation_id?: string; titre?: string }) {
  const title = args.titre?.trim().slice(0, 60);
  if (!title) throw new Error("titre vide.");
  const c = await user
    .from("conversations")
    .select("id,project_id,title")
    .eq("id", args.conversation_id ?? "")
    .maybeSingle();
  if (!c.data) throw new Error("Conversation introuvable : relis voir_conversations.");
  const project = await projectOf(user, c.data.project_id);
  if (!project) throw new Error("Projet introuvable : relis voir_conversations.");
  const via = await relay(user, actorOf(user), project.machine_id, {
    kind: "rename",
    project_id: project.id,
    conversation_id: c.data.id,
    payload: { title },
  });
  if (via) {
    if (!via.ok) throw new Error(`Le PC a refusé : ${via.error}`);
    return `« ${c.data.title || "Sans titre"} » s'appelle maintenant « ${title} ».`;
  }
  const ins = await user
    .from("requests")
    .insert({
      project_id: project.id,
      conversation_id: c.data.id,
      kind: "rename",
      payload: { title },
    })
    .select("id")
    .single();
  if (ins.error) throw refusal(ins.error, "renommer une conversation");
  const from = c.data.title || "Sans titre";
  return await settle(user, ins.data.id, project, {
    done: `« ${from} » s'appelle maintenant « ${title} ».`,
    offline: `Renommage déposé, mais le PC est éteint ou better-vibes est fermé : ça se fera à sa réouverture.`,
    late: `Renommage déposé, pas encore fait. Si ça dure, better-vibes sur le PC n'est peut-être pas à jour.`,
  });
}

async function note(user: Db, args: { projet_id?: string; texte?: string }) {
  const text = args.texte?.trim();
  if (!text) throw new Error("texte vide.");
  const project = await projectOf(user, args.projet_id ?? "");
  if (!project) throw new Error("Projet introuvable : relis voir_conversations.");
  const via = await relay(user, actorOf(user), project.machine_id, {
    kind: "note",
    project_id: project.id,
    payload: { text },
  });
  if (via) {
    if (!via.ok) throw new Error(`Le PC a refusé : ${via.error}`);
    return `Noté dans les notes de « ${project.name} ».`;
  }
  const ins = await user
    .from("requests")
    .insert({ project_id: project.id, kind: "note", payload: { text } });
  if (ins.error) throw refusal(ins.error, "ajouter une note");
  return `Noté dans les notes de « ${project.name} ».`;
}

// ─── Les process ─────────────────────────────────────────────────────────────
//
// Tout se passe sur le poste : l'état d'une tâche est un fichier, et la base
// n'en sait rien. On passe donc **par la porte, ou pas du tout** — une demande
// qui attendrait dans `requests` lancerait une tâche, ou trancherait une porte,
// des heures après que l'humain l'a dit.

/** Le temps de regarder les images à l'écran, sans laisser de lien durable. */
const LINK_SECS = 3600;

async function onProcess(user: Db, projet: string | undefined, payload: Record<string, unknown>, late: string) {
  const project = await projectOf(user, projet ?? "");
  if (!project) throw new Error("Projet introuvable : relis voir_conversations.");
  const machines = await machinesOf(user);
  if (!alive(machines.get(project.machine_id))) {
    throw new Error("Le PC est éteint ou better-vibes est fermé : les process ne se voient et ne se pilotent que PC allumé. Rien n'est fait.");
  }
  const via = await relay(user, actorOf(user), project.machine_id, {
    kind: "process",
    project_id: project.id,
    payload,
  });
  if (!via) throw new Error("Le PC est allumé mais ne répond pas en direct : rien n'est fait. Réessaie dans un instant.");
  if (!via.ok) {
    if (/geste inconnu/.test(via.error)) {
      throw new Error("Better Vibes sur ce PC est trop ancien pour les process : il faut la version 0.7.8 ou plus.");
    }
    throw new Error(via.error);
  }
  if (via.accepted) return late;
  const got = (via.result ?? {}) as { text?: string; images?: { p: string; s: string }[] };
  const out = [got.text ?? ""];
  const images = got.images ?? [];
  if (images.length) {
    const signed = await user.storage.from("attachments").createSignedUrls(images.map((i) => i.s), LINK_SECS);
    const links = images.flatMap((i, n) => {
      const url = signed.data?.[n]?.signedUrl;
      return url ? [`- ${i.p.split("/").pop()} : ${url}`] : [];
    });
    if (links.length) out.push("Images (liens valables une heure) :", ...links);
  }
  return out.join("\n");
}

const seeProcesses = (user: Db, a: { projet_id?: string }) =>
  onProcess(user, a.projet_id, { action: "list" }, "Le PC met du temps à répondre : rappelle voir_process dans un instant.");

const startTask = (user: Db, a: { projet_id?: string; process_id?: string; entrees?: Record<string, unknown> }) =>
  onProcess(
    user,
    a.projet_id,
    { action: "start", process: a.process_id ?? "", inputs: a.entrees ?? {} },
    "Le PC a reçu la demande sans encore confirmer. Ne la relance pas, elle partirait en double : voir_process dira si la tâche existe."
  );

const readTask = (user: Db, a: { projet_id?: string; tache_id?: string }) =>
  onProcess(user, a.projet_id, { action: "read", task: a.tache_id ?? "" }, "Le PC met du temps à répondre : rappelle lire_tache dans un instant.");

const answerTask = (
  user: Db,
  a: { projet_id?: string; tache_id?: string; porte?: string; reponse?: string; remarques?: string }
) =>
  onProcess(
    user,
    a.projet_id,
    { action: "answer", task: a.tache_id ?? "", gate: a.porte ?? "", answer: a.reponse ?? "", remarks: a.remarques ?? "" },
    "Le PC a reçu la réponse sans encore confirmer : lire_tache dira si la tâche a avancé."
  );

// ─── Les commandes déclarées ─────────────────────────────────────────────────
//
// Le poste publie `.better-vibes/commands.json` dans `projects.commands`. On
// valide ici pour répondre vite et clairement ; le poste relit son fichier et
// revalide avant de lancer quoi que ce soit (`src-tauri/src/commands.rs`) :
// ce qui passe par ici n'est qu'un identifiant et des valeurs, jamais une
// ligne de commande.

interface CmdParam {
  name: string;
  description?: string;
  type: "enum" | "int" | "text";
  values?: string[];
  min?: number | null;
  max?: number | null;
  maxLength?: number | null;
  default?: unknown;
}
interface Cmd {
  id: string;
  name: string;
  description?: string;
  params?: CmdParam[];
  timeoutSecs?: number | null;
}

/** Ce qu'on attend au plus le résultat : l'app Claude abandonne vers 30 s. */
const RUN_WAIT_MS = 25_000;
/** Une demande que le poste n'a pas prise d'ici là ne sera pas exécutée. */
const RUN_EXPIRES_MS = 60_000;

function paramLine(p: CmdParam) {
  let t: string;
  if (p.type === "enum") t = `une valeur parmi : ${(p.values ?? []).join(", ")}`;
  else if (p.type === "int") {
    const lo = p.min ?? null;
    const hi = p.max ?? null;
    t = lo !== null && hi !== null ? `entier de ${lo} à ${hi}` : lo !== null ? `entier ≥ ${lo}` : hi !== null ? `entier ≤ ${hi}` : "entier";
  } else t = `texte${p.maxLength ? `, ${p.maxLength} caractères au plus` : ""}`;
  const opt = p.default !== undefined && p.default !== null ? ` (facultatif, ${JSON.stringify(p.default)} par défaut)` : "";
  return `    · ${p.name} : ${t}${opt}${p.description ? ` — ${plain(p.description)}` : ""}`;
}

async function seeCommands(user: Db, args: { projet?: string }) {
  const [machines, p] = await Promise.all([
    machinesOf(user),
    user.from("projects").select("id,machine_id,name,commands").order("name"),
  ]);
  if (p.error) throw new Error(p.error.message);
  const filter = args.projet?.trim().toLowerCase();
  const rows = (p.data as (Project & { commands: Cmd[] | null })[]).filter(
    (x) => !filter || x.name.toLowerCase().includes(filter)
  );
  const out: string[] = [];
  for (const pr of rows) {
    const list = pr.commands ?? [];
    if (!list.length) continue;
    // Une commande qu'on n'a pas le droit de lancer ne s'annonce pas.
    const may = await user.rpc("my_commands", { p: pr.id });
    if (may.error || !may.data) continue;
    const m = machines.get(pr.machine_id);
    const pc = alive(m) ? "PC allumé" : "PC éteint ou better-vibes fermé : rien ne peut être lancé";
    out.push(`Projet « ${pr.name} » [projet_id: ${pr.id}] — ${pc}`);
    for (const c of list) {
      out.push(`  - « ${c.name} » [commande: ${c.id}]${c.description ? ` — ${plain(c.description)}` : ""}`);
      const ps = c.params ?? [];
      if (ps.length) {
        out.push("    Paramètres :");
        ps.forEach((x) => out.push(paramLine(x)));
      } else out.push("    Sans paramètre.");
    }
  }
  if (out.length) return out.join("\n");
  return filter
    ? `Aucune commande déclarée dans un projet dont le nom contient « ${args.projet} ».`
    : "Aucun projet relié ne déclare de commande.";
}

/** Les valeurs, vérifiées contre la déclaration publiée. */
function checkArgs(c: Cmd, given: Record<string, unknown>) {
  const ps = c.params ?? [];
  for (const k of Object.keys(given)) {
    if (!ps.some((p) => p.name === k)) throw new Error(`Paramètre inconnu : ${k}. Attendus : ${ps.map((p) => p.name).join(", ") || "aucun"}.`);
  }
  const out: Record<string, unknown> = {};
  for (const p of ps) {
    let v = given[p.name];
    if (v === undefined || v === null || v === "") {
      if (p.default !== undefined && p.default !== null) continue;
      throw new Error(`Paramètre manquant : ${p.name} (${paramLine(p).trim().slice(2)}).`);
    }
    if (p.type === "enum") {
      // Une dictée met parfois une majuscule ou un accent de trop.
      const s = String(v).trim();
      const hit = (p.values ?? []).find(
        (x) => x === s || x.localeCompare(s, "fr", { sensitivity: "base" }) === 0
      );
      if (!hit) throw new Error(`${p.name} : « ${s} » n'existe pas. Valeurs : ${(p.values ?? []).join(", ")}.`);
      v = hit;
    } else if (p.type === "int") {
      const n = typeof v === "number" ? v : Number(String(v).trim().replace(/\s*%$/, ""));
      if (!Number.isInteger(n)) throw new Error(`${p.name} : un nombre entier.`);
      if ((p.min ?? null) !== null && n < p.min!) throw new Error(`${p.name} : ${p.min} au moins.`);
      if ((p.max ?? null) !== null && n > p.max!) throw new Error(`${p.name} : ${p.max} au plus.`);
      v = n;
    } else {
      if (typeof v !== "string") throw new Error(`${p.name} : du texte.`);
    }
    out[p.name] = v;
  }
  return out;
}

async function runCommand(
  user: Db,
  args: { projet_id?: string; commande?: string; parametres?: Record<string, unknown> }
) {
  const p = await user
    .from("projects")
    .select("id,machine_id,name,commands")
    .eq("id", /^[0-9a-f-]{36}$/i.test(args.projet_id ?? "") ? args.projet_id! : "00000000-0000-0000-0000-000000000000")
    .maybeSingle();
  if (!p.data) throw new Error("Projet introuvable : relis voir_commandes.");
  const project = p.data as Project & { commands: Cmd[] | null };
  const c = (project.commands ?? []).find((x) => x.id === args.commande);
  if (!c) throw new Error(`Pas de commande « ${args.commande} » dans « ${project.name} » : relis voir_commandes.`);
  const given = args.parametres && typeof args.parametres === "object" ? args.parametres : {};
  const values = checkArgs(c, given);

  const machines = await machinesOf(user);
  const m = machines.get(project.machine_id);
  if (!alive(m)) {
    throw new Error(
      `Pas lancé : le PC${m ? ` « ${m.name} »` : ""} est éteint ou better-vibes y est fermé${m ? ` (vu ${ago(m.last_seen)})` : ""}. Une commande ne s'exécute que PC allumé, rien n'est mis en attente.`
    );
  }

  const ins = await user
    .from("requests")
    .insert({
      project_id: project.id,
      kind: "command",
      payload: {
        command: c.id,
        args: values,
        expires: new Date(Date.now() + RUN_EXPIRES_MS).toISOString(),
      },
    })
    .select("id")
    .single();
  if (ins.error) throw refusal(ins.error, "lancer des commandes");
  const id = ins.data.id;

  const until = Date.now() + RUN_WAIT_MS;
  while (Date.now() < until) {
    await new Promise((r) => setTimeout(r, 700));
    const r = await user.from("requests").select("status,result,handled_at").eq("id", id).maybeSingle();
    if (!r.data) throw new Error("La demande a disparu sans résultat.");
    if (r.data.status === "pending") continue;
    await user.from("requests").delete().eq("id", id);
    if (r.data.status === "failed") {
      const why = (r.data.result as { error?: string } | null)?.error ?? "raison inconnue";
      throw new Error(`« ${c.name} » refusée par le PC : ${why}`);
    }
    const o = r.data.result as { code: number | null; stdout: string; stderr: string; timedOut: boolean; ms: number };
    const said: string[] = [];
    if (o.timedOut) said.push(`« ${c.name} » arrêtée au bout de son délai (${Math.round(o.ms / 1000)} s).`);
    else if (o.code === 0) said.push(`« ${c.name} » terminée (${(o.ms / 1000).toFixed(1)} s).`);
    else said.push(`« ${c.name} » a échoué, code ${o.code}.`);
    const outText = o.stdout?.trim();
    if (outText) said.push(`Sortie :\n${outText.slice(-3000)}`);
    const errText = o.stderr?.trim();
    if (errText && o.code !== 0) said.push(`Erreurs :\n${errText.slice(-1500)}`);
    if (!outText && !(errText && o.code !== 0)) said.push("Aucune sortie.");
    return said.join("\n");
  }
  // Le poste l'a peut-être prise : elle finira, mais on ne saura pas ici.
  const r = await user.from("requests").select("handled_at").eq("id", id).maybeSingle();
  if (!r.data?.handled_at) {
    await user.from("requests").delete().eq("id", id).is("handled_at", null);
    throw new Error(
      "Pas lancé : le PC n'a pas pris la demande. better-vibes y est peut-être trop ancien (les commandes demandent la dernière version), ou le projet n'y est pas ouvert à l'accès téléphone."
    );
  }
  return `« ${c.name} » est lancée sur le PC mais n'a pas fini en ${RUN_WAIT_MS / 1000} s : son résultat ne reviendra pas ici.`;
}

// ─── Le protocole ────────────────────────────────────────────────────────────

interface Rpc {
  jsonrpc: "2.0";
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

async function call(user: Db, name: string, args: Record<string, unknown>) {
  switch (name) {
    case "voir_conversations":
      return seeConversations(user, args);
    case "lire_conversation":
      return readConversation(user, args);
    case "envoyer":
      return sendAndSay(user, args);
    case "renommer":
      return rename(user, args);
    case "archiver":
      return archive(user, args, true);
    case "desarchiver":
      return archive(user, args, false);
    case "repondre":
      return respond(user, args);
    case "noter":
      return note(user, args);
    case "voir_commandes":
      return seeCommands(user, args);
    case "voir_process":
      return seeProcesses(user, args);
    case "lancer_process":
      return startTask(user, args);
    case "lire_tache":
      return readTask(user, args);
    case "repondre_tache":
      return answerTask(user, args);
    case "lancer_commande":
      return runCommand(user, args);
    default:
      throw new Error(`outil inconnu : ${name}`);
  }
}

async function answer(user: Db, m: Rpc): Promise<unknown | null> {
  const ok = (result: unknown) => ({ jsonrpc: "2.0", id: m.id, result });
  // Une notification (sans id) n'attend pas de réponse.
  if (m.id === undefined || m.id === null) return null;
  switch (m.method) {
    case "initialize": {
      const asked = String(m.params?.protocolVersion ?? "");
      return ok({
        protocolVersion: VERSIONS.includes(asked) ? asked : VERSIONS[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: "better-vibes", title: "Better Vibes", version: "1.0.0" },
        instructions: INSTRUCTIONS,
      });
    }
    case "ping":
      return ok({});
    case "tools/list":
      return ok({ tools: TOOLS });
    case "tools/call": {
      const name = String(m.params?.name ?? "");
      const args = (m.params?.arguments ?? {}) as Record<string, unknown>;
      try {
        const text = await call(user, name, args);
        return ok({ content: [{ type: "text", text }] });
      } catch (e) {
        const text = e instanceof Error ? e.message : String(e);
        return ok({ content: [{ type: "text", text }], isError: true });
      }
    }
    default:
      return { jsonrpc: "2.0", id: m.id, error: { code: -32601, message: `méthode inconnue : ${m.method}` } };
  }
}

/** Qui parle, pour chaque client : le relais le nomme au poste (`relay.ts`). */
const actors = new WeakMap<Db, string>();
const actorOf = (user: Db) => actors.get(user) ?? "";

async function userOf(req: Request): Promise<Db | null> {
  const auth = req.headers.get("authorization") ?? "";
  if (!/^bearer\s+/i.test(auth)) return null;
  const token = auth.replace(/^bearer\s+/i, "").trim();
  const r = await admin.auth.getUser(token);
  if (r.error || !r.data.user) return null;
  const db = dbFor(token);
  actors.set(db, r.data.user.id);
  return db;
}

Deno.serve(async (req) => {
  const url = new URL(req.url);
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });

  // Où se connecter : lu par l'app Claude après notre 401.
  if (req.method === "GET" && url.pathname.endsWith("oauth-protected-resource")) {
    return json(200, {
      resource: RESOURCE,
      authorization_servers: [ISSUER],
      bearer_methods_supported: ["header"],
      resource_name: "Better Vibes",
    });
  }
  if (req.method !== "POST") return json(405, { error: "POST" }, { allow: "POST, OPTIONS" });

  const user = await userOf(req);
  if (!user) {
    return json(
      401,
      { error: "unauthorized" },
      { "www-authenticate": `Bearer resource_metadata="${METADATA}"` }
    );
  }

  let body: Rpc | Rpc[];
  try {
    body = await req.json();
  } catch {
    return json(400, { jsonrpc: "2.0", id: null, error: { code: -32700, message: "JSON invalide" } });
  }
  if (Array.isArray(body)) {
    const out = (await Promise.all(body.map((m) => answer(user, m)))).filter((x) => x !== null);
    return out.length ? json(200, out) : new Response(null, { status: 202, headers: CORS });
  }
  const out = await answer(user, body);
  return out === null ? new Response(null, { status: 202, headers: CORS }) : json(200, out);
});
