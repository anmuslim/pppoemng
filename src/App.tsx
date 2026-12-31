import React, { Suspense, lazy, useState } from 'react';
import { ThemeProvider } from './context/ThemeContext.tsx';
import { AuthProvider, useAuth } from './context/AuthContext.tsx';
import { RouterProvider } from './context/RouterContext.tsx';
import { ToastProvider } from './components/common/Toast.tsx';
import { Header } from './components/layout/Header.tsx';
import { Sidebar, NavTab } from './components/layout/Sidebar.tsx';
import { DashboardView } from './views/DashboardView.tsx';
const RoutersView = lazy(() => import('./views/RoutersView.tsx').then((m) => ({ default: m.RoutersView })));
const SecretsView = lazy(() => import('./views/SecretsView.tsx').then((m) => ({ default: m.SecretsView })));
const ActiveView = lazy(() => import('./views/ActiveView.tsx').then((m) => ({ default: m.ActiveView })));
const ProfilesView = lazy(() => import('./views/ProfilesView.tsx').then((m) => ({ default: m.ProfilesView })));
const QueuesView = lazy(() => import('./views/QueuesView.tsx').then((m) => ({ default: m.QueuesView })));
const PoolsView = lazy(() => import('./views/PoolsView.tsx').then((m) => ({ default: m.PoolsView })));
const AuditLogView = lazy(() => import('./views/AuditLogView.tsx').then((m) => ({ default: m.AuditLogView })));
const OltView = lazy(() => import('./views/olt/OltView.tsx').then((m) => ({ default: m.OltView })));
const OltMonitorView = lazy(() =>
  import('./views/olt/OltMonitorView.tsx').then((m) => ({ default: m.OltMonitorView }))
);
const DatabaseView = lazy(() => import('./views/DatabaseView.tsx').then((m) => ({ default: m.DatabaseView })));
const UsersView = lazy(() => import('./views/UsersView.tsx').then((m) => ({ default: m.UsersView })));
import { SsoView } from './views/SsoView.tsx';
import { embedTarget, isEmbedded, isTab, onParentMessage, tellParent } from './embed.ts';
import { LoginView } from './views/LoginView.tsx';
import { ErrorBoundary } from './components/common/ErrorBoundary.tsx';
import { PasswordWarningBanner } from './components/layout/PasswordWarningBanner.tsx';
import { DbStatusBanner } from './components/layout/DbStatusBanner.tsx';
import { OltMonitorSection, isOltMonitorSection } from './views/olt/monitorTypes.ts';
import { Loader2 } from 'lucide-react';

