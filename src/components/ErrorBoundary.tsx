import { Component, type ErrorInfo, type ReactNode } from "react";
import { invoke } from "@tauri-apps/api/core";
import { RotateCcw, TriangleAlert } from "lucide-react";
import { windowLabel } from "../ipc";
import getClassName from "../lib/classname";
import styles from "./ErrorBoundary.module.scss";

const cn = getClassName(styles);

interface Props {
  children: ReactNode;
  /** Sortie de secours : ramener la fenêtre sur l'accueil. */
  onReset?: () => void;
}

interface State {
  error: Error | null;
  stack: string;
}

/**
 * N'enveloppe que le **corps** de la fenêtre, jamais la barre de titre.
 * Une vue qui plante ne doit jamais rendre la fenêtre impossible à déplacer ou
 * à fermer.
 */
export default class ErrorBoundary extends Component<Props, State> {
  state: State = { error: null, stack: "" };

  static getDerivedStateFromError(error: Error): Partial<State> {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    const stack = info.componentStack ?? "";
    this.setState({ stack });
    // L'information ne reste jamais enfouie : affichée ici ET remontée dans le
    // log Rust, lisible de l'extérieur.
    void invoke("report_boot_error", {
      label: windowLabel(),
      message: `${error.message}\n${error.stack ?? ""}\n${stack}`,
    }).catch(() => {});
  }

  render() {
    const { error, stack } = this.state;
    if (!error) return this.props.children;

    return (
      <div {...cn("Crash")}>
        <div {...cn("head")}>
          <TriangleAlert size={16} strokeWidth={1.75} />
          <span>{error.message}</span>
        </div>

        <pre {...cn("stack")}>{(error.stack ?? "") + stack}</pre>

        <div {...cn("actions")}>
          <button
            {...cn(":btn")}
            onClick={() => this.setState({ error: null, stack: "" })}
          >
            <RotateCcw size={13} strokeWidth={1.75} />
            Try again
          </button>
          {this.props.onReset && (
            <button
              {...cn(":btn", ":primary")}
              onClick={() => {
                this.setState({ error: null, stack: "" });
                this.props.onReset?.();
              }}
            >
              Back to projects
            </button>
          )}
        </div>
      </div>
    );
  }
}
