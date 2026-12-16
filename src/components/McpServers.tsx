import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Plug, PlugZap, Trash2, Unplug } from "lucide-react";
import getClassName from "../lib/classname";
import { useT } from "../i18n";
import Modal from "./Modal";
import styles from "./McpServers.module.scss";

const cn = getClassName(styles);

/**
 * Un serveur que Claude Code tient — miroir de `Known`, côté Rust.
 *
 * `state` : `ok` il répond, `ko` il ne répond pas, `wait` il attend un geste,
 * et `note` porte alors les mots du moteur.
 */
export interface Known {
  name: string;
  target: string;
  state: string;
  note: string;
}

/** Ce qu'on envoie à `claude mcp add`. Miroir de `Server`, côté Rust. */
interface Server {
  name: string;
  kind: string;
  command: string;
  args: string[];
  env: Record<string, string>;
  url: string;
  headers: Record<string, string>;
  off: boolean;
}

/**
 * La commande et ses arguments, sur **une** ligne.
 *
 * Le protocole les sépare ; la personne qui les tape a sous les yeux
 * `npx -y @machin/serveur` dans une documentation, et le recopie d'un bloc.
 * Les guillemets sont respectés : un argument peut porter un espace, et c'est
 * le seul moyen de le dire.
 */
function tokens(line: string): string[] {
  const out: string[] = [];
  let cur = "";
  let quote = "";
  // Un argument peut être la chaîne vide, écrite `""`. Sans ce témoin, elle
  // disparaîtrait à la relecture.
  let open = false;
  for (const ch of line) {
    if (quote) {
      if (ch === quote) quote = "";
      else cur += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      open = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (cur || open) out.push(cur);
      cur = "";
      open = false;
      continue;
    }
    cur += ch;
  }
  if (cur || open) out.push(cur);
  return out;
}

const quoted = (s: string) => (s === "" || /\s/.test(s) ? `"${s}"` : s);

/** `NOM=valeur` par ligne, et `Nom: valeur` pour les en-têtes. */
function readPairs(text: string, sep: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split("\n")) {
    const at = line.indexOf(sep);
    if (at <= 0) continue;
    const key = line.slice(0, at).trim();
    if (key) out[key] = line.slice(at + sep.length).trim();
  }
  return out;
}

const writePairs = (map: Record<string, string>, sep: string) =>
  Object.entries(map)
    .map(([k, v]) => `${k}${sep}${v}`)
    .join("\n");

/** Ce que l'écran manipule : des champs de texte, jamais la structure. */
interface Draft {
  name: string;
  kind: string;
  command: string;
  url: string;
  env: string;
  headers: string;
  /** `local` ce projet, `user` partout. */
  scope: string;
}

const blank = (): Draft => ({
  name: "",
  kind: "stdio",
  command: "",
  url: "",
  env: "",
  headers: "",
  scope: "local",
});

function toServer(d: Draft): Server {
  const parts = tokens(d.command);
  return {
    name: d.name.trim(),
    kind: d.kind,
    command: parts[0] ?? "",
    args: parts.slice(1),
    env: readPairs(d.env, "="),
    url: d.url.trim(),
    headers: readPairs(d.headers, ":"),
    off: false,
  };
}

/**
 * Un extrait de documentation, collé tel quel.
 *
 * C'est la seule façon dont une configuration MCP circule : un bloc JSON dans
 * un README. Le retaper dans cinq champs, c'est cinq occasions de se tromper
 * sur un tiret. On accepte les trois emballages qu'on rencontre — le fichier
 * entier, la paire nom/serveur, le serveur seul — et les champs remplis
 * restent modifiables : ça complète la saisie, ça ne la remplace pas.
 */
function fromPaste(raw: string, scope: string): Draft | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  const obj = (v: unknown) =>
    v && typeof v === "object" && !Array.isArray(v)
      ? (v as Record<string, unknown>)
      : null;

  let node = obj(parsed);
  if (!node) return null;
  const wrapped = obj(node.mcpServers);
  if (wrapped) node = wrapped;

  let name = "";
  if (!node.command && !node.url) {
    const first = Object.keys(node)[0];
    const inner = first ? obj(node[first]) : null;
    if (!inner) return null;
    name = first;
    node = inner;
  }

  const str = (v: unknown) => (typeof v === "string" ? v : "");
  const command = str(node.command);
  const url = str(node.url);
  if (!command && !url) return null;

  const pairs = (v: unknown) => {
    const m = obj(v);
    if (!m) return {};
    const out: Record<string, string> = {};
    for (const [k, val] of Object.entries(m)) out[k] = str(val);
    return out;
  };
  const args = Array.isArray(node.args) ? node.args.map(str) : [];

  return {
    name,
    kind: url ? (str(node.type) === "sse" ? "sse" : "http") : "stdio",
    command: [command, ...args].filter(Boolean).map(quoted).join(" "),
    url,
    env: writePairs(pairs(node.env), "="),
    headers: writePairs(pairs(node.headers), ": "),
    scope,
  };
}

