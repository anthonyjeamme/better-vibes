import { useCallback, useEffect, useState } from "react";
import { ipc, rememberRoute, routeFromWindowLabel, setWindowTitle } from "./ipc";
import getClassName from "./lib/classname";
import type { Project, WindowRoute } from "./types";
import ErrorBoundary from "./components/ErrorBoundary";
import ModeSwitch, { type Mode } from "./components/ModeSwitch";
import PreviewTabs from "./components/PreviewTabs";
import ProjectSettings from "./components/ProjectSettings";
import UpdateToast from "./components/UpdateToast";
import Onboarding from "./components/Onboarding";
import About from "./components/About";
import Consumption from "./components/Consumption";
import Tooling from "./components/Tooling";
import Preferences from "./components/Preferences";
import Technique from "./components/Technique";
import TitleBar from "./components/TitleBar";
import Launcher from "./windows/Launcher";
import Preview from "./windows/Preview";
import Workspace from "./windows/Workspace";
import styles from "./App.module.scss";
import { translate } from "./i18n";
import { NAME, usePrefs, usePrefsReady } from "./store/prefs";

const cn = getClassName(styles);

export default function App() {
  const [route, setRoute] = useState<WindowRoute>(routeFromWindowLabel);
  /**
   * Who is using this. Empty means the first launch — and “empty” is only
   * meaningful once the file has been read, hence the second hook.
   */
  const named = !!usePrefs()[NAME];
  const prefsRead = usePrefsReady();
  const [title, setTitle] = useState(() =>
    route.kind === "preview" ? route.title : "better-vibes"
  );

  // What is waiting for the human. Not “how many tasks are running”: we never
  // measure activity, only what needs arbitration.
  const [waiting, setWaiting] = useState(0);
  const [technique, setTechnique] = useState(false);
  const [about, setAbout] = useState(false);
  const [prefsOpen, setPrefsOpen] = useState(false);
  const [usage, setUsage] = useState(false);
  const [tooling, setTooling] = useState(false);
  const [settings, setSettings] = useState(false);
  /**
   * The mode is a point of view, not navigation: you find it as you left it,
   * project by project.
   *
   * **Conversations by default**, because that's where the work happens. So a
   * project you've never opened opens where there is something to do, not on a
   * board you have to leave first.
   *
   * **We only save on a human choice.** An effect writing on every render
   * overwrote the saved value before the restore could read it — so we always
   * came back to the workshop.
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
      // The window title is also what you see in the taskbar: the counter is
      // readable there without going back to the project's desktop.
      const badge = waiting > 0 ? ` (${waiting})` : "";
      setWindowTitle(
        t === "better-vibes"
          ? translate("app.windowProjects")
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

  // Ctrl+Shift+N: new window.
  // In the capture phase on `document`: the shortcut must run BEFORE any field
  // or view handler, whatever element has the focus.
  // We test `code` as well as `key`: depending on the keyboard layout, `key`
  // isn't always "n" when Shift is held.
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

  /* The first launch, before anything else — but **only** in a window that
   * carries the application. A preview window is a browser opened by a project
   * that already exists; asking someone their name there would be asking it in
   * the middle of their work.
   *
   * Nothing is drawn until the preferences have been read: `{}` means both
   * “not read” and “nobody yet”, and guessing wrong flashes the wrong screen
   * on every launch. */
  if (route.kind !== "preview" && prefsRead && !named) {
    // The bar comes with it, in its minimal form: the window is ours, so its
    // close and minimise buttons are ours too. Without it the first screen was
    // a window you couldn't shut — the one place where being stuck is least
    // acceptable, since nothing has been chosen yet. No menu: there is no
    // project behind, and nothing to settle there.
    return (
      <div {...cn("Shell")}>
        <TitleBar title={title} minimal />
        <div {...cn("body")}>
          <Onboarding />
        </div>
      </div>
    );
  }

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
        onTooling={
          route.kind === "project" ? () => setTooling(true) : undefined
        }
        onSettings={
          route.kind === "project" ? () => setSettings(true) : undefined
        }
        // With no project condition: this is what you open when nothing works,
        // and on the home screen there is precisely no project.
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

      {/* Never in the preview window: it has no business carrying the main
          application's announcements. */}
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
      {tooling && route.kind === "project" && (
        <Tooling
          projectId={route.projectId}
          onClose={() => setTooling(false)}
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
