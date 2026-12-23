import React, { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  LayoutDashboard,
  Router as RouterIcon,
  KeyRound,
  Activity,
  Sliders,
  GitFork,
  Database,
  History,
  X,
  Radio,
  Server,
  Users,
  TerminalSquare,
  HardDrive,
  ChevronLeft,
  ChevronRight,
  PanelLeftClose,
  PanelLeftOpen,
  Gauge,
  ChevronDown,
  LayoutGrid,
  Cpu,
  ScanSearch,
  Network,
  Tags,
  Info,
  ListChecks,
} from 'lucide-react';
import { useRouterContext } from '../../context/RouterContext.tsx';
import { useAuth } from '../../context/AuthContext.tsx';

export type NavTab =
  | 'dashboard'
  | 'routers'
  | 'secrets'
  | 'active'
  | 'profiles'
  | 'queues'
  | 'pools'
  | 'audit'
  | 'users'
  | 'olt'
  | 'olt_monitor'
  | 'database';

interface SubItem {
  id: string;
  label: string;
  icon: React.ReactNode;
}

interface SidebarProps {
  currentTab: NavTab;
  onSelectTab: (tab: NavTab) => void;
  /** Sub-menu aktif per menu induk, mis. { olt_monitor: 'onu' }. */
  subTab?: Partial<Record<NavTab, string>>;
  onSelectSub?: (tab: NavTab, sub: string) => void;
  mobileOpen: boolean;
  onCloseMobile: () => void;
}

