import { memo } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { invoke } from "@tauri-apps/api/core";
import getClassName from "../lib/classname";
import styles from "./Markdown.module.scss";

const cn = getClassName(styles);

/**
 * Rendu markdown des messages.
 * Les liens ne naviguent JAMAIS dans la webview — ils partent au navigateur
 * système, sinon l'application disparaît sous la page ouverte.
 */
function MarkdownBase({ children }: { children: string }) {
  return (
    <div {...cn("Markdown")}>
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        components={{
          a: ({ href, children }) => (
            <a
              href={href}
              onClick={(e) => {
                e.preventDefault();
                if (href) void invoke("open_external", { url: href });
              }}
            >
              {children}
            </a>
          ),
        }}
      >
        {children}
      </ReactMarkdown>
    </div>
  );
}

export const Markdown = memo(MarkdownBase);
