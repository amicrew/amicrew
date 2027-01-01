/**
 * 目录选择器 —— 「工作目录」输入框旁边那个「浏览…」按钮弹出来的东西。
 *
 * 只做三件事：进子目录、回上一级、选当前目录。
 * 不建目录、不删目录、不重命名 —— 选个目录不该有副作用。
 *
 * 列表只列**目录**：选目录的弹窗里文件没有意义。
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { rpc, type DirEntry } from "../lib/rpc";
import { Icon } from "./Icon";
import s from "./dirPicker.module.css";

export function DirPickerDialog({
  initialPath,
  onPick,
  onClose,
}: {
  /** 起始目录；空 / 不可用时退回用户主目录。 */
  initialPath?: string;
  onPick: (path: string) => void;
  onClose: () => void;
}) {
  const [path, setPath] = useState("");
  const [parent, setParent] = useState<string | null>(null);
  const [home, setHome] = useState("");
  const [drives, setDrives] = useState<string[]>([]);
  const [entries, setEntries] = useState<DirEntry[]>([]);
  const [truncated, setTruncated] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [note, setNote] = useState("");
  /** 地址栏（可编辑，回车跳转；Windows 换盘也可走「磁盘」下拉）。 */
  const [jump, setJump] = useState("");
  /** 只有最后一次请求的结果算数（快速连点时旧响应不该盖掉新目录）。 */
  const reqId = useRef(0);

  const load = useCallback(async (target: string | undefined, fallbackNote = "") => {
    const id = ++reqId.current;
    setLoading(true);
    setError("");
    try {
      const res = await rpc.fsListDirs(target ? { path: target } : {});
      if (id !== reqId.current) return;
      setPath(res.path);
      setParent(res.parent);
      setEntries(res.entries);
      setTruncated(res.truncated);
      setHome(res.home);
      setDrives(res.drives ?? []);
      setJump(res.path);
      setNote(fallbackNote);
    } catch (err) {
      if (id !== reqId.current) return;
      const msg = err instanceof Error ? err.message : String(err);
      // 起始目录不可用（被删了 / 没权限）→ 退回主目录，
      // 别让用户对着一个报错发呆、还得自己猜该去哪。
      if (target && !fallbackNote) {
        void load(undefined, `原目录不可用（${msg}），已回到主目录`);
        return;
      }
      setError(msg);
    } finally {
      if (id === reqId.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load(initialPath?.trim() || undefined);
  }, [load, initialPath]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      // 捕获阶段 + 拦住冒泡：自己开着的时候，Esc 只关自己，
      // 不把外层弹窗（新建 Bot / 配置浮层）一起带走。
      e.stopPropagation();
      onClose();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [onClose]);

  const currentDrive = drives.find((d) => path.toLowerCase().startsWith(d.toLowerCase())) ?? "";

  return (
    <div className={s.mask} onClick={onClose}>
      <div
        className={s.dlg}
        role="dialog"
        aria-modal="true"
        aria-label="选择工作目录"
        onClick={(e) => e.stopPropagation()}
      >
        <div className={s.head}>
          <h3>选择工作目录</h3>
          <button className={s.close} type="button" onClick={onClose} title="关闭">
            <Icon name="close" size={14} />
          </button>
        </div>

        <div className={s.bar}>
          <button
            className={s.tool}
            type="button"
            disabled={!parent || loading}
            onClick={() => parent && void load(parent)}
            title="上一级"
          >
            <Icon name="arrowLeft" size={13} />
            上一级
          </button>
          <button
            className={s.tool}
            type="button"
            disabled={loading}
            onClick={() => void load(home || undefined)}
            title="回到用户主目录"
          >
            主目录
          </button>
          {drives.length > 0 ? (
            <select
              className={s.driveSelect}
              value={currentDrive}
              disabled={loading}
              title="切换磁盘"
              onChange={(e) => {
                if (e.target.value) void load(e.target.value);
              }}
            >
              {!currentDrive ? <option value="">磁盘</option> : null}
              {drives.map((d) => (
                <option key={d} value={d}>
                  {d}
                </option>
              ))}
            </select>
          ) : null}
          <input
            className={s.jump}
            type="text"
            value={jump}
            spellCheck={false}
            placeholder="输入路径后回车跳转（支持 ~、D:\\）"
            onChange={(e) => setJump(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && jump.trim()) void load(jump);
            }}
          />
          <button
            className={s.tool}
            type="button"
            disabled={loading || !jump.trim()}
            onClick={() => void load(jump)}
          >
            跳转
          </button>
        </div>

        {note ? <div className={s.note}>{note}</div> : null}

        <div className={s.list}>
          {loading ? (
            <div className={s.empty}>加载中…</div>
          ) : error ? (
            <div className={s.empty}>{error}</div>
          ) : entries.length === 0 ? (
            <div className={s.empty}>这个目录下没有子文件夹 —— 可以直接选它。</div>
          ) : (
            entries.map((e) => (
              <button
                key={e.path}
                type="button"
                className={s.row}
                onClick={() => void load(e.path)}
                title={e.path}
              >
                <span className={s.folder}>
                  <Icon name="folder" size={15} />
                </span>
                <span className={s.name}>{e.name}</span>
                <Icon name="chevronRight" size={12} stroke={3} className={s.go} />
              </button>
            ))
          )}
          {!loading && !error && truncated ? (
            <div className={s.empty}>子目录太多，只列了前 500 个 —— 用上面的地址栏直接跳。</div>
          ) : null}
        </div>

        <div className={s.foot}>
          <div className={s.cur} title={path}>
            {path || "…"}
          </div>
          <button className={s.btn} type="button" onClick={onClose}>
            取消
          </button>
          <button
            className={s.primary}
            type="button"
            disabled={loading || !path || !!error}
            onClick={() => onPick(path)}
          >
            选择此目录
          </button>
        </div>
      </div>
    </div>
  );
}
