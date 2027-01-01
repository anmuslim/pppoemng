import React, { createContext, useContext, useEffect, useState, useCallback } from 'react';
import { User } from '../types/index.ts';
import { takeSsoCode, tellParent } from '../embed.ts';
import { api, ApiError, getStoredToken, setStoredToken, removeStoredToken } from '../api/client.ts';

/** Keadaan masuk lewat Whusnet yang belum selesai. */
export type SsoState = { kind: 'link'; ticket: string; name: string } | { kind: 'error'; message: string };

interface AuthContextType {
  sso: SsoState | null;
  linkSso: (username: string, pass: string) => Promise<void>;
  user: User | null;
  token: string | null;
  loading: boolean;
  login: (username: string, pass: string) => Promise<void>;
  changePassword: (currentPassword: string, newPassword: string) => Promise<void>;
  logout: () => void;
  /** Keluar saat dibuka di dalam Whusnet: masuk berikutnya meminta password GAMAN lagi. */
  signOutSso: () => Promise<void>;
  refreshUser: () => Promise<void>;
}

const AuthContext = createContext<AuthContextType>({
  sso: null,
  linkSso: async () => {},
  user: null,
  token: null,
  loading: true,
  login: async () => {},
  changePassword: async () => {},
  logout: () => {},
  signOutSso: async () => {},
  refreshUser: async () => {},
});

export const AuthProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [user, setUser] = useState<User | null>(null);
  const [token, setToken] = useState<string | null>(getStoredToken());
  const [loading, setLoading] = useState(true);
  const [sso, setSso] = useState<SsoState | null>(null);

  const logout = useCallback(() => {
    removeStoredToken();
    setToken(null);
    setUser(null);
  }, []);

  const refreshUser = useCallback(async () => {
    if (!getStoredToken()) {
      setUser(null);
      setLoading(false);
      return;
    }
    // Server yang sedang restart / jaringan putus sesaat TIDAK boleh mengeluarkan pengguna:
    // hanya 401 yang berarti sesi benar-benar tidak berlaku.
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        const res = await api.auth.me();
        if (res.success && res.user) {
          setUser(res.user);
        } else {
          logout();
        }
        setLoading(false);
        return;
      } catch (err) {
        if (err instanceof ApiError && err.status === 401) {
          logout();
          setLoading(false);
          return;
        }
        if (attempt < 3) await new Promise((r) => setTimeout(r, 1000 * (attempt + 1)));
      }
    }
    setLoading(false); // tetap menyimpan token; pengguna dapat memuat ulang saat server pulih
  }, [logout]);

  const applySession = useCallback((res: { token: string; user: User }) => {
    setStoredToken(res.token);
    setToken(res.token);
    setUser(res.user);
    setSso(null);
  }, []);

  const exchangeSso = useCallback(
    async (code: string) => {
      try {
        applySession(await api.auth.sso(code));
      } catch (err) {
        if (err instanceof ApiError && err.status === 409 && err.data?.linkTicket) {
          setSso({ kind: 'link', ticket: err.data.linkTicket, name: err.data.name || '' });
        } else {
          setSso({ kind: 'error', message: err instanceof Error ? err.message : 'Gagal masuk dari Whusnet.' });
        }
      }
      setLoading(false);
    },
    [applySession]
  );

  const linkSso = async (username: string, pass: string) => {
    if (sso?.kind !== 'link') return;
    applySession(await api.auth.ssoLink({ linkTicket: sso.ticket, username, password: pass }));
    tellParent({ type: 'gaman:linked' }); // sidebar Whusnet perlu mengambil ulang daftar menu
  };

  const signOutSso = async () => {
    await api.auth.ssoSignOut();
    logout();
    tellParent({ type: 'gaman:reload' }); // form login dan sidebar Whusnet diambil ulang
  };

  useEffect(() => {
    const code = takeSsoCode();
    if (code) {
      // Token lama dibuang lebih dulu: di komputer bersama, user baru tidak boleh mewarisi akun sebelumnya.
      logout();
      exchangeSso(code);
    } else {
      refreshUser();
    }

    const handleUnauthorized = () => {
      logout();
      tellParent({ type: 'gaman:session-expired' });
    };

    // Database baru tersambung: pulihkan sesi yang tadi gagal dimuat (token masih tersimpan).
    const handleDbReady = () => {
      if (getStoredToken()) refreshUser();
    };

    window.addEventListener('auth:unauthorized', handleUnauthorized);
    window.addEventListener('db:ready', handleDbReady);
    return () => {
      window.removeEventListener('auth:unauthorized', handleUnauthorized);
      window.removeEventListener('db:ready', handleDbReady);
    };
  }, [refreshUser, exchangeSso, logout]);

  const login = async (username: string, pass: string) => {
    const res = await api.auth.login({ username, password: pass });
    if (res.success && res.token) {
      setStoredToken(res.token);
      setToken(res.token);
      setUser(res.user);
    } else {
      throw new Error('Gagal masuk');
    }
  };

  const changePassword = async (currentPassword: string, newPassword: string) => {
    const res = await api.auth.changePassword({ currentPassword, newPassword });
    // Token lama dicabut server saat password berubah; simpan token baru agar sesi berlanjut.
    if (res.token) {
      setStoredToken(res.token);
      setToken(res.token);
    }
    if (res.user) setUser(res.user);
  };

  return (
    <AuthContext.Provider value={{ sso, linkSso, user, token, loading, login, changePassword, logout, signOutSso, refreshUser }}>
      {children}
    </AuthContext.Provider>
  );
};

export const useAuth = () => useContext(AuthContext);