export const Sidebar: React.FC<SidebarProps> = ({
  currentTab,
  onSelectTab,
  subTab = {},
  onSelectSub,
  mobileOpen,
  onCloseMobile,
}) => {
  const { routers, selectedRouterId } = useRouterContext();
  const [isCollapsed, setIsCollapsed] = useState<boolean>(() => {
    try {
      return localStorage.getItem('pppoe_sidebar_collapsed') === 'true';
    } catch {
      return false;
    }
  });

  const toggleCollapse = () => {
    setIsCollapsed((prev) => {
      const next = !prev;
      try {
        localStorage.setItem('pppoe_sidebar_collapsed', String(next));
      } catch {}
      return next;
    });
  };

  // Popup melayang saat sidebar diperkecil. Dirender lewat portal (position: fixed) agar tidak
  // terpotong overflow sidebar; jeda tutup memberi waktu kursor pindah dari ikon ke popup.
  const [fly, setFly] = useState<{ id: string; top: number; left: number } | null>(null);
  const flyTimer = useRef<number | undefined>(undefined);
  const openFly = (id: string, el: HTMLElement) => {
    window.clearTimeout(flyTimer.current);
    const r = el.getBoundingClientRect();
    setFly({ id, top: r.top, left: r.right + 8 });
  };
  const closeFlySoon = () => {
    window.clearTimeout(flyTimer.current);
    flyTimer.current = window.setTimeout(() => setFly(null), 150);
  };
  const keepFly = () => window.clearTimeout(flyTimer.current);
  const flyRef = useRef<HTMLDivElement>(null);
  /** Fokus keluar: tutup, kecuali fokus pindah ke dalam popup (mis. saat item popup diklik). */
  const blurFly = (e: React.FocusEvent) => {
    if (flyRef.current?.contains(e.relatedTarget as Node | null)) return;
    closeFlySoon();
  };
  useEffect(() => {
    if (!fly) return;
    const close = () => setFly(null);
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && close();
    window.addEventListener('resize', close);
    window.addEventListener('scroll', close, true);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('resize', close);
      window.removeEventListener('scroll', close, true);
      window.removeEventListener('keydown', onKey);
    };
  }, [fly]);
  useEffect(() => () => window.clearTimeout(flyTimer.current), []);
  useEffect(() => {
    if (!isCollapsed) setFly(null);
  }, [isCollapsed]);

  // Menu induk yang sub-menunya dibuka manual (selain yang sedang aktif).
  const [openParents, setOpenParents] = useState<Partial<Record<NavTab, boolean>>>({});

  const selectSub = (tab: NavTab, sub: string) => {
    if (onSelectSub) onSelectSub(tab, sub);
    else onSelectTab(tab);
    onCloseMobile();
  };

  const navItems = [
    {
      id: 'dashboard' as NavTab,
      label: 'Dashboard',
      icon: <LayoutDashboard className="w-4 h-4" />,
      sublabel: 'Ringkasan & Metrik',
    },
    {
      id: 'routers' as NavTab,
      label: 'Router MikroTik',
      icon: <RouterIcon className="w-4 h-4" />,
      sublabel: `${routers.length} Terdaftar`,
    },
    {
      id: 'secrets' as NavTab,
      label: 'PPP Secrets',
      icon: <KeyRound className="w-4 h-4" />,
      sublabel: '/ppp/secret',
    },
    {
      id: 'active' as NavTab,
      label: 'PPP Active',
      icon: <Activity className="w-4 h-4" />,
      sublabel: 'Monitoring Realtime',
      pulse: true,
    },
    {
      id: 'profiles' as NavTab,
      label: 'PPP Profiles',
      icon: <Sliders className="w-4 h-4" />,
      sublabel: '/ppp/profile',
    },
    {
      id: 'queues' as NavTab,
      label: 'Simple Queues',
      icon: <GitFork className="w-4 h-4" />,
      sublabel: '/queue/simple',
    },
    {
      id: 'pools' as NavTab,
      label: 'IP Pool',
      icon: <Database className="w-4 h-4" />,
      sublabel: '/ip/pool',
    },
    {
      id: 'olt' as NavTab,
      label: 'Aktivasi OLT',
      icon: <TerminalSquare className="w-4 h-4" />,
      sublabel: 'Script GPON & Terminal',
    },
    {
      id: 'olt_monitor' as NavTab,
      label: 'Monitoring OLT',
      icon: <Gauge className="w-4 h-4" />,
      sublabel: 'ZTE C3xx/C6xx · C-Data · VSOL',
      children: [
        { id: 'home', label: 'Daftar OLT', icon: <LayoutGrid className="w-3.5 h-3.5" /> },
        { id: 'onu', label: 'ONU', icon: <Cpu className="w-3.5 h-3.5" /> },
        { id: 'unreg', label: 'ONU Belum Teregister', icon: <ScanSearch className="w-3.5 h-3.5" /> },
        { id: 'ports', label: 'Port', icon: <Network className="w-3.5 h-3.5" /> },
        { id: 'vlan', label: 'VLAN', icon: <Tags className="w-3.5 h-3.5" /> },
        { id: 'info', label: 'Info OLT', icon: <Info className="w-3.5 h-3.5" /> },
        { id: 'events', label: 'Kejadian', icon: <ListChecks className="w-3.5 h-3.5" /> },
      ] as SubItem[],
    },
    {
      id: 'audit' as NavTab,
      label: 'Riwayat Aktivitas',
      icon: <History className="w-4 h-4" />,
      sublabel: 'Audit Log & Catatan',
    },
    {
      id: 'users' as NavTab,
      label: 'Manajemen User',
      icon: <Users className="w-4 h-4" />,
      sublabel: 'Hak Akses & Akun',
    },
    {
      id: 'database' as NavTab,
      label: 'Status Database',
      icon: <HardDrive className="w-4 h-4" />,
      sublabel: 'Pengaturan · MySQL',
      superadminOnly: true,
    },
  ];

  const { user } = useAuth();
  const isSuperadmin = user?.role === 'superadmin';
  const allowedMenus = user?.allowedMenus || ['dashboard'];

  const visibleNavItems = navItems.filter((item) => {
    if (isSuperadmin) return true;
    if ((item as { superadminOnly?: boolean }).superadminOnly) return false;
    return allowedMenus.includes(item.id);
  });

  const onlineRoutersCount = routers.filter((r) => r.status === 'online').length;

  const renderNav = (collapsed: boolean) => (
    <div className="h-full flex flex-col justify-between p-2.5 select-none overflow-x-hidden">
      <div className="space-y-1">
        {/* Mobile close button (only in mobile drawer) */}
        <div className="lg:hidden flex items-center justify-between pb-3 mb-2 border-b border-slate-200 dark:border-zinc-800">
          <span className="font-semibold text-sm text-slate-800 dark:text-zinc-200">Menu Utama</span>
          <button
            onClick={onCloseMobile}
            className="p-1 text-slate-500 hover:text-slate-800 dark:hover:text-white"
            aria-label="Tutup menu"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Desktop Header Toggle Button */}
        <div className="hidden lg:flex items-center justify-between pb-2 mb-1 border-b border-slate-200 dark:border-zinc-800">
          {!collapsed && (
            <span className="text-[11px] font-bold uppercase tracking-wider text-slate-400 dark:text-zinc-500 px-1">
              Navigasi
            </span>
          )}
          <button
            onClick={toggleCollapse}
            className={`p-1.5 rounded-lg text-slate-400 hover:text-slate-700 dark:hover:text-zinc-200 hover:bg-slate-100 dark:hover:bg-zinc-800 transition-colors ${
              collapsed ? 'mx-auto' : 'ml-auto'
            }`}
            title={collapsed ? 'Perluas Navigasi (Expand Sidebar)' : 'Perkecil Navigasi (Minimize Sidebar)'}
            aria-label={collapsed ? 'Perluas Navigasi' : 'Perkecil Navigasi'}
          >
            {collapsed ? <ChevronRight className="w-4 h-4 text-sky-500" /> : <ChevronLeft className="w-4 h-4" />}
          </button>
        </div>

        {/* Navigation list */}
        <nav className="space-y-1">
          {visibleNavItems.map((item) => {
            const isActive = currentTab === item.id;
            const children = (item as { children?: SubItem[] }).children;
            const expanded = !!children && (isActive || !!openParents[item.id]);

            if (collapsed) {
              return (
                <div
                  key={item.id}
                  className="relative"
                  onMouseEnter={(e) => openFly(item.id, e.currentTarget)}
                  onMouseLeave={closeFlySoon}
                  onFocus={(e) => openFly(item.id, e.currentTarget)}
                  onBlur={blurFly}
                >
                  <button
                    onClick={() => {
                      onSelectTab(item.id);
                      onCloseMobile();
                    }}
                    className={`w-full flex items-center justify-center p-2.5 rounded-lg text-xs font-medium transition-all relative ${
                      isActive
                        ? 'bg-sky-600 text-white shadow-xs'
                        : 'text-slate-600 dark:text-zinc-400 hover:bg-slate-100 dark:hover:bg-zinc-800/80 hover:text-slate-900 dark:hover:text-zinc-100'
                    }`}
                    aria-label={item.label}
                    aria-haspopup={children ? 'menu' : undefined}
                    aria-expanded={children ? fly?.id === item.id : undefined}
                  >
                    <span className={`${isActive ? 'text-white' : 'text-slate-400 dark:text-zinc-500'}`}>
                      {item.icon}
                    </span>

                    {item.pulse && (
                      <span className="absolute top-1.5 right-1.5 flex h-2 w-2">
                        <span
                          className={`animate-ping absolute inline-flex h-full w-full rounded-full opacity-75 ${
                            isActive ? 'bg-white' : 'bg-emerald-400'
                          }`}
                        />
                        <span
                          className={`relative inline-flex rounded-full h-2 w-2 ${
                            isActive ? 'bg-white' : 'bg-emerald-500'
                          }`}
                        />
                      </span>
                    )}
                  </button>
                </div>
              );
            }

            return (
              <div key={item.id}>
              <button
                onClick={() => {
                  if (children) {
                    // Induk ber-sub-menu: buka/tutup daftar; bila belum aktif, langsung ke sub-menu pertama.
                    if (!isActive) selectSub(item.id, subTab[item.id] || children[0].id);
                    else setOpenParents((p) => ({ ...p, [item.id]: !expanded }));
                    return;
                  }
                  onSelectTab(item.id);
                  onCloseMobile();
                }}
                aria-expanded={children ? expanded : undefined}
                className={`w-full flex items-center justify-between px-3 py-2.5 rounded-lg text-xs font-medium transition-all text-left ${
                  isActive
                    ? 'bg-sky-600 text-white shadow-xs'
                    : 'text-slate-600 dark:text-zinc-400 hover:bg-slate-100 dark:hover:bg-zinc-800/80 hover:text-slate-900 dark:hover:text-zinc-100'
                }`}
              >
                <div className="flex items-center gap-3">
                  <span className={`${isActive ? 'text-white' : 'text-slate-400 dark:text-zinc-500'}`}>
                    {item.icon}
                  </span>
                  <div>
                    <span className="block leading-tight font-semibold">{item.label}</span>
                    <span
                      className={`text-[10px] block mt-0.5 leading-tight ${
                        isActive ? 'text-sky-100' : 'text-slate-500 dark:text-zinc-400 font-mono'
                      }`}
                    >
                      {item.sublabel}
                    </span>
                  </div>
                </div>

                {item.pulse && (
                  <span className="relative flex h-2 w-2">
                    <span
                      className={`animate-ping absolute inline-flex h-full w-full rounded-full opacity-75 ${
                        isActive ? 'bg-white' : 'bg-emerald-400'
                      }`}
                    />
                    <span
                      className={`relative inline-flex rounded-full h-2 w-2 ${
                        isActive ? 'bg-white' : 'bg-emerald-500'
                      }`}
                    />
                  </span>
                )}
                {children && (
                  <ChevronDown
                    className={`w-3.5 h-3.5 shrink-0 transition-transform ${expanded ? 'rotate-180' : ''} ${
                      isActive ? 'text-sky-100' : 'text-slate-400'
                    }`}
                  />
                )}
              </button>
              {children && expanded && (
                <div className="mt-1 ml-4 pl-2 border-l border-slate-200 dark:border-zinc-800 space-y-0.5">
                  {children.map((c) => {
                    const subActive = isActive && subTab[item.id] === c.id;
                    return (
                      <button
                        key={c.id}
                        onClick={() => selectSub(item.id, c.id)}
                        aria-current={subActive ? 'page' : undefined}
                        className={`w-full flex items-center gap-2 px-2.5 py-1.5 rounded-md text-[11px] font-medium text-left transition-colors ${
                          subActive
                            ? 'bg-sky-50 text-sky-700 dark:bg-sky-950/40 dark:text-sky-300 font-semibold'
                            : 'text-slate-600 dark:text-zinc-400 hover:bg-slate-100 dark:hover:bg-zinc-800/80 hover:text-slate-900 dark:hover:text-zinc-100'
                        }`}
                      >
                        <span className={subActive ? 'text-sky-600 dark:text-sky-400' : 'text-slate-400 dark:text-zinc-500'}>{c.icon}</span>
                        {c.label}
                      </button>
                    );
                  })}
                </div>
              )}
              </div>
            );
          })}
        </nav>
      </div>

      {/* Router Status Widget at bottom */}
      <div className="pt-3 border-t border-slate-200 dark:border-zinc-800">
        {collapsed ? (
          <div
            className="relative flex flex-col items-center"
            onMouseEnter={(e) => openFly('__router', e.currentTarget)}
            onMouseLeave={closeFlySoon}
          >
            <div className="p-2 rounded-lg bg-slate-50 dark:bg-zinc-800/60 border border-slate-200 dark:border-zinc-800 flex flex-col items-center justify-center cursor-pointer">
              <Server className="w-4 h-4 text-sky-500" />
              <span className="text-[10px] font-mono font-bold text-emerald-600 dark:text-emerald-400 mt-1">
                {onlineRoutersCount}/{routers.length}
              </span>
            </div>

          </div>
        ) : (
          <div className="p-3 rounded-lg bg-slate-50 dark:bg-zinc-800/60 border border-slate-200 dark:border-zinc-800">
            <div className="flex items-center justify-between text-[11px] font-semibold text-slate-800 dark:text-zinc-200">
              <span className="flex items-center gap-1.5">
                <Server className="w-3.5 h-3.5 text-sky-500" />
                <span>Target Router</span>
              </span>
              <span className="text-[10px] font-mono px-1.5 py-0.5 rounded-sm bg-slate-200 dark:bg-zinc-700 text-slate-700 dark:text-zinc-200 font-bold">
                {selectedRouterId === 'all' ? 'SEMUA' : 'SINGLE'}
              </span>
            </div>
            <div className="mt-2 text-[11px] text-slate-600 dark:text-zinc-400 space-y-1">
              <div className="flex justify-between">
                <span>Router Online:</span>
                <span className="font-semibold text-emerald-600 dark:text-emerald-400 tabular-nums">
                  {onlineRoutersCount} / {routers.length}
                </span>
              </div>
              <div className="flex justify-between">
                <span>Mode Demo:</span>
                <span className="font-semibold text-slate-800 dark:text-zinc-200">
                  {routers.some((r) => r.isDemo) ? 'Aktif' : 'Nonaktif'}
                </span>
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );

  const flyItem = fly ? visibleNavItems.find((n) => n.id === fly.id) : undefined;
  const flyChildren = (flyItem as { children?: SubItem[] } | undefined)?.children;
  const renderFly = () => {
    if (!fly || !isCollapsed) return null;
    const box = 'bg-slate-900 dark:bg-zinc-800 text-white rounded-md shadow-xl text-xs border border-slate-700 dark:border-zinc-700 whitespace-nowrap';
    let content: React.ReactNode = null;
    let estH = 48;
    if (fly.id === '__router') {
      estH = 80;
      content = (
        <div className={`p-2.5 pointer-events-none ${box}`}>
          <div className="font-semibold text-slate-100 flex items-center gap-1.5 mb-1">
            <Server className="w-3.5 h-3.5 text-sky-400" />
            <span>Target: {selectedRouterId === 'all' ? 'SEMUA ROUTER' : 'SINGLE ROUTER'}</span>
          </div>
          <div className="text-[11px] text-slate-300 font-mono">
            Online: {onlineRoutersCount} / {routers.length}
          </div>
          <div className="text-[10px] text-slate-400 mt-0.5">
            Mode Demo: {routers.some((r) => r.isDemo) ? 'Aktif' : 'Nonaktif'}
          </div>
        </div>
      );
    } else if (flyItem && flyChildren) {
      const isActive = currentTab === flyItem.id;
      estH = 44 + flyChildren.length * 30;
      content = (
        <div role="menu" aria-label={flyItem.label} className={`py-1.5 min-w-[200px] ${box}`}>
          <div className="px-3 pb-1.5 mb-1 border-b border-slate-700 dark:border-zinc-700">
            <div className="font-semibold text-slate-100">{flyItem.label}</div>
            <div className="text-[10px] text-slate-400 font-mono">{flyItem.sublabel}</div>
          </div>
          {flyChildren.map((c) => {
            const subActive = isActive && subTab[flyItem.id] === c.id;
            return (
              <button
                key={c.id}
                role="menuitem"
                onClick={() => {
                  selectSub(flyItem.id, c.id);
                  setFly(null);
                }}
                className={`w-full flex items-center gap-2 px-3 py-1.5 text-left transition-colors ${
                  subActive
                    ? 'bg-sky-600 text-white font-semibold'
                    : 'text-slate-300 hover:bg-slate-800 dark:hover:bg-zinc-700 hover:text-white'
                }`}
              >
                {c.icon} {c.label}
              </button>
            );
          })}
        </div>
      );
    } else if (flyItem) {
      content = (
        <div className={`px-2.5 py-1.5 pointer-events-none flex flex-col ${box}`}>
          <span className="font-semibold text-slate-100">{flyItem.label}</span>
          <span className="text-[10px] text-slate-400 font-mono">{flyItem.sublabel}</span>
        </div>
      );
    }
    if (!content) return null;
    const top = Math.max(8, Math.min(fly.top, window.innerHeight - estH - 8));
    return createPortal(
      // pl-2 / -ml-2: area transparan menjembatani celah antara ikon dan popup agar hover tidak putus.
      <div
        ref={flyRef}
        className="fixed z-[60] pl-2 -ml-2 animate-in fade-in duration-100"
        style={{ top, left: fly.left }}
        onMouseEnter={keepFly}
        onMouseLeave={closeFlySoon}
        onFocus={keepFly}
        onBlur={blurFly}
      >
        {content}
      </div>,
      document.body
    );
  };

  return (
    <>
      {renderFly()}
      {/* Desktop sidebar */}
      <aside
        className={`hidden lg:block shrink-0 bg-white dark:bg-zinc-900 border-r border-slate-200 dark:border-zinc-800 h-full overflow-y-auto transition-[width] duration-200 ${
          isCollapsed ? 'w-16' : 'w-60'
        }`}
      >
        {renderNav(isCollapsed)}
      </aside>

      {/* Mobile drawer */}
      {mobileOpen && (
        <div className="lg:hidden fixed inset-0 z-50 flex">
          <div
            className="fixed inset-0 bg-black/60 backdrop-blur-xs transition-opacity"
            onClick={onCloseMobile}
          />
          <div className="relative w-72 max-w-[80vw] bg-white dark:bg-zinc-900 border-r border-slate-200 dark:border-zinc-800 h-full shadow-2xl z-10 animate-in slide-in-from-left duration-200">
            {renderNav(false)}
          </div>
        </div>
      )}
    </>
  );
};
