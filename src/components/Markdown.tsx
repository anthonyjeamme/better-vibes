import { memo } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { invoke } from "@tauri-apps/api/core";
import getClassName from "../lib/classname";
import TaskChip, { TASK_ID } from "./TaskChip";
import styles from "./Markdown.module.scss";

const cn = getClassName(styles);

/**
 * Markdown rendering of messages.
 * Links NEVER navigate inside the webview — they go to the system browser,
 * or the application disappears under the page it opened.
 */
function MarkdownBase({
  children,
  projectId,
}: {
  children: string;
  /** Without it a task identifier stays an identifier: a chip has to be able
   *  to look the task up, and tasks are per project. */
  projectId?: string;
}) {
  return (
    <div {...cn("Markdown")}>
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        components={{
          // A table can be wider than the column it lands in, and the only
          // honest answer is to let it scroll on its own rather than squeeze
          // five columns into three hundred pixels. That takes a box around
          // it — which is also what carries the frame, see the stylesheet.
          table: ({ children }) => (
            <div {...cn("tableWrap")}>
              <table>{children}</table>
            </div>
          ),
          /* An identifier the agent wrote in backticks — `20260801161000` —
             is the one form we can recognise without guessing: fourteen digits
             and nothing else. A code block can't collide with it, so there's
             no need to tell inline from fenced.
             Anything that doesn't match falls through to ordinary code, which
             is the point: we'd rather show a number than name the wrong
             task. */
          code: ({ children, ...rest }) => {
            const text = String(children);
            return projectId && TASK_ID.test(text) ? (
              <TaskChip projectId={projectId} id={text} />
            ) : (
              <code {...rest}>{children}</code>
            );
          },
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
