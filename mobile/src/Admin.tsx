import { useCallback, useEffect, useState, type FormEvent, type ReactNode } from "react";
import { Plus } from "lucide-react";
import {
  supabase,
  type Machine,
  type MachineAccount,
  type Org,
  type OrgMember,
  type ProjectAccess,
  type ProjectShare,
  type Role,
} from "./supabase";
import { ago, managed, ONLINE, type Data } from "./data";

/**
 * Les organisations et les droits (`supabase/access.sql`) : qui en est, quelles
 * machines, quels projets leur sont ouverts, et ce que chacun peut y faire.
 *
 * Rien ici ne décide : la base refuse ce qui n'est pas permis. Ces écrans ne
 * montrent que les gestes qu'elle acceptera — et, si elle en refuse un quand
 * même, disent pourquoi avec ses mots.
 */

const ROLE: Record<Role, string> = { owner: "propriétaire", admin: "admin", member: "membre" };

const LEVELS: [number, string][] = [
  [1, "lire"],
  [2, "écrire"],
  [3, "décider"],
];

const levelName = (n: number) => LEVELS.find(([v]) => v === n)?.[1] ?? "";

type Result = { error: { message: string } | null };

/** Les lignes d'une lecture, ou l'erreur de la base. */
async function rows<T>(query: PromiseLike<{ data: unknown; error: { message: string } | null }>) {
  const { data, error } = await query;
  if (error) throw new Error(error.message);
  return (data ?? []) as T[];
}

/**
 * Ce qu'un écran lit, relu à la demande. À part de `useData` : ces tables ne
 * servent qu'ici, et seulement à qui administre.
 */
function useLoad<T>(read: () => Promise<T>, key: string) {
  const [value, setValue] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [turn, setTurn] = useState(0);
  useEffect(() => {
    let alive = true;
    read().then(
      (v) => {
        if (!alive) return;
        setValue(v);
        setError(null);
      },
      (e: unknown) => alive && setError(e instanceof Error ? e.message : String(e))
    );
    return () => {
      alive = false;
    };
    // `read` change à chaque rendu ; c'est `key` qui dit quand relire.
  }, [key, turn]);
  return { value, error, reload: useCallback(() => setTurn((n) => n + 1), []) };
}

/** Une écriture : son erreur reste à l'écran, et un succès relit tout. */
function useAct(after: () => void) {
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const run = async (write: () => PromiseLike<Result>) => {
    if (busy) return false;
    setBusy(true);
    const { error } = await write();
    setError(error?.message ?? null);
    if (!error) after();
    setBusy(false);
    return !error;
  };
  return { error, busy, run };
}

/**
 * Un geste qu'on ne rattrape pas : le premier appui arme, le second agit. Il
 * se désarme tout seul — un bouton resté rouge finirait par être touché sans
 * le vouloir.
 */
function Sure({ label, onYes }: { label: string; onYes: () => void }) {
  const [armed, setArmed] = useState(false);
  useEffect(() => {
    if (!armed) return;
    const h = setTimeout(() => setArmed(false), 4000);
    return () => clearTimeout(h);
  }, [armed]);
  return armed ? (
    <button
      type="button"
      className="small danger"
      onClick={() => {
        setArmed(false);
        onYes();
      }}
    >
      Confirmer
    </button>
  ) : (
    <button type="button" className="small" onClick={() => setArmed(true)}>
      {label}
    </button>
  );
}

function Section(props: { title: string; count?: number; children: ReactNode }) {
  return (
    <section className="card">
      <div className="card-head">
        <span className="card-title">{props.title}</span>
        {props.count !== undefined && <span className="meta">{props.count}</span>}
      </div>
      {props.children}
    </section>
  );
}

