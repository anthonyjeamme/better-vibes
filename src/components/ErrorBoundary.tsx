import { Component, type ErrorInfo, type ReactNode } from "react";
import { invoke } from "@tauri-apps/api/core";
import { RotateCcw, TriangleAlert } from "lucide-react";
import { windowLabel } from "../ipc";
import getClassName from "../lib/classname";
import { translate } from "../i18n";
import styles from "./ErrorBoundary.module.scss";

const cn = getClassName(styles);

interface Props {
  children: ReactNode;
  /** Escape hatch: bring the window back to the home screen. */
  onReset?: () => void;
}

interface State {
  error: Error | null;
  stack: string;
}

/**
 * Wraps only the **body** of the window, never the title bar.
 * A view that crashes must never make the window impossible to move or
 * close.
 */
export default class ErrorBoundary extends Component<Props, State> {
  state: State = { error: null, stack: "" };

  static getDerivedStateFromError(error: Error): Partial<State> {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    const stack = info.componentStack ?? "";
    this.setState({ stack });
    // The information never stays buried: shown here AND raised into the Rust
    // log, readable from outside.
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
            {translate("app.tryAgain")}
          </button>
          {this.props.onReset && (
            <button
              {...cn(":btn", ":primary")}
              onClick={() => {
                this.setState({ error: null, stack: "" });
                this.props.onReset?.();
              }}
            >
              {translate("app.backToProjects")}
            </button>
          )}
        </div>
      </div>
    );
  }
}