const MainLayout: React.FC = () => {
  const { user, loading } = useAuth();
  const [currentTab, setCurrentTab] = useState<NavTab>((embedTarget.tab as NavTab | null) ?? 'dashboard');
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [tabLoading, setTabLoading] = useState(false);
  // Halaman Aktivasi OLT tetap ter-mount (hanya disembunyikan) setelah pertama kali dibuka:
  // input form, tab aktif, dan sesi Telnet tidak hilang saat pengguna pindah menu lalu kembali.
  const [oltKeptAlive, setOltKeptAlive] = useState(false);
  React.useEffect(() => {
    if (!user) setOltKeptAlive(false);
    else if (currentTab === 'olt') setOltKeptAlive(true);
  }, [user, currentTab]);

  // Sub-menu Monitoring OLT (Daftar OLT / ONU / Belum Teregister / Port / Info / Kejadian).
  const [oltMonSection, setOltMonSection] = useState<OltMonitorSection>(() => {
    if (isOltMonitorSection(embedTarget.sub)) return embedTarget.sub;
    try {
      const v = localStorage.getItem('pppoe_olt_monitor_section');
      return isOltMonitorSection(v) ? v : 'home';
    } catch {
      return 'home';
    }
  });
  React.useEffect(() => {
    try {
      localStorage.setItem('pppoe_olt_monitor_section', oltMonSection);
    } catch {
      /* abaikan */
    }
  }, [oltMonSection]);

  const handleSelectTab = (tab: NavTab) => {
    if (tab !== currentTab) {
      setTabLoading(true);
      setCurrentTab(tab);
      window.setTimeout(() => setTabLoading(false), 450);
    }
  };

  // Auto redirect if current tab is restricted for this user
  React.useEffect(() => {
    if (user && user.role !== 'superadmin' && user.allowedMenus && user.allowedMenus.length > 0) {
      if (!user.allowedMenus.includes(currentTab)) {
        // 'olt_settings' adalah hak tambahan, bukan halaman.
        const firstPage = user.allowedMenus.find((m) => m !== 'olt_settings');
        if (firstPage) setCurrentTab(firstPage as NavTab);
      }
    }
  }, [user, currentTab]);

  // Menu GAMAN ada di sidebar Whusnet: pindah halaman lewat pesan supaya iframe tidak dimuat ulang.
  React.useEffect(
    () =>
      onParentMessage('gaman:navigate', (d) => {
        if (!isTab(d.tab)) return;
        if (d.tab === 'olt_monitor' && isOltMonitorSection(d.sub)) setOltMonSection(d.sub);
        setCurrentTab(d.tab as NavTab);
      }),
    []
  );
  React.useEffect(() => {
    if (!loading) tellParent({ type: 'gaman:ready' });
  }, [loading]);
  React.useEffect(() => {
    if (user) tellParent({ type: 'gaman:navigated', tab: currentTab, sub: currentTab === 'olt_monitor' ? oltMonSection : null });
  }, [user, currentTab, oltMonSection]);

  const canView = (tab: NavTab) =>
    !!user && (user.role === 'superadmin' || !user.allowedMenus || user.allowedMenus.includes(tab));

  if (loading) {
    return (
      <div className="min-h-dvh w-full flex items-center justify-center bg-slate-50 dark:bg-zinc-950 text-slate-800 dark:text-zinc-200">
        <div className="flex flex-col items-center gap-3">
          <Loader2 className="w-8 h-8 text-sky-500 animate-spin" />
          <p className="text-xs font-medium">Memuat GAMAN NOC...</p>
        </div>
      </div>
    );
  }

  if (!user) {
    return (
      <>
        <div className="fixed top-0 inset-x-0 z-50">
          <DbStatusBanner />
        </div>
        {isEmbedded ? <SsoView /> : <LoginView />}
      </>
    );
  }

  return (
    <RouterProvider>
      {/* Tinggi tetap = layar: hanya area konten yang menggulir, header & sidebar diam
          (sebelumnya seluruh halaman menggulir sehingga sidebar ikut bergeser saat tinggi konten berubah). */}
      <div className="h-dvh overflow-hidden bg-slate-50 dark:bg-zinc-950 text-slate-900 dark:text-zinc-100 flex flex-col font-sans transition-colors">
        <Header onToggleMobileMenu={() => setMobileMenuOpen((prev) => !prev)} />

        {/* Global Menu Loading Progress Bar */}
        <div
          className={`h-0.5 w-full bg-slate-100 dark:bg-zinc-900 overflow-hidden relative z-40 transition-opacity duration-200 ${
            tabLoading ? 'opacity-100' : 'opacity-0 pointer-events-none'
          }`}
        >
          {tabLoading && (
            <div className="h-full bg-gradient-to-r from-sky-500 via-indigo-500 to-sky-400 animate-progress-indeterminate" />
          )}
        </div>

        <DbStatusBanner />
        <PasswordWarningBanner />

        <div className="flex-1 min-h-0 flex overflow-hidden">
          {!isEmbedded && <Sidebar
            currentTab={currentTab}
            onSelectTab={handleSelectTab}
            subTab={{ olt_monitor: oltMonSection }}
            onSelectSub={(tab, sub) => {
              if (tab === 'olt_monitor' && isOltMonitorSection(sub)) setOltMonSection(sub);
              handleSelectTab(tab);
            }}
            mobileOpen={mobileMenuOpen}
            onCloseMobile={() => setMobileMenuOpen(false)}
          />}

          {/* scrollbar-gutter: ruang scrollbar selalu disediakan -> lebar konten tidak meloncat saat scrollbar muncul/hilang */}
          <main className="flex-1 min-w-0 overflow-y-auto [scrollbar-gutter:stable]">
          <div className="p-3 sm:p-6 lg:p-8 max-w-[1600px] w-full mx-auto">
            {/* key=currentTab: error boundary di-reset saat pindah halaman. Menu yang tidak diizinkan tidak dirender
                (tidak memicu request yang pasti ditolak server). */}
            <ErrorBoundary key={currentTab}>
              <Suspense
                fallback={
                  <div className="flex items-center justify-center py-24">
                    <Loader2 className="w-6 h-6 text-sky-500 animate-spin" />
                  </div>
                }
              >
              {currentTab === 'dashboard' && canView('dashboard') && <DashboardView onNavigateTo={handleSelectTab} />}
              {currentTab === 'routers' && canView('routers') && <RoutersView />}
              {currentTab === 'secrets' && canView('secrets') && <SecretsView />}
              {currentTab === 'active' && canView('active') && <ActiveView />}
              {currentTab === 'profiles' && canView('profiles') && <ProfilesView />}
              {currentTab === 'queues' && canView('queues') && <QueuesView />}
              {currentTab === 'pools' && canView('pools') && <PoolsView />}
              {currentTab === 'audit' && canView('audit') && <AuditLogView />}
              {currentTab === 'users' && canView('users') && <UsersView />}
              {currentTab === 'olt_monitor' && canView('olt_monitor') && <OltMonitorView
                  section={oltMonSection}
                  onSectionChange={setOltMonSection}
                  onOpenActivation={canView('olt') ? () => handleSelectTab('olt') : undefined}
                />}
              {currentTab === 'database' && user.role === 'superadmin' && <DatabaseView />}
              </Suspense>
            </ErrorBoundary>
            {(oltKeptAlive || currentTab === 'olt') && canView('olt') && (
              <div className={currentTab === 'olt' ? '' : 'hidden'}>
                <ErrorBoundary>
                  <Suspense
                    fallback={
                      <div className="flex items-center justify-center py-24">
                        <Loader2 className="w-6 h-6 text-sky-500 animate-spin" />
                      </div>
                    }
                  >
                    <OltView />
                  </Suspense>
                </ErrorBoundary>
              </div>
            )}
          </div>
          </main>
        </div>
      </div>
    </RouterProvider>
  );
};

export default function App() {
  return (
    <ThemeProvider>
      <ToastProvider>
        <AuthProvider>
          <MainLayout />
        </AuthProvider>
      </ToastProvider>
    </ThemeProvider>
  );
}
