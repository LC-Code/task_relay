import type { ReactElement } from 'react';
import { Icon } from '../Icon';

/** 底部 Tab 可激活项（＋ 为动作按钮不参与路由激活） */
export type MobileTab = 'board' | 'chats' | 'notifications' | 'more';

export interface BottomTabsProps {
  active: MobileTab;
  /** 通知未读数（0/缺省 → 不显示角标） */
  unreadCount?: number;
  /** 会话未读数之和（T-115：各会话未读 Agent 回复数求和；0/缺省 → 不显示角标） */
  chatsUnreadCount?: number;
  /** 中央＋：新建任务（任意页面一键直达） */
  onAdd: () => void;
}

interface TabLinkItem {
  key: MobileTab;
  href: string;
  label: string;
  testid: string;
  icon: () => ReactElement;
}

const TAB_ITEMS: TabLinkItem[] = [
  { key: 'board', href: '#/board', label: '任务', testid: 'tab-board', icon: () => <Icon name="kanban" size={18} /> },
  { key: 'chats', href: '#/chats', label: '会话', testid: 'tab-chats', icon: () => <Icon name="messages-square" size={18} /> },
  { key: 'notifications', href: '#/notifications', label: '通知', testid: 'tab-notifications', icon: () => <Icon name="bell" size={18} /> },
  { key: 'more', href: '#/more', label: '我的', testid: 'tab-more', icon: () => <Icon name="user" size={18} /> },
];

/**
 * 移动端 App 壳底部导航（五槽等距：任务 / 会话 / ＋ / 通知 / 我的）。
 * 中央＋为栏内主色圆形按钮（不凸出、无标签）；激活槽药丸高亮 + 主题色 + 加粗；
 * 通知槽带未读角标。设计稿：cc_center docs/mobile-app-shell-mockup-v1.svg。
 */
export function BottomTabs({ active, unreadCount, chatsUnreadCount, onAdd }: BottomTabsProps): ReactElement {
  return (
    <nav className="bottom-tabs" data-testid="bottom-tabs" aria-label="主导航">
      <TabLink item={TAB_ITEMS[0]} active={active} />
      <TabLink item={TAB_ITEMS[1]} active={active} chatsUnreadCount={chatsUnreadCount} />
      <button type="button" className="tab-add" data-testid="tab-add" aria-label="新建任务" onClick={onAdd}>
        <Icon name="plus" size={20} />
      </button>
      <TabLink item={TAB_ITEMS[2]} active={active} unreadCount={unreadCount} />
      <TabLink item={TAB_ITEMS[3]} active={active} />
    </nav>
  );
}

function TabLink({
  item,
  active,
  unreadCount,
  chatsUnreadCount,
}: {
  item: TabLinkItem;
  active: MobileTab;
  unreadCount?: number;
  chatsUnreadCount?: number;
}): ReactElement {
  const isActive = item.key === active;
  return (
    <a
      className={isActive ? 'tab-item active' : 'tab-item'}
      data-testid={item.testid}
      href={item.href}
      aria-current={isActive ? 'page' : undefined}
    >
      {item.icon()}
      <span className="tab-label">{item.label}</span>
      {item.key === 'notifications' && unreadCount !== undefined && unreadCount > 0 ? (
        <span className="tab-badge" data-testid="tab-unread-badge" aria-label={`${unreadCount} 条未读通知`}>
          {unreadCount > 99 ? '99+' : unreadCount}
        </span>
      ) : null}
      {item.key === 'chats' && chatsUnreadCount !== undefined && chatsUnreadCount > 0 ? (
        <span className="tab-badge" data-testid="tab-chats-badge" aria-label={`${chatsUnreadCount} 条未读会话消息`}>
          {chatsUnreadCount > 99 ? '99+' : chatsUnreadCount}
        </span>
      ) : null}
    </a>
  );
}
