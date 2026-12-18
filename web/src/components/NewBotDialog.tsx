/**
 * 新建 Bot 弹窗 —— 迁移自原型 `#newBot` 弹窗。
 *
 * 只填基本信息（名称 / 头像 / 提示词 / 工作目录）；
 * **模型与思考强度不在表单里** —— 创建时不下发这两个字段，
 * 后端按「未覆盖 → 继承全局」处理（bot.json 里不写 model_id / thinking_level）。
 * 需要单独指定时，创建后在「Bot 配置 › 基础」里改。
 */
import { useEffect, useRef, useState } from "react";
import { rpc } from "../lib/rpc";
import { useApp } from "../state/store";
import s from "./newBot.module.css";
import { Icon } from "./Icon";
import { AvatarPicker, DEFAULT_AVATAR_ID } from "./avatars";
import { DirPickerDialog } from "./DirPickerDialog";

export function NewBotDialog({ onClose }: { onClose: () => void }) {
  const { toast, refreshBots, selectBot } = useApp();
  const [name, setName] = useState("");
  // 默认选中一个预设（不让用户面对一片空白）；可以手动改成「名称首字」
  const [avatar, setAvatar] = useState(DEFAULT_AVATAR_ID);
  const [prompt, setPrompt] = useState("");
  const [workspacePath, setWorkspacePath] = useState("");
  const [picking, setPicking] = useState(false);
  const [busy, setBusy] = useState(false);
  const nameRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    nameRef.current?.focus();
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  async function create(): Promise<void> {
    if (!name.trim()) {
      toast("请填写 Bot 名称", "error");
      nameRef.current?.focus();
      return;
    }
    setBusy(true);
    try {
      // 注意：**不传** modelId / thinkingLevel —— 由后端继承全局默认。
      const { bot } = await rpc.botCreate({
        name: name.trim(),
        ...(avatar ? { avatar } : {}),
        ...(prompt.trim() ? { prompt: prompt.trim() } : {}),
        ...(workspacePath.trim() ? { workspacePath: workspacePath.trim() } : {}),
      });
      toast(`已创建 ${bot.name}`);
      await refreshBots();
      await selectBot(bot.id);
      onClose();
    } catch (err) {
      toast(`创建失败：${err instanceof Error ? err.message : String(err)}`, "error");
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
    <div className={s.mask} onClick={onClose}>
      <div
        className={s.dlg}
        role="dialog"
        aria-modal="true"
        onClick={(e) => e.stopPropagation()}
      >
        <div className={s.dlgHead}>
          <h3>新建 Bot</h3>
          <button className={s.close} type="button" onClick={onClose} title="关闭">
            <Icon name="close" size={14} className="ico" />
          </button>
        </div>

        <div className={s.dlgBody}>
          <div className={s.frow}>
            <label>名称</label>
            <input
              ref={nameRef}
              type="text"
              value={name}
              placeholder="前端重构"
              onChange={(e) => setName(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") void create();
              }}
            />
          </div>

          <div className={s.frow}>
            <label>头像</label>
            <div className={s.fldWrap}>
              <AvatarPicker value={avatar} name={name} onChange={setAvatar} />
              <div className={s.hint}>选一个预设小角色；选「首字」则用 Bot 名称的第一个字。</div>
            </div>
          </div>

          <div className={s.frow}>
            <label>提示词</label>
            <div className={s.fldWrap}>
              <textarea
                value={prompt}
                placeholder="你负责本仓库前端的重构与维护。改代码前先看 docs/pages.md。"
                onChange={(e) => setPrompt(e.target.value)}
              />
              <div className={s.hint}>
                写成这个 Bot 的 AGENT.md（它的系统提示词），之后在「Bot 配置 › 提示词」里改。
                模型、技能、MCP、渠道在创建后由 Bot 配置补齐（默认继承全局）。
              </div>
            </div>
          </div>

          <div className={s.frow}>
            <label>工作目录</label>
            <div className={s.fldWrap}>
              <div className={s.pathRow}>
                <input
                  type="text"
                  value={workspacePath}
                  placeholder="留空则用默认目录（~/.amicrew/bots/<botId>/workspace）"
                  onChange={(e) => setWorkspacePath(e.target.value)}
                />
                <button className={s.btn} type="button" onClick={() => setPicking(true)}>
                  浏览…
                </button>
              </div>
              <div className={s.hint}>
                Bot 的工具默认在这个目录里执行；留空则用该 Bot 自己的默认目录。填写的目录必须已存在。
              </div>
            </div>
          </div>

          <div className={s.note}>
            模型与思考强度默认使用全局配置（可在「Bot 配置 › 基础」里单独调整）。
          </div>
        </div>

        <div className={s.dlgFoot}>
          <button className={s.btn} type="button" onClick={onClose}>
            取消
          </button>
          <button className={s.primary} type="button" disabled={busy} onClick={() => void create()}>
            {busy ? "创建中…" : "创建"}
          </button>
        </div>
      </div>
    </div>

    {/* 选择器放在弹窗外面（兄弟节点）：放在里面的话，点它的遮罩会冒泡到外层遮罩，
        把新建 Bot 弹窗一起关掉。 */}
    {picking ? (
      <DirPickerDialog
        initialPath={workspacePath}
        onPick={(p) => {
          setWorkspacePath(p);
          setPicking(false);
        }}
        onClose={() => setPicking(false)}
      />
    ) : null}
    </>
  );
}