/** Le niveau, dans une liste : ce qui dépasse le plafond reste visible, grisé. */
function LevelPick(props: {
  value: number;
  /** Ce que vaut « rien » : aucun droit, ou ce qu'un admin a d'office. */
  none?: string;
  /** Les niveaux proposés ; tous par défaut. */
  from?: number;
  max?: number;
  label: string;
  onChange: (level: number) => void;
}) {
  return (
    <select
      className="pick"
      aria-label={props.label}
      value={props.value}
      onChange={(e) => props.onChange(Number(e.target.value))}
    >
      {props.none !== undefined && <option value={0}>{props.none}</option>}
      {LEVELS.filter(([v]) => v >= (props.from ?? 1)).map(([v, name]) => {
        const over = props.max !== undefined && v > props.max;
        return (
          <option key={v} value={v} disabled={over}>
            {over ? `${name} — plafond fixé par le propriétaire` : name}
          </option>
        );
      })}
    </select>
  );
}

// ─── Mes organisations ───────────────────────────────────────────────────────

export function Orgs(props: {
  data: Data;
  reload: () => Promise<void>;
  onOpen: (id: string) => void;
  onShares: () => void;
}) {
  const { data } = props;
  const mine = useLoad(
    () =>
      rows<Pick<OrgMember, "org_id" | "role">>(
        supabase.from("org_members").select("org_id,role").eq("user_id", data.me)
      ),
    data.me + data.orgs.length
  );
  const [name, setName] = useState("");
  const act = useAct(mine.reload);

  const create = async (e: FormEvent) => {
    e.preventDefault();
    if (!name.trim()) return;
    let made = "";
    const ok = await act.run(async () => {
      const r = await supabase.rpc("create_org", { org_name: name.trim() });
      if (!r.error) made = r.data as string;
      return r;
    });
    if (!ok) return;
    setName("");
    // L'écran de l'organisation la cherche dans ce que `useData` a lu.
    await props.reload();
    if (made) props.onOpen(made);
  };

  return (
    <div className="admin">
      {mine.error && <p className="error">{mine.error}</p>}

      {data.orgs.length === 0 ? (
        <p className="empty">
          Tu n'es dans aucune organisation. Crée la tienne pour ouvrir des projets à d'autres — ou
          demande qu'on t'invite, avec l'adresse de ce compte.
        </p>
      ) : (
        <section className="card list">
          {data.orgs.map((o) => {
            const role = mine.value?.find((m) => m.org_id === o.id)?.role;
            return (
              <button key={o.id} className="row" onClick={() => props.onOpen(o.id)}>
                <span className="row-title">{o.name}</span>
                {role && <span className="meta">{ROLE[role]}</span>}
                <span className="chevron">›</span>
              </button>
            );
          })}
        </section>
      )}

      <Section title="Nouvelle organisation">
        <form className="form-line" onSubmit={create}>
          <input
            placeholder="son nom"
            aria-label="Nom de l'organisation"
            value={name}
            onChange={(e) => setName(e.target.value)}
          />
          <button type="submit" className="small primary" disabled={act.busy || !name.trim()}>
            <Plus size={14} strokeWidth={2} />
            Créer
          </button>
        </form>
        {act.error && <p className="error in-card">{act.error}</p>}
      </Section>

      {managed(data).length > 0 && (
        <section className="card list">
          <button className="row" onClick={props.onShares}>
            <span className="row-title">Mes projets</span>
            <span className="meta">ce que tu leur ouvres</span>
            <span className="chevron">›</span>
          </button>
        </section>
      )}
    </div>
  );
}

// ─── Une organisation ────────────────────────────────────────────────────────

interface OrgData {
  members: OrgMember[];
  accounts: MachineAccount[];
  machines: Machine[];
  shares: ProjectShare[];
  access: ProjectAccess[];
}

const RANK: Record<Role, number> = { owner: 0, admin: 1, member: 2 };

