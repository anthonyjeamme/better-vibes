import { useCallback, useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { NAME, prefs } from "./prefs";
import { MACHINE_ID, remote, useRemote } from "./remote";

/**
 * **Les organisations : des gens qui travaillent ensemble, et peuvent
 * s'écrire.**
 *
 * On invite par email (`supabase/orgs.sql`) ; la personne récupère
 * l'invitation en se connectant avec cette adresse. Un membre peut écrire dans
 * l'inbox d'un autre : c'est l'outil `send_to` de l'agent, « envoie ça à
 * Boris ». Le message arrive sans projet, dans l'inbox de tous les siens.
 */
export type Role = "owner" | "admin" | "member";

export interface Member {
  email: string;
  user_id: string | null;
  role: Role;
  /** Le nom donné dans ses préférences, sinon vide : on montre l'email. */
  name: string;
}

export interface Org {
  id: string;
  name: string;
  /** Mon rôle dans celle-ci. */
  role: Role;
  members: Member[];
}

async function me() {
  const c = remote.client();
  if (!c) return null;
  const { data } = await c.auth.getSession();
  const u = data.session?.user;
  return c && u ? { c, id: u.id, email: (u.email ?? "").toLowerCase() } : null;
}

function fail(e: { message: string } | null) {
  if (e) throw new Error(e.message);
}

async function list(): Promise<Org[]> {
  const m = await me();
  if (!m) return [];
  const { c, id } = m;
  const mine = await c.from("org_members").select("org_id,role").eq("user_id", id);
  // Sans `supabase/orgs.sql`, la table manque : pas d'organisation.
  if (mine.error) {
    console.warn("[orgs]", mine.error.message);
    return [];
  }
  const ids = mine.data.map((r) => r.org_id as string);
  if (!ids.length) return [];
  const [orgs, members] = await Promise.all([
    c.from("orgs").select("id,name").in("id", ids).order("created_at"),
    c.from("org_members").select("org_id,email,user_id,role").in("org_id", ids).order("created_at"),
  ]);
  fail(orgs.error);
  fail(members.error);
  const users = [...new Set((members.data ?? []).map((r) => r.user_id).filter(Boolean))];
  const profiles = users.length
    ? await c.from("profiles").select("id,name").in("id", users)
    : { data: [], error: null };
  const nameOf = new Map((profiles.data ?? []).map((p) => [p.id as string, p.name as string]));
  return (orgs.data ?? []).map((o) => ({
    id: o.id,
    name: o.name,
    role: mine.data.find((r) => r.org_id === o.id)?.role ?? "member",
    members: (members.data ?? [])
      .filter((r) => r.org_id === o.id)
      .map((r) => ({
        email: r.email,
        user_id: r.user_id,
        role: r.role,
        name: (r.user_id && nameOf.get(r.user_id)) || "",
      })),
  }));
}

export const orgs = {
  list,

  async create(name: string) {
    const m = await me();
    if (!m) throw new Error("Pas connecté.");
    fail((await m.c.rpc("create_org", { org_name: name.trim() })).error);
  },

  async invite(orgId: string, email: string) {
    const m = await me();
    if (!m) throw new Error("Pas connecté.");
    const address = email.trim().toLowerCase();
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(address)) throw new Error("Adresse invalide.");
    fail((await m.c.from("org_members").insert({ org_id: orgId, email: address })).error);
  },

  /** Nommer un admin, ou le redevenir simple membre. Le propriétaire seul. */
  async setRole(orgId: string, email: string, role: "admin" | "member") {
    const m = await me();
    if (!m) throw new Error("Pas connecté.");
    fail((await m.c.rpc("set_member_role", { o: orgId, member_email: email, new_role: role })).error);
  },

  /** Retirer quelqu'un — ou soi-même : c'est partir. */
  async remove(orgId: string, email: string) {
    const m = await me();
    if (!m) throw new Error("Pas connecté.");
    fail((await m.c.from("org_members").delete().eq("org_id", orgId).eq("email", email)).error);
  },

  /**
   * Ce que les autres voient de moi, et les invitations faites à mon adresse.
   * Appelé à chaque synchronisation du poste ; sans `orgs.sql`, ça échoue sans
   * bruit.
   */
  async announce() {
    const m = await me();
    if (!m) return;
    const name = prefs.get(NAME)?.trim() ?? "";
    const up = await m.c
      .from("profiles")
      .upsert({ id: m.id, email: m.email, name, updated_at: new Date().toISOString() });
    if (up.error) return;
    await m.c.rpc("claim_invites");
  },
};

/**
 * **À qui un projet de ce poste est ouvert, et jusqu'où.**
 *
 * Un projet accessible de l'extérieur ne l'est d'abord que pour soi. L'ouvrir
 * à une organisation pose un **plafond** (`supabase/access.sql`,
 * `project_shares`) : le niveau le plus haut que ses admins pourront donner à
 * un membre, et si les commandes déclarées peuvent l'être. Ce sont eux qui
 * distribuent ensuite, membre par membre, dans l'app web.
 *
 * 0 : fermé · 1 : lire · 2 : écrire · 3 : décider (plans, permissions, push).
 */
export interface Share {
  /** L'identifiant du projet sur ce poste. */
  project: string;
  org_id: string;
  max_level: number;
  allow_commands: boolean;
}

