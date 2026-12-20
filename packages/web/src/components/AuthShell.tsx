import type { ReactElement, ReactNode } from 'react';
import '../auth.css';

interface AuthShellProps {
  /** 右侧表单卡片内容 */
  children: ReactNode;
}

/** 认证页外壳：左侧品牌/痛点/拓扑艺术区，右侧表单插槽（登录、注册共用） */
export function AuthShell({ children }: AuthShellProps): ReactElement {
  return (
    <div className="auth-layout">
      <aside className="auth-hero">
        <div className="hero-grid" aria-hidden="true" />
        <span className="orb orb-a" aria-hidden="true" />
        <span className="orb orb-b" aria-hidden="true" />

        <header className="hero-brand">
          <RelayMark />
          <span>TaskRelay · 任务中继站</span>
        </header>

        <div className="hero-copy">
          <h2>多机 Claude Code 任务中继站</h2>
          <p>
            Web/小程序下发任务，Hub 统一调度，各机器 Agent 无头执行；线程消息、进度流、产物与 diff 实时回传，让分布式执行像本地一样可控。
          </p>
        </div>

        <section className="hero-pains" aria-label="行业痛点">
          <h3>行业痛点</h3>
          <ul>
            <li>
              <span className="pain-icon" aria-hidden="true">
                <ScatterIcon />
              </span>
              <div>
                <strong>执行分散，人肉串联</strong>
                <p>Coding Agent 被锁在单机，分发、盯梢、回收全靠 SSH 与人工。</p>
              </div>
            </li>
            <li>
              <span className="pain-icon" aria-hidden="true">
                <BlackBoxIcon />
              </span>
              <div>
                <strong>执行黑盒，进度焦虑</strong>
                <p>Agent 在做什么、卡在哪里、产出了什么，无人知晓。</p>
              </div>
            </li>
            <li>
              <span className="pain-icon" aria-hidden="true">
                <BrokenLinkIcon />
              </span>
              <div>
                <strong>断线丢上下文，无人值守难</strong>
                <p>网络抖动即中断，产物难收口，任务离不开人守。</p>
              </div>
            </li>
          </ul>
        </section>

        <HeroTopology />

        <footer className="hero-foot" aria-label="核心能力">
          <span>实时进度流</span>
          <span>产物收口</span>
          <span>接续链</span>
          <span>定时调度</span>
          <span>多用户隔离</span>
        </footer>
      </aside>

      <main className="auth-form-pane">
        <div className="auth-card">{children}</div>
      </main>
    </div>
  );
}

/** 品牌标识：一 hub 两 agent 的中继拓扑 */
function RelayMark(): ReactElement {
  return (
    <svg className="mark" viewBox="0 0 32 32" aria-hidden="true">
      <path d="M9 15 L23 9 M9 17 L23 23" stroke="#38bdf8" strokeWidth="1.6" opacity="0.7" fill="none" />
      <circle cx="6" cy="16" r="3.5" fill="#38bdf8" />
      <circle cx="26" cy="8" r="3" fill="#818cf8" />
      <circle cx="26" cy="24" r="3" fill="#4ade80" />
    </svg>
  );
}

/** Web → Hub → Agent×N 中继拓扑（装饰性动效） */
function HeroTopology(): ReactElement {
  return (
    <div className="hero-topology" aria-hidden="true">
      <svg viewBox="0 0 520 150">
        <path className="flow-line" d="M92 75 H206" />
        <path className="flow-line" d="M274 75 C 330 75, 340 40, 392 40" />
        <path className="flow-line" d="M274 75 H392" />
        <path className="flow-line" d="M274 75 C 330 75, 340 110, 392 110" />

        <circle className="node-halo" cx="240" cy="75" r="28" fill="#38bdf8" />

        <circle cx="60" cy="75" r="16" fill="#1e293b" stroke="#38bdf8" strokeWidth="1.5" />
        <circle cx="60" cy="75" r="4" fill="#38bdf8" />
        <text x="60" y="108" textAnchor="middle" fontSize="11" fill="#94a3b8">
          Web/小程序
        </text>

        <circle cx="240" cy="75" r="18" fill="#0ea5e9" />
        <path d="M233 75 h6 l3 -6 l3 12 l3 -6 h6" stroke="#08121f" strokeWidth="1.6" fill="none" strokeLinecap="round" strokeLinejoin="round" />
        <text x="240" y="112" textAnchor="middle" fontSize="11" fill="#94a3b8">
          Hub 调度
        </text>

        <circle cx="420" cy="40" r="10" fill="#1e293b" stroke="#818cf8" strokeWidth="1.5" />
        <circle cx="420" cy="75" r="10" fill="#1e293b" stroke="#818cf8" strokeWidth="1.5" />
        <circle cx="420" cy="110" r="10" fill="#1e293b" stroke="#818cf8" strokeWidth="1.5" />
        <text x="452" y="44" fontSize="11" fill="#94a3b8">
          Agent ×N 无头执行
        </text>
      </svg>
    </div>
  );
}

function ScatterIcon(): ReactElement {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
      <circle cx="5" cy="6" r="2.5" />
      <circle cx="19" cy="6" r="2.5" />
      <circle cx="12" cy="18" r="2.5" />
      <path d="M7 7.5 L10.5 16 M17 7.5 L13.5 16" strokeDasharray="2 3" />
    </svg>
  );
}

function BlackBoxIcon(): ReactElement {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
      <rect x="4" y="4" width="16" height="16" rx="3" />
      <path d="M9.5 9.5 a2.5 2.5 0 1 1 3.4 2.3 c-0.6 0.3 -0.9 0.8 -0.9 1.4 v0.3" />
      <circle cx="12" cy="16.6" r="0.4" fill="currentColor" />
    </svg>
  );
}

function BrokenLinkIcon(): ReactElement {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
      <path d="M9 15 l-1.5 1.5 a3.5 3.5 0 0 1 -5 -5 L6 8" />
      <path d="M15 9 l1.5 -1.5 a3.5 3.5 0 0 1 5 5 L18 16" />
      <path d="M4 4 l3 3 M20 20 l-3 -3" strokeDasharray="2 3" />
    </svg>
  );
}