export function OrgScreen(props: {
  data: Data;
  org: Org;
  now: number;
  reload: () => Promise<void>;
  onLeft: () => void;
}) {
  const { data, org, now } = props;

  const got = useLoad<OrgData>(async () => {
    const members = await rows<OrgMember>(
      supabase
        .from("org_members")
        .select("org_id,email,user_id,role")
        .eq("org_id", org.id)
        .order("created_at")
    );
    const admin = members.some((m) => m.user_id === data.me && m.role !== "member");
    // Le reste, la base ne le montre qu'aux admins : inutile de le demander.
    if (!admin) return { members, accounts: [], machines: [], shares: [], access: [] };
    const [accounts, machines, shares, access] = await Promise.all([
      rows<MachineAccount>(
        supabase
          .from("machine_accounts")
          .select("user_id,org_id,name,created_at,revoked_at")
          .eq("org_id", org.id)
          .is("revoked_at", null)
          .order("created_at")
      ),
      rows<Machine>(
        supabase.from("machines").select("id,name,last_seen,user_id,org_id").eq("org_id", org.id)
      ),
      rows<ProjectShare>(
        supabase
          .from("project_shares")
          .select("project_id,org_id,max_level,allow_commands")
          .eq("org_id", org.id)
          .order("created_at")
      ),
      rows<ProjectAccess>(
        supabase
          .from("project_access")
          .select("project_id,org_id,user_id,level,commands")
          .eq("org_id", org.id)
      ),
    ]);
    return { members, accounts, machines, shares, access };
  }, org.id + data.me);

  // Un droit changé ici change ce que les autres écrans doivent montrer.
  const after = () => {
    got.reload();
    void props.reload();
  };
  const act = useAct(after);
  const [email, setEmail] = useState("");
  const [code, setCode] = useState<string | null>(null);

  // Tant qu'un code est affiché, on attend une machine : on regarde si elle
  // est arrivée, plutôt que de laisser l'admin recharger la page.
  const { reload } = got;
  useEffect(() => {
    if (!code) return;
    const h = setInterval(reload, 5_000);
    return () => clearInterval(h);
  }, [code, reload]);

  if (!got.value) return got.error ? <p className="error">{got.error}</p> : null;
  const { accounts, machines, shares, access } = got.value;
  const members = [...got.value.members].sort((a, b) => RANK[a.role] - RANK[b.role]);
  const me = members.find((m) => m.user_id === data.me);
  const owner = me?.role === "owner";
  const admin = owner || me?.role === "admin";
  const nameOf = (m: OrgMember) => data.people.find((p) => p.id === m.user_id)?.name || m.email;

  const invite = async (e: FormEvent) => {
    e.preventDefault();
    const to = email.trim().toLowerCase();
    if (!to) return;
    const ok = await act.run(() => supabase.from("org_members").insert({ org_id: org.id, email: to }));
    if (ok) setEmail("");
  };
  const remove = (m: OrgMember) =>
    act.run(() => supabase.from("org_members").delete().eq("org_id", org.id).eq("email", m.email));
  const setRole = (m: OrgMember, role: Role) =>
    act.run(() =>
      supabase.rpc("set_member_role", { o: org.id, member_email: m.email, new_role: role })
    );
  const leave = async () => {
    if (!me) return;
    const { error } = await supabase
      .from("org_members")
      .delete()
      .eq("org_id", org.id)
      .eq("email", me.email);
    if (error) return void act.run(async () => ({ error }));
    await props.reload();
    props.onLeft();
  };
  const pair = () =>
    act.run(async () => {
      const r = await supabase.rpc("create_pairing", { o: org.id });
      if (!r.error) setCode(r.data as string);
      return r;
    });
  const revoke = (a: MachineAccount) =>
    act.run(() => supabase.rpc("revoke_machine", { account: a.user_id }));

  /**
   * Pose le droit d'un membre sur un projet. Pas de ligne vaut « aucun » — ou,
   * pour un admin, ce qu'il a d'office : on ne garde sa ligne que si elle lui
   * donne plus (décider, les commandes).
   */
  const grant = (share: ProjectShare, m: OrgMember, level: number, commands: boolean) => {
    if (!m.user_id) return;
    const key = { project_id: share.project_id, org_id: org.id, user_id: m.user_id };
    const elevated = m.role !== "member";
    if (elevated && (level >= 3 || commands)) level = Math.max(level, 2);
    else if (elevated) level = 0;
    void act.run(() =>
      level === 0
        ? supabase.from("project_access").delete().match(key)
        : supabase
            .from("project_access")
            .upsert(
              { ...key, level, commands, updated_at: new Date().toISOString() },
              { onConflict: "project_id,org_id,user_id" }
            )
    );
  };

  // Ceux qui ont un compte : une invitation en attente ne peut rien recevoir.
  const claimed = members.filter((m) => m.user_id);

  return (
    <div className="admin">
      {got.error && <p className="error">{got.error}</p>}
      {act.error && <p className="error">{act.error}</p>}

      <Section title="Membres" count={members.length}>
        {members.map((m) => (
          <div key={m.email} className="line">
            <span className="line-main">
              <span className="line-name">{nameOf(m)}</span>
              {nameOf(m) !== m.email && <span className="meta">{m.email}</span>}
            </span>
            {!m.user_id && <span className="tag wait">en attente</span>}
            <span className="tag">{ROLE[m.role]}</span>
            {owner && m.role !== "owner" && (
              <button
                className="small"
                onClick={() => void setRole(m, m.role === "admin" ? "member" : "admin")}
              >
                {m.role === "admin" ? "Retirer admin" : "Nommer admin"}
              </button>
            )}
            {m.user_id !== data.me && (owner ? m.role !== "owner" : admin && m.role === "member") && (
              <Sure label="Retirer" onYes={() => void remove(m)} />
            )}
          </div>
        ))}
        {admin && (
          <>
            <form className="form-line" onSubmit={invite}>
              <input
                type="email"
                placeholder="email à inviter"
                aria-label="Email à inviter"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
              />
              <button type="submit" className="small primary" disabled={act.busy || !email.trim()}>
                Inviter
              </button>
            </form>
            <p className="hint">
              Aucun mail n'est envoyé : dis-lui de se connecter avec cette adresse, l'invitation
              l'y attend.
            </p>
          </>
        )}
      </Section>

      {admin && (
        <Section title="Machines" count={accounts.length}>
          {accounts.length === 0 && (
            <p className="none">Aucune machine n'appartient à cette organisation.</p>
          )}
          {accounts.map((a) => {
            const m = machines.find((x) => x.user_id === a.user_id);
            const online = !!m && now - Date.parse(m.last_seen) < ONLINE;
            return (
              <div key={a.user_id} className="line">
                <span className={online ? "dot on" : "dot"} />
                <span className="line-main">
                  <span className="line-name">{m?.name || a.name || "Machine"}</span>
                  <span className="meta">
                    {!m ? "jamais vue" : online ? "en ligne" : ago(m.last_seen, now)}
                  </span>
                </span>
                <Sure label="Révoquer" onYes={() => void revoke(a)} />
              </div>
            );
          })}
          {code ? (
            <div className="pairing">
              <p className="code">{code}</p>
              <p className="hint">Valable 15 minutes, à taper une fois sur la machine.</p>
              <button className="link" onClick={() => setCode(null)}>
                Masquer
              </button>
            </div>
          ) : (
            <div className="form-line">
              <button className="small" disabled={act.busy} onClick={() => void pair()}>
                <Plus size={14} strokeWidth={2} />
                Appairer une machine
              </button>
            </div>
          )}
        </Section>
      )}

      {admin && (
        <Section title="Projets ouverts à cette organisation" count={shares.length}>
          {shares.length === 0 && (
            <p className="none">
              Aucun pour l'instant. C'est celui qui tient la machine qui ouvre un projet, depuis «
              Mes projets ».
            </p>
          )}
          {shares.map((s) => {
            const project = data.projects.find((p) => p.id === s.project_id);
            const machine = data.machines.find((m) => m.id === project?.machine_id);
            // Ce qu'un admin a sans qu'on lui donne rien : écrire, sous le plafond.
            const office = s.max_level >= 2 ? "admin : écrit d'office" : "admin : lit d'office";
            return (
              <div key={s.project_id} className="share">
                <div className="share-head">
                  <span className="line-name">{project?.name ?? "Projet"}</span>
                  {machine && <span className="meta">{machine.name}</span>}
                </div>
                <p className="hint">
                  Plafond : {levelName(s.max_level)} ·{" "}
                  {s.allow_commands ? "commandes permises" : "pas de commandes"}
                </p>
                {claimed.map((m) => {
                  const row = access.find(
                    (a) => a.project_id === s.project_id && a.user_id === m.user_id
                  );
                  const elevated = m.role !== "member";
                  const level = row?.level ?? 0;
                  const commands = !!row?.commands;
                  // Le compte de la machine a tout, quoi qu'on écrive ici.
                  const holder = !!machine?.user_id && machine.user_id === m.user_id;
                  return (
                    <div key={m.email} className="line grant">
                      <span className="line-main">
                        <span className="line-name">{nameOf(m)}</span>
                      </span>
                      {holder ? (
                        <span className="meta">sa machine : tous les droits</span>
                      ) : (
                        <>
                          <LevelPick
                            label={`Niveau de ${nameOf(m)} sur ${project?.name ?? "ce projet"}`}
                            value={elevated && level < 3 ? 0 : level}
                            none={elevated ? office : "aucun"}
                            from={elevated ? 3 : 1}
                            max={s.max_level}
                            onChange={(v) => grant(s, m, v, commands)}
                          />
                          <label className="check">
                            <input
                              type="checkbox"
                              checked={commands}
                              // Les commandes s'ajoutent à un niveau : sans
                              // aucun droit, il n'y a rien à compléter.
                              disabled={!s.allow_commands || (!elevated && level === 0)}
                              onChange={(e) => grant(s, m, level, e.target.checked)}
                            />
                            commandes
                          </label>
                        </>
                      )}
                    </div>
                  );
                })}
              </div>
            );
          })}
        </Section>
      )}

      {me && !owner && (
        <div className="form-line bare">
          <Sure label="Quitter cette organisation" onYes={() => void leave()} />
        </div>
      )}
    </div>
  );
}

