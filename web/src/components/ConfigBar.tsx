import { useEffect, useState } from "react";
import { useApp } from "../state/store";
import { rpc } from "../lib/rpc";
import { Icon, type IconName } from "./Icon";
import s from "./chat.module.css";

/** 通知外层打开配置浮层。 */
function openConfig(detail: { section?: string; botId?: string }): void {
  window.dispatchEvent(new CustomEvent("amicrew:open-config", { detail }));
}

/**
 * 生效配置条 —— 迁移自原型 .cfgbar。
 *
 * 显示当前 Bot 实际生效的配置项，点击可就地改。
 */
export function ConfigBar() {
  const { state } = useApp();
  const bot = state.bots.find((b) => b.id === state.currentBotId);
  const botId = bot?.id;

  // 技能数：真实取自技能服务（bot.skillIds 是早期预留字段，从没被写过）。
  const [skillCount, setSkillCount] = useState<number | null>(null);
  useEffect(() => {
    if (!botId) return;
    let alive = true;
    void rpc
      .skillList(botId)
      .then((res) => {
        if (alive) setSkillCount(res.skills.filter((s) => s.enabled).length);
      })
      .catch(() => {
        if (alive) setSkillCount(null);
      });
    return () => {
      alive = false;
    };
  }, [botId]);

  // MCP 数：这个 Bot **实际能连**几个。
  // 必须带 botId —— 不带就只拿到全局那一份，Bot 专属的（bots/<id>/mcp.json）
  // 根本不在里面，白名单语义（空 = 全部 / "none" = 一个都不要）也得服务端算。
  const [mcpCount, setMcpCount] = useState<number | null>(null);
  useEffect(() => {
    if (!botId) return;
    let alive = true;
    void rpc
      .mcpList({ botId })
      .then((res) => {
        if (alive) setMcpCount(res.servers.filter((x) => x.enabled).length);
      })
      .catch(() => {
        if (alive) setMcpCount(null);
      });
    return () => {
      alive = false;
    };
  }, [botId]);

  // 任务数：**可执行**的（approved）条数 —— 和任务页顶部「可用 N 条」同口径。
  // 提案数：**待审批**的（proposed）条数 —— 用户还有活没批。
  // 依赖 taskVersion：任务增删/提案/审批/跑完都会推 task.changed，这里跟着重拉。
  const taskVersion = state.taskVersion;
  const [taskCount, setTaskCount] = useState<number | null>(null);
  const [proposalCount, setProposalCount] = useState<number | null>(null);
  useEffect(() => {
    if (!botId) return;
    let alive = true;
    void rpc
      .taskList({ botId })
      .then((res) => {
        if (!alive) return;
        setTaskCount(res.available);
        setProposalCount(res.proposed);
      })
      .catch(() => {
        if (!alive) return;
        setTaskCount(null);
        setProposalCount(null);
      });
    return () => {
      alive = false;
    };
  }, [botId, taskVersion]);

  if (!bot) return null;

  const enabledChannels = (bot.channels ?? []).filter((c) => c.enabled);
  const cronCount = bot.cronTaskIds?.length ?? 0;

  return (
    <div className={s.cfgbar}>
      {/* 「本 Bot 生效」标签已去掉 —— 顶部只留 Bot 名称 + 状态。 */}
      {/* 模型与思考强度不在这里展示 —— 发送按钮旁已经显示，避免同一信息出现两处。 */}
      {/* 高亮口径：只有「有活要干」的任务 / 提案才亮，其余一律白底 ——
          满屏彩色的 tag 等于没有重点。 */}
      <Cap
        icon="sparkle"
        label="技能"
        value={skillCount === null ? "—" : `${skillCount} 个`}
        onClick={() => openConfig({ section: "skills", botId: bot.id })}
      />
      <Cap
        icon="hub"
        label="MCP"
        value={mcpCount === null ? "—" : `${mcpCount} 个`}
        onClick={() => openConfig({ section: "mcp", botId: bot.id })}
      />
      <Cap
        icon="chat"
        label="渠道"
        value={enabledChannels.length > 0 ? `${enabledChannels.length} 个已接入` : "未接入"}
        onClick={() => openConfig({ section: "channels", botId: bot.id })}
      />
      <Cap
        icon="list"
        label="任务"
        value={taskCount === null ? "—" : `${taskCount} 条`}
        on={!!taskCount && taskCount > 0}
        onClick={() => openConfig({ section: "tasks", botId: bot.id })}
      />
      <Cap
        icon="bulb"
        label="提案"
        value={proposalCount === null ? "—" : `${proposalCount} 条`}
        on={!!proposalCount && proposalCount > 0}
        onClick={() => openConfig({ section: "tasks", botId: bot.id })}
      />
      <Cap
        icon="clock"
        label="定时"
        value={`${cronCount} 个`}
        onClick={() => openConfig({ section: "crons", botId: bot.id })}
      />
    </div>
  );
}

function Cap({
  icon,
  label,
  value,
  on,
  onClick,
}: {
  icon: IconName;
  label: string;
  value: string;
  /** 高亮：有活要干（任务 / 提案 > 0）。 */
  on?: boolean;
  onClick?: () => void;
}) {
  return (
    <button
      className={on ? `${s.cap} ${s.capOn}` : s.cap}
      type="button"
      onClick={onClick}
      title={onClick ? `打开${label}配置` : undefined}
    >
      <Icon name={icon} size={14} className="ico" />
      <span>{label}</span>
      <span className={s.v}>{value}</span>
    </button>
  );
}