const KINDS: [string, string][] = [
  ["stdio", "mcp.kindStdio"],
  ["http", "mcp.kindHttp"],
  ["sse", "mcp.kindSse"],
];

/**
 * Les serveurs MCP, tels que le moteur les tient.
 *
 * **Une seule liste, et elle n'est pas à nous.** Elle vient de
 * `claude mcp list` : la configuration de Claude Code, celle du projet, les
 * connecteurs du compte. Les gestes offerts sont ses propres commandes —
 * `login`, `logout`, `remove`, `add` — appelées telles qu'on les taperait. On
 * n'écrit pas dans ses fichiers à sa place : deux écritures pour une vérité,
 * c'est la dérive assurée au premier changement de format.
 *
 * Ce que better-vibes ajoute de son côté — l'atelier, et les serveurs de
 * `.better-vibes/mcp.json` — n'apparaît pas ici : c'est de la plomberie, passée
 * à l'ouverture de la session, et personne ne vient la régler.
 *
 * **Il n'y a pas de « relancer ».** Redemander la liste vérifie chaque serveur :
 * c'est le même geste, et lui donner deux noms aurait fait croire à deux
 * choses.
 */
export default function McpServers({
  projectId,
  onClose,
}: {
  projectId: string;
  onClose: () => void;
}) {
  const t = useT();
  /** `null` tant qu'on n'a pas la réponse : la vérification prend des secondes,
   *  et une liste vide pendant ce temps se lirait comme « il n'y a rien ». */
  const [known, setKnown] = useState<Known[] | null>(null);
  const [error, setError] = useState("");
  /** Le moteur est en train de vérifier : la liste montrée vient des fichiers,
   *  elle n'a pas encore d'états. */
  const [checking, setChecking] = useState(false);
  /** Le serveur sur lequel une commande tourne. Un à la fois. */
  const [busy, setBusy] = useState("");
  const [armed, setArmed] = useState("");
  const [draft, setDraft] = useState<Draft | null>(null);
  const [pasted, setPasted] = useState("");
  /** Le moteur dont on montre les serveurs. Codex n'est proposé que s'il est
   *  installé : un onglet qui ne mène qu'à une erreur n'est pas un choix. */
  const [provider, setProvider] = useState<"claude" | "codex">("claude");
  const [hasCodex, setHasCodex] = useState(false);
  useEffect(() => {
    void invoke<boolean>("codex_installed").then(setHasCodex).catch(() => {});
  }, []);

  /**
   * Le numéro de la demande en cours.
   *
   * Deux `claude mcp list` peuvent se croiser — le montage en double du mode
   * strict, ou un « Redemander » pendant qu'on attend. Sans ce numéro, la
   * réponse de la plus lente écrasait celle de l'autre : on a vu la liste
   * arriver **et** l'erreur de la précédente rester affichée au-dessus.
   */
  const turn = useRef(0);

  /**
   * En deux temps, parce que les deux moitiés n'ont pas le même prix.
   *
   * Les définitions sont dans trois fichiers du disque : elles s'affichent
   * tout de suite, sans état. Le reste — les connecteurs du compte, et qui
   * répond — demande au moteur d'appeler chaque serveur, et ça met des
   * secondes. Sa réponse remplace la première liste dès qu'elle arrive.
   *
   * L'ordre compte : la lecture des fichiers ne doit jamais écraser une
   * réponse du moteur déjà posée, d'où le numéro de tour partagé par les deux.
   */
  const ask = async () => {
    const mine = ++turn.current;
    setKnown(null);
    setError("");
    setChecking(true);
    /** Le moteur a-t-il déjà répondu, pour CE tour ? Sa liste est la plus
     *  complète : rien ne doit repasser par-dessus. */
    let answered = false;

    void invoke<Known[]>("mcp_engine_files", { projectId, provider })
      .then((list) => {
        if (turn.current === mine && !answered) setKnown(list);
      })
      .catch(() => {});

    try {
      const list = await invoke<Known[]>("mcp_engine_list", { projectId, provider });
      answered = true;
      if (turn.current === mine) setKnown(list);
    } catch (e) {
      if (turn.current === mine) setError(String(e));
    } finally {
      if (turn.current === mine) setChecking(false);
    }
  };

  useEffect(() => {
    void ask();
    // Une seule fois par projet : la question coûte quelques secondes et
    // quelques processus, elle ne se repose qu'à la demande.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId, provider]);

  /** Un geste du moteur, puis la liste relue : c'est elle qui dit le résultat. */
  const act = async (action: string, name: string) => {
    setBusy(name);
    setError("");
    try {
      await invoke<string>("mcp_engine_do", { projectId, action, name, provider });
      setBusy("");
      await ask();
    } catch (e) {
      setError(String(e));
      setBusy("");
    }
  };

  const add = async () => {
    if (!draft) return;
    setBusy(draft.name);
    setError("");
    try {
      await invoke<string>("mcp_engine_add", {
        projectId,
        server: toServer(draft),
        scope: draft.scope,
        provider,
      });
      setDraft(null);
      setBusy("");
      await ask();
    } catch (e) {
      setError(String(e));
      setBusy("");
    }
  };

  const http = draft?.kind === "http" || draft?.kind === "sse";
  const ready = draft
    ? draft.name.trim() !== "" &&
      (http ? draft.url.trim() !== "" : draft.command.trim() !== "")
    : false;

  return (
    <Modal
      title={draft ? draft.name || t("mcp.newTitle") : t("mcp.title")}
      onClose={onClose}
    >
      <div {...cn("McpServers")}>
        {error && <p {...cn("error")}>{error}</p>}

        {!draft && hasCodex && (
          <div {...cn("kinds")}>
            {(
              [
                ["claude", "mcp.engineClaude"],
                ["codex", "mcp.engineCodex"],
              ] as const
            ).map(([p, label]) => (
              <button
                key={p}
                {...cn("kind", { on: provider === p })}
                onClick={() => setProvider(p)}
              >
                {t(label)}
              </button>
            ))}
          </div>
        )}

        {!draft && (
          <>
            {checking && <p {...cn("hint")}>{t("mcp.checking")}</p>}
            {known?.length === 0 && <p {...cn("hint")}>{t("mcp.empty")}</p>}

            {known?.map((k) => {
              // Codex ne vérifie pas qui répond : un serveur allumé chez lui
              // est « actif », sans prétendre qu'il est joint.
              const enabled = provider === "codex" && k.state === "";
              const on = k.state === "ok" || enabled;
              const working = busy === k.name;
              return (
                <div key={k.name} {...cn("row", { off: !on })}>
                  {on ? (
                    <PlugZap size={14} strokeWidth={1.75} />
                  ) : (
                    <Plug size={14} strokeWidth={1.75} />
                  )}
                  <div {...cn("what")}>
                    <span {...cn("name")}>{k.name}</span>
                    <span {...cn("detail", "mono")}>{k.target}</span>
                  </div>

                  {/* L'état vient de la vérification du moteur, jamais de
                      nous. Quand il attend quelque chose, ce sont ses mots. */}
                  <span {...cn("state", { ko: k.state === "ko", wait: k.state === "wait" })}>
                    {working
                      ? t("mcp.working")
                      : k.state === "wait"
                        ? k.note
                        : k.state === "ko"
                          ? t("mcp.stateKo")
                          : enabled
                            ? t("mcp.stateEnabled")
                            : on
                            ? t("mcp.stateOk")
                            : ""}
                  </span>

                  {/* Les gestes n'apparaissent qu'une fois l'état connu : la
                      première liste vient des fichiers, où personne n'a encore
                      dit qui répond. Proposer « Connecter » sur un serveur
                      déjà branché, c'est ouvrir un navigateur pour rien.

                      Se connecter est d'ailleurs le seul geste qui prenne des
                      minutes : il attend qu'on revienne du navigateur. */}
                  {!checking && !on && (provider === "claude" || k.state === "wait") && (
                    <button
                      {...cn(":icon")}
                      disabled={working}
                      title={t("mcp.connect")}
                      onClick={() => void act("login", k.name)}
                    >
                      <PlugZap size={13} strokeWidth={1.75} />
                    </button>
                  )}
                  {!checking && on && provider === "claude" && (
                    <button
                      {...cn(":icon")}
                      disabled={working}
                      title={t("mcp.disconnect")}
                      onClick={() => void act("logout", k.name)}
                    >
                      <Unplug size={13} strokeWidth={1.75} />
                    </button>
                  )}

                  {/* Deux temps : retirer touche la configuration du moteur,
                      et rien ici ne se retrouve par une annulation. */}
                  {!checking &&
                    (armed === k.name ? (
                    <button
                      {...cn(":btn", ":sm", "danger")}
                      onClick={() => {
                        setArmed("");
                        void act("remove", k.name);
                      }}
                    >
                      {t("mcp.confirm")}
                    </button>
                  ) : (
                    <button
                      {...cn(":icon", ":danger")}
                      disabled={working}
                      title={t("common.delete")}
                      onClick={() => setArmed(k.name)}
                    >
                      <Trash2 size={13} strokeWidth={1.75} />
                    </button>
                    ))}
                </div>
              );
            })}

            <div {...cn("actions")}>
              <button
                {...cn(":btn", ":sm", ":ghost")}
                disabled={checking}
                onClick={() => void ask()}
              >
                {t("mcp.recheck")}
              </button>
              <button
                {...cn(":btn", ":sm")}
                onClick={() => {
                  setPasted("");
                  setDraft(blank());
                }}
              >
                {t("mcp.add")}
              </button>
            </div>
          </>
        )}

        {draft && (
          <>
            {/* Le collage en tête : c'est le chemin court, et celui qu'on
                prend neuf fois sur dix. */}
            <label {...cn("field")}>
              <span>{t("mcp.paste")}</span>
              <textarea
                rows={3}
                spellCheck={false}
                placeholder='{ "mcpServers": { … } }'
                value={pasted}
                onChange={(e) => {
                  const raw = e.target.value;
                  setPasted(raw);
                  if (!raw.trim()) return;
                  const read = fromPaste(raw, draft.scope);
                  // Rien d'écrasé tant que ce n'est pas lisible : on colle
                  // souvent en deux temps.
                  if (read) {
                    setDraft({ ...read, name: read.name || draft.name });
                    setError("");
                  } else setError(t("mcp.pasteBad"));
                }}
              />
            </label>

            <label {...cn("field")}>
              <span>{t("mcp.name")}</span>
              <input
                value={draft.name}
                spellCheck={false}
                placeholder="context7"
                onChange={(e) => setDraft({ ...draft, name: e.target.value })}
              />
            </label>

            <div {...cn("field")}>
              <span>{t("mcp.kind")}</span>
              <div {...cn("kinds")}>
                {KINDS.map(([k, label]) => (
                  <button
                    key={k}
                    {...cn("kind", { on: draft.kind === k })}
                    onClick={() => setDraft({ ...draft, kind: k })}
                  >
                    {t(label)}
                  </button>
                ))}
              </div>
            </div>

            {/* Un processus ou une adresse : les champs de l'autre nature
                disparaissent au lieu d'attendre une saisie sans effet. Ce qui
                y était écrit reste dans le brouillon — on se ravise souvent. */}
            {!http ? (
              <>
                <label {...cn("field")}>
                  <span>{t("mcp.command")}</span>
                  <input
                    value={draft.command}
                    spellCheck={false}
                    placeholder="npx -y @upstash/context7-mcp"
                    onChange={(e) => setDraft({ ...draft, command: e.target.value })}
                  />
                </label>

                <label {...cn("field")}>
                  <span>{t("mcp.env")}</span>
                  <textarea
                    rows={2}
                    spellCheck={false}
                    placeholder="API_KEY=…"
                    value={draft.env}
                    onChange={(e) => setDraft({ ...draft, env: e.target.value })}
                  />
                </label>
              </>
            ) : (
              <>
                <label {...cn("field")}>
                  <span>{t("mcp.url")}</span>
                  <input
                    value={draft.url}
                    spellCheck={false}
                    placeholder="https://exemple.test/mcp"
                    onChange={(e) => setDraft({ ...draft, url: e.target.value })}
                  />
                </label>

                <label {...cn("field")}>
                  <span>{t("mcp.headers")}</span>
                  <textarea
                    rows={2}
                    spellCheck={false}
                    placeholder="Authorization: Bearer …"
                    value={draft.headers}
                    onChange={(e) => setDraft({ ...draft, headers: e.target.value })}
                  />
                </label>
              </>
            )}

            {/* Pour ce projet, ou pour tous. Le moteur range selon ce cran, et
                c'est la seule chose que l'ajout décide à notre place. */}
            {provider === "claude" && (
            <div {...cn("field")}>
              <span>{t("mcp.scope")}</span>
              <div {...cn("kinds")}>
                {[
                  ["local", "mcp.scopeLocal"],
                  ["user", "mcp.scopeUser"],
                ].map(([s, label]) => (
                  <button
                    key={s}
                    {...cn("kind", { on: draft.scope === s })}
                    onClick={() => setDraft({ ...draft, scope: s })}
                  >
                    {t(label)}
                  </button>
                ))}
              </div>
            </div>
            )}

            <div {...cn("actions")}>
              <button {...cn(":btn", ":ghost")} onClick={() => setDraft(null)}>
                {t("common.cancel")}
              </button>
              <button
                {...cn(":btn")}
                disabled={!ready || busy !== ""}
                onClick={() => void add()}
              >
                {t("common.save")}
              </button>
            </div>
          </>
        )}
      </div>
    </Modal>
  );
}