// ─── Mes projets ─────────────────────────────────────────────────────────────

const COMMANDS_WARNING =
  "Attention : une commande agit pour de vrai sur la machine — un volet, un script.";

export function MyProjects(props: { data: Data; reload: () => Promise<void>; onOrgs: () => void }) {
  const { data } = props;
  const projects = managed(data);
  const ids = projects.map((p) => p.id);

  const got = useLoad(
    () =>
      ids.length
        ? rows<ProjectShare>(
            supabase
              .from("project_shares")
              .select("project_id,org_id,max_level,allow_commands")
              .in("project_id", ids)
              .order("created_at")
          )
        : Promise.resolve([]),
    ids.join()
  );
  const act = useAct(() => {
    got.reload();
    void props.reload();
  });

  if (!got.value) return got.error ? <p className="error">{got.error}</p> : null;
  const shares = got.value;
  const change = (s: ProjectShare, patch: Partial<ProjectShare>) =>
    act.run(() =>
      supabase
        .from("project_shares")
        .update(patch)
        .match({ project_id: s.project_id, org_id: s.org_id })
    );

  return (
    <div className="admin">
      <p className="empty lead-in">
        Ouvrir un projet à une organisation ne fixe qu'un plafond, le niveau le plus haut qu'elle
        pourra donner. Ensuite, c'est un admin de l'organisation qui donne son droit à chaque
        membre — tant qu'il ne l'a pas fait, seuls les admins voient le projet.
      </p>
      {got.error && <p className="error">{got.error}</p>}
      {act.error && <p className="error">{act.error}</p>}

      {projects.length === 0 && (
        <p className="empty">Aucun projet en remote control sur tes machines.</p>
      )}
      {projects.length > 0 && data.orgs.length === 0 && (
        <p className="empty">
          Tu n'es dans aucune organisation.{" "}
          <button className="link" onClick={props.onOrgs}>
            Crée-en une
          </button>{" "}
          pour ouvrir un projet.
        </p>
      )}

      {projects.map((p) => {
        const machine = data.machines.find((m) => m.id === p.machine_id);
        const open = shares.filter((s) => s.project_id === p.id);
        const closed = data.orgs.filter((o) => !open.some((s) => s.org_id === o.id));
        return (
          <section key={p.id} className="card">
            <div className="card-head">
              <span className="card-title">{p.name}</span>
              {machine && <span className="meta">{machine.name}</span>}
            </div>
            {open.length === 0 && <p className="none">Ouvert à personne.</p>}
            {open.map((s) => (
              <div key={s.org_id} className="line">
                <span className="line-main">
                  <span className="line-name">
                    {data.orgs.find((o) => o.id === s.org_id)?.name ?? "Une autre organisation"}
                  </span>
                  <span className="meta">plafond</span>
                </span>
                <LevelPick
                  label={`Plafond de ${p.name}`}
                  value={s.max_level}
                  onChange={(v) => void change(s, { max_level: v })}
                />
                <label className="check" title={COMMANDS_WARNING}>
                  <input
                    type="checkbox"
                    checked={s.allow_commands}
                    onChange={(e) => void change(s, { allow_commands: e.target.checked })}
                  />
                  commandes
                </label>
                <Sure
                  label="Fermer"
                  onYes={() =>
                    void act.run(() =>
                      supabase
                        .from("project_shares")
                        .delete()
                        .match({ project_id: s.project_id, org_id: s.org_id })
                    )
                  }
                />
                {s.allow_commands && <p className="hint wide">{COMMANDS_WARNING}</p>}
              </div>
            ))}
            {closed.length > 0 && (
              <OpenForm
                key={closed.map((o) => o.id).join()}
                orgs={closed}
                busy={act.busy}
                onOpen={(org, level, commands) =>
                  act.run(() =>
                    supabase.from("project_shares").insert({
                      project_id: p.id,
                      org_id: org,
                      max_level: level,
                      allow_commands: commands,
                    })
                  )
                }
              />
            )}
          </section>
        );
      })}
    </div>
  );
}

