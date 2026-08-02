import { useCallback, useEffect, useState } from "react";
import { ipc, rememberRoute, routeFromWindowLabel, setWindowTitle } from "./ipc";
import getClassName from "./lib/classname";
import type { Project, WindowRoute } from "./types";
import ErrorBoundary from "./components/ErrorBoundary";
import ModeSwitch, { type Mode } from "./components/ModeSwitch";
import PreviewTabs from "./components/PreviewTabs";
import ProjectSettings from "./components/ProjectSettings";
import UpdateToast from "./components/UpdateToast";
import About from "./components/About";
import Consumption from "./components/Consumption";
import Preferences from "./components/Preferences";
import Technique from "./components/Technique";
import TitleBar from "./components/TitleBar";
import Launcher from "./windows/Launcher";
import Preview from "./windows/Preview";
import Workspace from "./windows/Workspace";
import styles from "./App.module.scss";

const cn = getClassName(styles);

export default function App() {
  const [route, setRoute] = useState<WindowRoute>(routeFromWindowLabel);
  const [title, setTitle] = useState(() =>
    route.kind === "preview" ? route.title : "better-vibes"
  );

  // Ce qui attend l'humain. Pas « combien de tâches tournent » : on ne mesure
  // jamais l'activité, seulement ce qui demande un arbitrage.
  const [waiting, setWaiting] = useState(0);
  const [technique, setTechnique] = useState(false);
  const [about, setAbout] = useState(false);
  const [prefsOpen, setPrefsOpen] = useState(false);
  const [usage, setUsage] = useState(false);
  const [settings, setSettings] = useState(false);
  /**
   * Le mode est un point de vue, pas une navigation : on le retrouve tel qu'on
   * l'a laissé, projet par projet.
   *
   * **La conversation par défaut**, parce que c'est celle où l'on travaille. Un
   * projet qu'on n'a jamais ouvert s'ouvre donc là où il y a quelque chose à
   * faire, pas sur un tableau qu'il faut d'abord quitter.
   *
   * **On n'enregistre que sur un choix humain.** Un effet qui écrit à chaque
   * rendu écrasait la valeur sauvegardée avant que la restauration ait pu la
   * lire — on revenait donc toujours sur l'atelier.
   */
  const [mode, setMode] = useState<Mode>("conversations");

  const chooseMode = useCallback(
    (m: Mode) => {
      setMode(m);
      if (route.kind === "project") {
        localStorage.setItem(`mode:${route.projectId}`, m);
      }
    },
    [route]
  );

  const projectKey = route.kind === "project" ? route.projectId : null;
  useEffect(() => {
    if (!projectKey) return;
    setMode((localStorage.getItem(`mode:${projectKey}`) as Mode) ?? "conversations");
  }, [projectKey]);

  const applyTitle = useCallback(
    (t: string) => {
      setTitle(t);
      // Le titre de fenêtre est aussi ce qu'on voit dans la barre des tâches :
      // le compteur y est lisible sans revenir sur le bureau du projet.
      const badge = waiting > 0 ? ` (${waiting})` : "";
      setWindowTitle(
        t === "better-vibes"
          ? "better-vibes — projets"
          : `${t}${badge} — better-vibes`
      );
    },
    [waiting]
  );

  useEffect(() => {
    if (route.kind === "project") applyTitle(title);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [waiting]);

  const openInPlace = useCallback(
    (p: Project) => {
      setRoute({ kind: "project", projectId: p.id });
      rememberRoute(p.id);
      applyTitle(p.name);
    },
    [applyTitle]
  );

  const backToLauncher = useCallback(() => {
    setRoute({ kind: "launcher" });
    rememberRoute(null);
    setWaiting(0);
    applyTitle("better-vibes");
    void ipc.releaseProject();
  }, [applyTitle]);

  // Ctrl+Maj+N : nouvelle fenêtre.
  // En phase de capture sur `document` : le raccourci doit passer AVANT tout
  // handler de champ ou de vue, quel que soit l'élément qui a le focus.
  // On teste `code` en plus de `key` : selon la disposition clavier, `key` ne
  // vaut pas toujours "n" quand Maj est enfoncée.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!e.ctrlKey || !e.shiftKey || e.altKey) return;
      if (e.code !== "KeyN" && e.key.toLowerCase() !== "n") return;
      e.preventDefault();
      e.stopPropagation();
      void ipc.newWindow();
    };
    document.addEventListener("keydown", onKey, true);
    return () => document.removeEventListener("keydown", onKey, true);
  }, []);

  return (
    <div {...cn("Shell")}>
      <TitleBar
        title={title}
        waiting={route.kind === "project" ? waiting : 0}
        onHome={route.kind === "project" ? backToLauncher : undefined}
        onTechnique={
          route.kind === "project" ? () => setTechnique(true) : undefined
        }
        onUsage={route.kind === "project" ? () => setUsage(true) : undefined}
        onSettings={
          route.kind === "project" ? () => setSettings(true) : undefined
        }
        // Sans condition de projet : c'est ce qu'on ouvre quand rien ne
        // marche, et sur l'accueil il n'y a justement pas de projet.
        onAbout={route.kind !== "preview" ? () => setAbout(true) : undefined}
        onPrefs={route.kind !== "preview" ? () => setPrefsOpen(true) : undefined}
        minimal={route.kind === "preview"}
        center={
          route.kind === "preview" ? (
            <PreviewTabs projectId={route.projectId} />
          ) : undefined
        }
        right={
          route.kind === "project" ? (
            <ModeSwitch mode={mode} onChange={chooseMode} />
          ) : undefined
        }
      />

      {/* Jamais dans la fenêtre d'aperçu : elle n'a pas à porter les
          annonces de l'application principale. */}
      {route.kind !== "preview" && <UpdateToast />}

      {about && <About onClose={() => setAbout(false)} />}
      {prefsOpen && <Preferences onClose={() => setPrefsOpen(false)} />}

      {technique && route.kind === "project" && (
        <Technique
          projectId={route.projectId}
          onClose={() => setTechnique(false)}
        />
      )}
      {usage && route.kind === "project" && (
        <Consumption
          projectId={route.projectId}
          onClose={() => setUsage(false)}
        />
      )}
      {settings && route.kind === "project" && (
        <ProjectSettings
          projectId={route.projectId}
          onClose={() => setSettings(false)}
        />
      )}
      <div {...cn("body")}>
        <ErrorBoundary
          key={route.kind === "project" ? route.projectId : route.kind}
          onReset={route.kind === "project" ? backToLauncher : undefined}
        >
          {route.kind === "preview" ? (
            <Preview
              target={route.target}
              title={route.title}
              projectId={route.projectId}
            />
          ) : route.kind === "project" ? (
            <Workspace
              projectId={route.projectId}
              mode={mode}
              onLoaded={applyTitle}
              onWaiting={setWaiting}
            />
          ) : (
            <Launcher onOpen={openInPlace} />
          )}
        </ErrorBoundary>
      </div>
    </div>
  );
}
