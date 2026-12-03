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
// Peu d'outils (cinq), exprès : en vocal, l'app Claude n'en montre qu'une partie
// quand un connecteur en a beaucoup. Et chaque appel rend la main vite : elle
// abandonne un outil au bout d'une trentaine de secondes.
//
// Voir `docs/vocal.md`.

import { createClient } from "jsr:@supabase/supabase-js@2";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const db = createClient(SUPABASE_URL, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, {
  auth: { persistSession: false },
});

/** L'adresse publique du connecteur : celle qu'on colle dans l'app Claude. */
const RESOURCE = `${SUPABASE_URL}/functions/v1/voice`;
const METADATA = `${RESOURCE}/.well-known/oauth-protected-resource`;
const ISSUER = `${SUPABASE_URL}/auth/v1`;

const VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];

/** Un poste qui n'a pas battu depuis ça est fermé (il bat chaque minute). */
const ALIVE_MS = 3 * 60_000;
/** Ce qu'on attend qu'un poste prenne une demande avant de rendre la main. */
const WAIT_MS = 10_000;

/** Ce que l'agent lit sous un message dicté. */
const SIGNED = "\n\n— dicté à l'oral (app Claude, vocal) : un mot peut avoir été mal transcrit.";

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
- Une permission ou un plan à valider ne se valide pas d'ici : dis-lui qu'il le fasse depuis l'app mobile Better Vibes ou le PC.`;

