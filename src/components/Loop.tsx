import { useEffect, useState } from "react";
import { Repeat, X } from "lucide-react";
import getClassName from "../lib/classname";
import { useT } from "../i18n";
import { loop, type Loop, type LoopSettings } from "../store/loop";
import Modal from "./Modal";
import styles from "./Loop.module.scss";

const cn = getClassName(styles);

/**
 * Régler une boucle : quoi renvoyer, à quel rythme, quand s'arrêter.
 *
 * Ouverte sur une boucle qui tourne, elle la modifie sans remettre ses tours à
 * zéro.
 */
export function LoopDialog({
  convId,
  current,
  draft,
  onClose,
}: {
  convId: string;
  current: Loop | null;
  /** Ce qui était dans le champ : le message le plus probable. */
  draft: string;
  onClose: () => void;
}) {
  const t = useT();
  // `/loop 5m vérifie la CI` : la même écriture que le `/loop` de Claude Code.
  const lead = /^(\d+(?:[.,]\d+)?)\s*(m|min|h)\s+/i.exec(draft);
  const asked = lead
    ? Number(lead[1].replace(",", ".")) * (lead[2].toLowerCase() === "h" ? 60 : 1)
    : null;
  const [text, setText] = useState(
    current?.text ?? (lead ? draft.slice(lead[0].length) : draft)
  );
  const [minutes, setMinutes] = useState(String(asked ?? current?.minutes ?? 10));
  const [until, setUntil] = useState(current?.until ?? "");
  const [max, setMax] = useState(String(current?.max || ""));

  const mins = Number(minutes.replace(",", "."));
  const valid = !!text.trim() && Number.isFinite(mins) && mins > 0;

  const go = () => {
    if (!valid) return;
    const s: LoopSettings = {
      text: text.trim(),
      minutes: mins,
      until: until.trim(),
      max: Math.max(0, Math.floor(Number(max) || 0)),
    };
    loop.start(convId, s);
    onClose();
  };

  return (
    <Modal title={t("loop.title")} subtitle={t("loop.subtitle")} onClose={onClose}>
      <div
        {...cn("LoopDialog")}
        onKeyDown={(e) => {
          if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) go();
        }}
      >
        <label {...cn("label")}>{t("loop.message")}</label>
        <textarea
          {...cn("input", "message")}
          value={text}
          placeholder={t("loop.messageHint")}
          onChange={(e) => setText(e.target.value)}
        />

        <div {...cn("row")}>
          <label {...cn("inline")}>
            {t("loop.every")}
            <input
              {...cn("input", "num")}
              inputMode="decimal"
              value={minutes}
              onChange={(e) => setMinutes(e.target.value)}
            />
            {t("loop.minutes")}
          </label>
          <label {...cn("inline")}>
            {t("loop.atMost")}
            <input
              {...cn("input", "num")}
              inputMode="numeric"
              value={max}
              placeholder="∞"
              onChange={(e) => setMax(e.target.value.replace(/\D/g, ""))}
            />
            {t("loop.turns")}
          </label>
        </div>

        <label {...cn("label")}>{t("loop.until")}</label>
        <input
          {...cn("input")}
          value={until}
          placeholder={t("loop.untilHint")}
          onChange={(e) => setUntil(e.target.value)}
        />

        <p {...cn("note")}>{t("loop.note")}</p>

        <div {...cn("actions")}>
          <button {...cn(":btn", ":primary")} disabled={!valid} onClick={go}>
            <Repeat size={13} strokeWidth={1.75} />
            {current ? t("loop.update") : t("loop.start")}
          </button>
          {current && (
            <button
              {...cn(":btn", ":ghost")}
              onClick={() => {
                loop.stop(convId);
                onClose();
              }}
            >
              {t("loop.stop")}
            </button>
          )}
          <button {...cn(":btn", ":ghost")} onClick={onClose}>
            {t("common.cancel")}
          </button>
        </div>
      </div>
    </Modal>
  );
}

const clock = (ms: number) => {
  const s = Math.max(0, Math.ceil(ms / 1000));
  const m = Math.floor(s / 60);
  return `${m}:${String(s % 60).padStart(2, "0")}`;
};

/**
 * La boucle qui tourne, juste au-dessus du champ : on la voit là où l'on
 * écrit, et c'est là qu'on l'arrête.
 */
export function LoopBar({
  convId,
  current,
  busy,
  onOpen,
}: {
  convId: string;
  current: Loop;
  busy: boolean;
  onOpen: () => void;
}) {
  const t = useT();
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, []);

  const turn = current.max
    ? t("loop.turnOf", { n: String(current.n), max: String(current.max) })
    : t("loop.turn", { n: String(current.n) });
  const when =
    current.due === null
      ? t("loop.running")
      : current.due <= now
        ? busy
          ? t("loop.waiting")
          : t("loop.now")
        : t("loop.next", { in: clock(current.due - now) });

  return (
    <div {...cn("LoopBar")}>
      <button {...cn("open")} title={t("loop.edit")} onClick={onOpen}>
        <Repeat size={12} strokeWidth={2} />
        <span {...cn("what")}>
          {t("loop.every")} {current.minutes} {t("loop.minutes")}
        </span>
        <span {...cn("when")}>{when}</span>
        {current.n > 0 && <span {...cn("turn")}>{turn}</span>}
        <span {...cn("text")}>{current.text}</span>
      </button>
      <button
        {...cn(":icon", "stop")}
        title={t("loop.stop")}
        onClick={() => loop.stop(convId)}
      >
        <X size={12} strokeWidth={2} />
      </button>
    </div>
  );
}