/** Ouvrir à une organisation de plus. Par défaut : écrire, sans commandes. */
function OpenForm(props: {
  orgs: Org[];
  busy: boolean;
  onOpen: (org: string, level: number, commands: boolean) => void;
}) {
  const [org, setOrg] = useState(props.orgs[0].id);
  const [level, setLevel] = useState(2);
  const [commands, setCommands] = useState(false);
  return (
    <form
      className="line open-form"
      onSubmit={(e) => {
        e.preventDefault();
        props.onOpen(org, level, commands);
      }}
    >
      <span className="line-main">
        <span className="meta">Ouvrir à</span>
        <select
          className="pick"
          aria-label="Organisation"
          value={org}
          onChange={(e) => setOrg(e.target.value)}
        >
          {props.orgs.map((o) => (
            <option key={o.id} value={o.id}>
              {o.name}
            </option>
          ))}
        </select>
      </span>
      <LevelPick label="Plafond" value={level} onChange={setLevel} />
      <label className="check">
        <input
          type="checkbox"
          checked={commands}
          onChange={(e) => setCommands(e.target.checked)}
        />
        commandes
      </label>
      <button type="submit" className="small primary" disabled={props.busy}>
        Ouvrir
      </button>
      <p className="hint wide">
        Le plafond : jusqu'où l'organisation pourra aller. {COMMANDS_WARNING}
      </p>
    </form>
  );
}