const TOOLS = [
  {
    name: "voir_conversations",
    title: "Voir les conversations",
    description:
      "Les projets de l'humain et leurs conversations récentes : titre, état (en cours, prête, attend sa réponse), dernière réponse de l'agent, et si le PC est allumé. À appeler avant d'envoyer, pour choisir la conversation. Rend les identifiants à passer aux autres outils.",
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
    name: "lire_conversation",
    title: "Lire une conversation",
    description:
      "Où en est une conversation : son état, ce que l'agent fait en ce moment, la question qu'il attend, et les derniers messages échangés.",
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
      "Envoie une demande à un agent : dans une conversation existante (conversation_id), ou dans une nouvelle conversation d'un projet (projet_id, sans conversation_id). Si l'agent est en plein travail, la demande se glisse dans son tour. Rend vite : « transmis », ou que le PC ne l'a pas encore prise.",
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
      },
      required: ["texte"],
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
}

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
    .replace(/[#*_`>|]/g, "")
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

async function machinesOf(user: string) {
  const r = await db.from("machines").select("id,name,last_seen").eq("user_id", user);
  if (r.error) throw new Error(r.error.message);
  return new Map((r.data as Machine[]).map((m) => [m.id, m]));
}

async function projectOf(user: string, id: string): Promise<Project | null> {
  if (!/^[0-9a-f-]{36}$/i.test(id)) return null;
  const r = await db
    .from("projects")
    .select("id,machine_id,name")
    .eq("user_id", user)
    .eq("id", id)
    .maybeSingle();
  return (r.data as Project | null) ?? null;
}

async function seeConversations(user: string, args: { projet?: string }) {
  const [machines, p, c] = await Promise.all([
    machinesOf(user),
    db.from("projects").select("id,machine_id,name").eq("user_id", user).order("name"),
    db
      .from("conversations")
      .select("id,project_id,title,state,last_reply,updated_at")
      .eq("user_id", user)
      .eq("kind", "")
      .order("updated_at", { ascending: false })
      .limit(200),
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
  const convs = c.data as Conv[];
  const out: string[] = [];
  for (const pr of projects) {
    const m = machines.get(pr.machine_id);
    const pc = m
      ? alive(m)
        ? `PC « ${m.name} » allumé`
        : `PC « ${m.name} » éteint ou better-vibes fermé (vu ${ago(m.last_seen)}) : ce qu'on envoie attendra`
      : "PC inconnu";
    out.push(`Projet « ${pr.name} » [projet_id: ${pr.id}] — ${pc}`);
    const mine = convs.filter((x) => x.project_id === pr.id).slice(0, 12);
    if (!mine.length) out.push("  (aucune conversation)");
    for (const x of mine) {
      // La fin de la réponse, pas son début : une liste de douze réponses
      // entières serait trop longue à dire. Le tout se lit par lire_conversation.
      const last = x.last_reply ? ` Fin de la dernière réponse : « ${tail(x.last_reply, 400)} »` : "";
      out.push(
        `  - « ${x.title || "Sans titre"} » [conversation_id: ${x.id}] — ${STATE[x.state] ?? x.state}, ${ago(x.updated_at)}.${last}`
      );
    }
  }
  return out.join("\n");
}

async function readConversation(user: string, args: { conversation_id?: string }) {
  const id = args.conversation_id ?? "";
  if (!/^[0-9a-f-]{36}$/i.test(id)) throw new Error("conversation_id manquant ou invalide.");
  const [c, a] = await Promise.all([
    db
      .from("conversations")
      .select("title,state,last_reply,transcript,activity,updated_at")
      .eq("user_id", user)
      .eq("id", id)
      .maybeSingle(),
    db
      .from("asks")
      .select("question")
      .eq("user_id", user)
      .eq("conversation_id", id)
      .is("answer", null),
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
  for (const q of (a.data ?? []) as { question: string }[]) {
    out.push(
      `Il attend une réponse : « ${plain(q.question)} ». À valider depuis l'app mobile Better Vibes ou le PC.`
    );
  }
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
  user: string,
  args: { texte?: string; conversation_id?: string; projet_id?: string; titre?: string }
) {
  const text = args.texte?.trim();
  if (!text) throw new Error("texte vide.");

  let project: Project | null;
  let row: Record<string, unknown>;
  let where: string;
  if (args.conversation_id) {
    const c = await db
      .from("conversations")
      .select("id,project_id,title")
      .eq("user_id", user)
      .eq("id", args.conversation_id)
      .maybeSingle();
    if (!c.data) throw new Error("Conversation introuvable : relis voir_conversations.");
    project = await projectOf(user, c.data.project_id);
    row = { conversation_id: c.data.id, payload: { text: text + SIGNED } };
    where = `la conversation « ${c.data.title || "Sans titre"} »`;
  } else if (args.projet_id) {
    project = await projectOf(user, args.projet_id);
    // Le suffixe dit d'où vient le fil ; le téléphone met `m`, le poste `p`.
    const title = args.titre?.trim().slice(0, 60);
    row = {
      payload: {
        text: text + SIGNED,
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

  const ins = await db
    .from("requests")
    .insert({ user_id: user, project_id: project.id, kind: "message", ...row })
    .select("id")
    .single();
  if (ins.error) throw new Error(ins.error.message);

  return await settle(user, ins.data.id, project, {
    done: `Transmis à ${where} du projet « ${project.name} ». L'agent s'y met.`,
    offline: `Déposé pour ${where} du projet « ${project.name} », mais le PC est éteint ou better-vibes est fermé : ça partira à sa réouverture.`,
    late: `Déposé pour ${where} du projet « ${project.name} ». Le PC ne l'a pas encore pris : il la prendra dès qu'il pourra.`,
  });
}

/** Attend un peu que le poste prenne la demande : il l'efface une fois faite,
 *  la marque `failed` s'il n'a pas pu. */
async function settle(
  user: string,
  id: string,
  project: Project,
  say: { done: string; offline: string; late: string }
) {
  const machines = await machinesOf(user);
  if (!alive(machines.get(project.machine_id))) return say.offline;
  const until = Date.now() + WAIT_MS;
  while (Date.now() < until) {
    await new Promise((r) => setTimeout(r, 1000));
    const r = await db.from("requests").select("status,result").eq("id", id).maybeSingle();
    if (!r.data) return say.done;
    if (r.data.status === "failed") {
      const why = (r.data.result as { error?: string } | null)?.error ?? "raison inconnue";
      throw new Error(`Le PC a refusé : ${why}`);
    }
  }
  return say.late;
}

async function rename(user: string, args: { conversation_id?: string; titre?: string }) {
  const title = args.titre?.trim().slice(0, 60);
  if (!title) throw new Error("titre vide.");
  const c = await db
    .from("conversations")
    .select("id,project_id,title")
    .eq("user_id", user)
    .eq("id", args.conversation_id ?? "")
    .maybeSingle();
  if (!c.data) throw new Error("Conversation introuvable : relis voir_conversations.");
  const project = await projectOf(user, c.data.project_id);
  if (!project) throw new Error("Projet introuvable : relis voir_conversations.");
  const ins = await db
    .from("requests")
    .insert({
      user_id: user,
      project_id: project.id,
      conversation_id: c.data.id,
      kind: "rename",
      payload: { title },
    })
    .select("id")
    .single();
  if (ins.error) throw new Error(ins.error.message);
  const from = c.data.title || "Sans titre";
  return await settle(user, ins.data.id, project, {
    done: `« ${from} » s'appelle maintenant « ${title} ».`,
    offline: `Renommage déposé, mais le PC est éteint ou better-vibes est fermé : ça se fera à sa réouverture.`,
    late: `Renommage déposé, pas encore fait. Si ça dure, better-vibes sur le PC n'est peut-être pas à jour.`,
  });
}

async function note(user: string, args: { projet_id?: string; texte?: string }) {
  const text = args.texte?.trim();
  if (!text) throw new Error("texte vide.");
  const project = await projectOf(user, args.projet_id ?? "");
  if (!project) throw new Error("Projet introuvable : relis voir_conversations.");
  const ins = await db
    .from("requests")
    .insert({ user_id: user, project_id: project.id, kind: "note", payload: { text } });
  if (ins.error) throw new Error(ins.error.message);
  return `Noté dans les notes de « ${project.name} ».`;
}

// ─── Le protocole ────────────────────────────────────────────────────────────

interface Rpc {
  jsonrpc: "2.0";
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

async function call(user: string, name: string, args: Record<string, unknown>) {
  switch (name) {
    case "voir_conversations":
      return seeConversations(user, args);
    case "lire_conversation":
      return readConversation(user, args);
    case "envoyer":
      return send(user, args);
    case "renommer":
      return rename(user, args);
    case "noter":
      return note(user, args);
    default:
      throw new Error(`outil inconnu : ${name}`);
  }
}

async function answer(user: string, m: Rpc): Promise<unknown | null> {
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

async function userOf(req: Request): Promise<string | null> {
  const auth = req.headers.get("authorization") ?? "";
  if (!/^bearer\s+/i.test(auth)) return null;
  const r = await db.auth.getUser(auth.replace(/^bearer\s+/i, "").trim());
  return r.error || !r.data.user ? null : r.data.user.id;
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
