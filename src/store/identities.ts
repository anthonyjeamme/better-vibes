import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { useEffect, useSyncExternalStore } from "react";
import { translate } from "../i18n";

/** Mirror of `identity.rs`. */
export interface Identity {
  /** Empty: the default one, which every project has. */
  id: string;
  /** Empty: the default one, never named. */
  name: string;
  /** Rank of a theme hue (`data-accent`). */
  accent: number;
  /** The vault entry that signs it back in. Empty: none. */
  account: string;
  /** The site refused that account: it no longer tries by itself. */
  paused: boolean;
  /** A temporary profile, prepared by an agent for a link: it erases itself. */
  temp?: boolean;
}

/** A vault entry, as far as we need it: never a login nor a password. */
export interface Account {
  id: string;
  name: string;
}

interface State {
  project: string;
  list: Identity[];
  accounts: Account[];
}

let state: State = { project: "", list: [], accounts: [] };
const listeners = new Set<() => void>();
let wired = false;

const set = (next: Partial<State>) => {
  state = { ...state, ...next };
  listeners.forEach((l) => l());
};

/** Said by the vault's own screen: an account was added, renamed or removed. */
export const VAULT_CHANGED = "bv:vault";

async function load(projectId: string) {
  const [list, accounts] = await Promise.all([
    invoke<Identity[]>("identity_list", { projectId }),
    invoke<Account[]>("vault_list", { projectId }),
  ]);
  if (state.project === projectId) set({ list, accounts });
}

const reload = () => void load(state.project).catch((e) => console.error(e));

export const identities = {
  save: async (projectId: string, identity: Omit<Identity, "paused">, create: boolean) => {
    const list = await invoke<Identity[]>("identity_save", { projectId, identity, create });
    set({ list });
    return list;
  },
  remove: async (projectId: string, id: string) =>
    set({ list: await invoke<Identity[]>("identity_delete", { projectId, id }) }),
};

export const identityName = (i?: Identity) => i?.name || translate("identity.default");

/** Elsewhere, cookie jars aren't separate: see `identity_save`. */
export const CAN_ADD = navigator.userAgent.includes("Windows");

/** The hues told apart most easily, in the order they are proposed. */
export const HUES = [0, 2, 5, 4, 3, 8, 6, 7];

export function useIdentities(projectId: string): State {
  useEffect(() => {
    if (!wired) {
      wired = true;
      void listen("identities://changed", reload);
      window.addEventListener(VAULT_CHANGED, reload);
    }
    if (state.project !== projectId) set({ project: projectId, list: [], accounts: [] });
    void load(projectId).catch((e) => console.error(e));
  }, [projectId]);

  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => state
  );
}