export const shares = {
  /** Les ouvertures des projets de ce poste, et la ligne de chacun dans la base. */
  async list(): Promise<{ rows: Record<string, string>; shares: Share[] }> {
    const m = await me();
    if (!m) return { rows: {}, shares: [] };
    await prefs.settled();
    const machine = (await invoke<Record<string, string>>("prefs_read"))[MACHINE_ID];
    if (!machine) return { rows: {}, shares: [] };
    const p = await m.c.from("projects").select("id,local_id").eq("machine_id", machine);
    fail(p.error);
    const rows = Object.fromEntries((p.data ?? []).map((x) => [x.local_id as string, x.id as string]));
    const ids = Object.values(rows);
    if (!ids.length) return { rows, shares: [] };
    const s = await m.c
      .from("project_shares")
      .select("project_id,org_id,max_level,allow_commands")
      .in("project_id", ids);
    // Sans `supabase/access.sql`, la table manque : rien n'est ouvert.
    if (s.error) return { rows, shares: [] };
    const local = new Map(Object.entries(rows).map(([k, v]) => [v, k]));
    return {
      rows,
      shares: (s.data ?? []).map((x) => ({
        project: local.get(x.project_id as string)!,
        org_id: x.org_id as string,
        max_level: x.max_level as number,
        allow_commands: x.allow_commands as boolean,
      })),
    };
  },

  /** Ouvrir, changer le plafond, ou refermer (`level` 0). */
  async set(row: string, orgId: string, level: number, commands: boolean) {
    const m = await me();
    if (!m) throw new Error("Pas connecté.");
    if (level <= 0) {
      fail((await m.c.from("project_shares").delete().eq("project_id", row).eq("org_id", orgId)).error);
      return;
    }
    fail(
      (
        await m.c
          .from("project_shares")
          .upsert({ project_id: row, org_id: orgId, max_level: level, allow_commands: commands })
      ).error
    );
  },
};

export function useOrgs() {
  const { email } = useRemote();
  const [value, setValue] = useState<Org[] | null>(null);
  const reload = useCallback(() => {
    void list()
      .then(setValue)
      .catch(() => setValue([]));
  }, []);
  useEffect(() => {
    if (email) reload();
  }, [email, reload]);
  return { orgs: value, reload };
}

/** Pour comparer un nom dit à voix haute à un nom écrit : sans casse ni accents. */
const plain = (s: string) =>
  s
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .trim();

interface Person {
  user_id: string;
  org_id: string;
  email: string;
  name: string;
}

/**
 * Qui est « Boris » ? L'email exact d'abord ; sinon le nom, ou un de ses mots,
 * ou le début de l'adresse. Plus d'une personne : on ne choisit pas au hasard.
 */
function resolve(people: Person[], to: string): Person | string {
  const q = plain(to);
  const exact = people.filter((p) => p.email === q);
  if (exact.length === 1) return exact[0];
  const hits = people.filter((p) => {
    const name = plain(p.name);
    const local = p.email.split("@")[0];
    return (
      name === q ||
      name.split(/\s+/).includes(q) ||
      local === q ||
      local.split(/[._-]/).includes(q) ||
      (q.length >= 3 && (name.startsWith(q) || local.startsWith(q)))
    );
  });
  const unique = [...new Map(hits.map((p) => [p.user_id, p])).values()];
  const known = [...new Map(people.map((p) => [p.user_id, p])).values()]
    .map((p) => (p.name ? `${p.name} <${p.email}>` : p.email))
    .join(", ");
  if (unique.length === 1) return unique[0];
  if (unique.length > 1)
    return `Plusieurs personnes correspondent à « ${to} » : ${unique
      .map((p) => (p.name ? `${p.name} <${p.email}>` : p.email))
      .join(", ")}. Précise avec l'email.`;
  return people.length
    ? `Personne ne correspond à « ${to} » dans tes organisations. Personnes connues : ${known}.`
    : "Tu n'as personne à qui écrire : crée une organisation et invite quelqu'un (Ton compte → Organisations), et il doit s'être connecté au moins une fois.";
}

async function send(to: string, title: string, message: string): Promise<string> {
  const m = await me();
  if (!m) throw new Error("Better Vibes n'est pas connecté à un compte sur ce poste.");
  const all = await list();
  const people: Person[] = all.flatMap((o) =>
    o.members
      .filter((x) => x.user_id && x.user_id !== m.id)
      .map((x) => ({ user_id: x.user_id!, org_id: o.id, email: x.email, name: x.name }))
  );
  const who = resolve(people, to);
  if (typeof who === "string") throw new Error(who);
  const r = await m.c.from("inbox").insert({
    user_id: who.user_id,
    from_user: m.id,
    org_id: who.org_id,
    sender: prefs.get(NAME)?.trim() || m.email,
    external_id: crypto.randomUUID(),
    kind: "task",
    title: title.trim().slice(0, 120),
    body: message.trim(),
  });
  fail(r.error);
  return `Envoyé à ${who.name || who.email} : c'est dans son inbox.`;
}

/**
 * Prend les envois demandés par l'agent (`send_to` côté Rust). **Une seule
 * fenêtre** les prend, sous verrou comme le battement : sinon chaque fenêtre
 * ouverte écrirait le même message.
 */
let started = false;
export function startOrgSend() {
  if (started) return;
  started = true;
  void navigator.locks.request("better-vibes.org.send", () => {
    void listen<{ sendId: number; to: string; title: string; message: string }>(
      "org://send",
      async (e) => {
        const { sendId, to, title, message } = e.payload;
        const reply = await send(to, title, message)
          .then((text) => ({ ok: true, text }))
          .catch((err) => ({ ok: false, text: err instanceof Error ? err.message : String(err) }));
        await invoke("mcp_reply", { id: sendId, text: JSON.stringify(reply) });
      }
    );
    return new Promise<never>(() => {});
  });
}
