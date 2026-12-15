/**
 * 扩展交互弹窗 —— 应答 pi 扩展的 `ctx.ui.select/confirm/input`。
 *
 * 扩展在回合里向用户提问时，服务端发 `ui.request` 事件；这里渲染成弹窗，
 * 用户的选择回 `ui.respond`。
 *
 * 取消 = 回 null —— 服务端会把它翻译成「用户取消」（select/input → undefined，
 * confirm → false），扩展走取消分支，不会挂住。
 */
import { useEffect, useRef, useState } from "react";
import { useApp } from "../state/store";
import styles from "./extensionDialog.module.css";

export function ExtensionDialog() {
  const { state, respondUi } = useApp();
  const request = state.uiRequest;
  const [text, setText] = useState("");
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    setText("");
    if (request?.method === "input") inputRef.current?.focus();
  }, [request?.requestId, request?.method]);

  if (!request) return null;

  const botName = request.botId ? state.bots.find((b) => b.id === request.botId)?.name : undefined;

  return (
    <div className={styles.mask} role="dialog" aria-modal="true">
      <div className={styles.card}>
        <div className={styles.head}>
          <span className={styles.title}>{request.title || "扩展请求"}</span>
          {botName ? <span className={styles.badge}>{botName}</span> : null}
        </div>

        {request.message ? <div className={styles.message}>{request.message}</div> : null}

        {request.method === "select" ? (
          <div className={styles.options}>
            {(request.options ?? []).map((option) => (
              <button
                key={option}
                type="button"
                className={styles.option}
                onClick={() => void respondUi(option)}
              >
                {option}
              </button>
            ))}
          </div>
        ) : null}

        {request.method === "input" ? (
          <input
            ref={inputRef}
            className={styles.input}
            value={text}
            placeholder={request.placeholder ?? ""}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") void respondUi(text);
            }}
          />
        ) : null}

        <div className={styles.foot}>
          <button type="button" className={styles.ghost} onClick={() => void respondUi(null)}>
            取消
          </button>
          {request.method !== "select" ? (
            <button
              type="button"
              className={styles.primary}
              onClick={() => void respondUi(request.method === "confirm" ? true : text)}
            >
              {request.method === "confirm" ? "确定" : "提交"}
            </button>
          ) : null}
        </div>
      </div>
    </div>
  );
}
