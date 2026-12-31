import { setBusy } from '../../embed.ts';
import React, { useState, useEffect, useMemo, useCallback, useRef } from 'react';
import '@xterm/xterm/css/xterm.css';
import {
  Terminal,
  Server,
  FolderTree,
  FileCode2,
  Command,
  Gauge,
  PlugZap,
  Unplug,
  Copy,
  Check,
  ExternalLink,
  Settings2,
  Trash2,
  KeyRound,
  Radio,
  RotateCw,
  Lock,
  Unlock,
  Search,
} from './Icons.tsx';
import { useAuth } from '../../context/AuthContext.tsx';
import { useToast } from '../../components/common/Toast.tsx';
import { api, getStoredToken } from '../../api/client.ts';
import type { OltData, OLTConfig, SubTabConfig, ScriptData, OltShortcut } from './types.ts';
import { OltTelnetTerminal } from './OltTelnetTerminal.tsx';

/**
 * Modul Aktivasi OLT (dipindahkan dari aplikasi web-app-aktivasi):
 * generator script GPON, terminal Telnet/SSH ke OLT, serta pengelolaan
 * Node OLT, Area & VLAN, Template, Shortcut dan Profile Speed.
 * Login & hak akses memakai sistem GAMAN NOC (menu 'olt' & 'olt_settings').
 */

type TerminalState = 'NORMAL' | 'PASSWORD' | 'NOECHO' | 'USERNAME';
type OltNav = 'generator' | 'terminal' | 'olt' | 'area' | 'template' | 'shortcut' | 'speed';

const EMPTY_DATA: OltData = { oltConfigs: {}, templates: {}, terminalShortcuts: {}, speedProfiles: [] };

export const OltView: React.FC = () => {
  const { user } = useAuth();
  const toast = useToast();
  const isSuperadmin = user?.role === 'superadmin';
  const canEdit = isSuperadmin || !!user?.allowedMenus?.includes('olt_settings');

  const [oltConfigs, setOltConfigs] = useState<Record<string, OLTConfig>>(EMPTY_DATA.oltConfigs);
  const [templates, setTemplates] = useState<Record<string, string>>(EMPTY_DATA.templates);
  const [terminalShortcuts, setTerminalShortcuts] = useState<Record<string, OltShortcut | string>>(EMPTY_DATA.terminalShortcuts);
  const [speedProfiles, setSpeedProfiles] = useState<string[]>(EMPTY_DATA.speedProfiles);
  const [syncStatus, setSyncStatus] = useState<'synced' | 'syncing' | 'error'>('synced');
  const [isLoading, setIsLoading] = useState(true);

  // Search filter for area in generator
  const [areaSearchQuery, setAreaSearchQuery] = useState('');
  // Terminal States
  const [isTelnetConnected, setIsTelnetConnected] = useState(false);
  const [isTelnetConnecting, setIsTelnetConnecting] = useState(false);
  const [terminalState, setTerminalState] = useState<TerminalState>('NORMAL');
  const [terminalFontSize, setTerminalFontSize] = useState(11);
  const [terminalProtocol, setTerminalProtocol] = useState<'telnet' | 'ssh'>('telnet');
  const [terminalPort, setTerminalPort] = useState<string>('23');
  const [terminalUser, setTerminalUser] = useState<string>('');
  const [terminalPass, setTerminalPass] = useState<string>('');
  const [isTestingPing, setIsTestingPing] = useState(false);
  const [showTerminalSettings, setShowTerminalSettings] = useState(false);
  
  const stateRef = useRef<TerminalState>('NORMAL');
  const wsRef = useRef<WebSocket | null>(null);
  const terminalContainerRef = useRef<HTMLDivElement>(null);
  const xtermRef = useRef<any>(null);
  const idleTimeoutRef = useRef<any>(null);

  // UI States
  const [activeNav, setActiveNavRaw] = useState<OltNav>('generator');
  const setActiveNav = (nav: OltNav) => {
    if (nav !== 'generator' && nav !== 'terminal' && !canEdit) {
      toast.info('Pengaturan OLT hanya untuk pengguna dengan akses "Pengaturan OLT".');
      return;
    }
    setActiveNavRaw(nav);
  };
  const [selectedOLT, setSelectedOLT] = useState<string>('');
  const [selectedSub, setSelectedSub] = useState<string>('');
  const [activeRightTab, setActiveRightTab] = useState<'script' | 'telnet'>('script');
  const [isOLTExpanded, setIsOLTExpanded] = useState(false);
  const [isAreaExpanded, setIsAreaExpanded] = useState(false);
  const [isShortcutsExpanded, setIsShortcutsExpanded] = useState(false);
  const [showPasteConfirm, setShowPasteConfirm] = useState(false);

  // Form States (Pre-filled with standard initial parameters)
  const [slot, setSlot] = useState('1');
  const [port, setPort] = useState('1');
  const [onu, setOnu] = useState('1');
  const [sn, setSn] = useState('ZTEG12345678');
  const [odp, setOdp] = useState('ODP-DYG-01');
  const [pppSuffix, setPppSuffix] = useState('001');
  const [profile, setProfile] = useState('INTERNET_20M');
  const [locks, setLocks] = useState<Record<number, boolean>>({ 1: true, 2: true, 3: true, 4: true });
  const [copySuccess, setCopySuccess] = useState(false);

  // Profile Search Dropdown States
  const [isProfileDropdownOpen, setIsProfileDropdownOpen] = useState(false);
  const [profileSearchQuery, setProfileSearchQuery] = useState('');
  const [highlightedProfileIndex, setHighlightedProfileIndex] = useState(-1);
  const dropdownRef = useRef<HTMLDivElement>(null);
  const optionsContainerRef = useRef<HTMLDivElement>(null);

  // Admin Form States
  const [newNodeName, setNewNodeName] = useState('');
  const [newNodeIP, setNewNodeIP] = useState('');
  const [newNodeUser, setNewNodeUser] = useState('');
  const [newNodePass, setNewNodePass] = useState('');
  const [targetNodeForSub, setTargetNodeForSub] = useState('');
  const [newSubName, setNewSubName] = useState('');
  const [newSubVlan, setNewSubVlan] = useState('');
  const [newSubPrefix, setNewSubPrefix] = useState('');
  const [newSubProfile, setNewSubProfile] = useState('');
  const [newSubTemplate, setNewSubTemplate] = useState('');
  const [newTplName, setNewTplName] = useState('');
  const [newTplBody, setNewTplBody] = useState('');
  const [newShortcutName, setNewShortcutName] = useState('');
  const [newShortcutBody, setNewShortcutBody] = useState('');
  const [newShortcutCategory, setNewShortcutCategory] = useState('ZTE C320');
  const [isCategoryDropdownOpen, setIsCategoryDropdownOpen] = useState(false);
  const [categorySearchQuery, setCategorySearchQuery] = useState('');
  const [activeShortcutCategoryTab, setActiveShortcutCategoryTab] = useState('ZTE C320');
  const [newProfileName, setNewProfileName] = useState('');
  const [editingProfileIndex, setEditingProfileIndex] = useState<number | null>(null);
  const [editingProfileValue, setEditingProfileValue] = useState('');

  const templateAreaRef = useRef<HTMLTextAreaElement>(null);
  const shortcutAreaRef = useRef<HTMLTextAreaElement>(null);
  const categoryDropdownRef = useRef<HTMLDivElement>(null);

  useEffect(() => { stateRef.current = terminalState; }, [terminalState]);

  useEffect(() => {
    const handleClickOutside = (event: MouseEvent) => {
      if (dropdownRef.current && !dropdownRef.current.contains(event.target as Node)) {
        setIsProfileDropdownOpen(false);
      }
      if (categoryDropdownRef.current && !categoryDropdownRef.current.contains(event.target as Node)) {
        setIsCategoryDropdownOpen(false);
      }
    };
    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, []);

  const shortcutCategories = useMemo(() => {
    const cats = new Set<string>();
    cats.add('ZTE C320');
    Object.values(terminalShortcuts).forEach((s: any) => {
      const cat = typeof s === 'object' && s !== null ? s.category : 'ZTE C320';
      if (cat && cat.trim()) {
        cats.add(cat.trim());
      }
    });
    return Array.from(cats);
  }, [terminalShortcuts]);

  useEffect(() => {
    if (!shortcutCategories.includes(activeShortcutCategoryTab)) {
      setActiveShortcutCategoryTab(shortcutCategories[0] || 'ZTE C320');
    }
  }, [shortcutCategories, activeShortcutCategoryTab]);

  const filteredProfiles = useMemo(() => {
    return speedProfiles.filter(p => 
      p.toLowerCase().includes(profileSearchQuery.toLowerCase())
    );
  }, [speedProfiles, profileSearchQuery]);

  useEffect(() => {
    setHighlightedProfileIndex(-1);
  }, [profileSearchQuery, isProfileDropdownOpen]);

  useEffect(() => {
    if (highlightedProfileIndex >= 0 && optionsContainerRef.current) {
      const activeEl = optionsContainerRef.current.querySelector(`[data-index="${highlightedProfileIndex}"]`);
      if (activeEl) {
        activeEl.scrollIntoView({ block: 'nearest' });
      }
    }
  }, [highlightedProfileIndex]);

  const handleProfileKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (!isProfileDropdownOpen) {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        setIsProfileDropdownOpen(true);
        e.preventDefault();
      }
      return;
    }

    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setHighlightedProfileIndex(prev => {
        if (filteredProfiles.length === 0) return -1;
        const next = prev + 1;
        return next >= filteredProfiles.length ? 0 : next;
      });
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setHighlightedProfileIndex(prev => {
        if (filteredProfiles.length === 0) return -1;
        const next = prev - 1;
        return next < 0 ? filteredProfiles.length - 1 : next;
      });
    } else if (e.key === 'Enter') {
      if (highlightedProfileIndex >= 0 && highlightedProfileIndex < filteredProfiles.length) {
        e.preventDefault();
        const selected = filteredProfiles[highlightedProfileIndex];
        setProfile(selected);
        setIsProfileDropdownOpen(false);
      }
    } else if (e.key === 'Escape') {
      setIsProfileDropdownOpen(false);
    }
  };

  // Timer idle sisi browser: 3 menit tanpa aksi pengguna -> disconnect (server juga menegakkan 3 menit).
  const isConnectedRef = useRef(false);
  useEffect(() => { isConnectedRef.current = isTelnetConnected; }, [isTelnetConnected]);
  // Whusnet meminta konfirmasi sebelum meninggalkan halaman selama sesi terhubung.
  useEffect(() => {
    setBusy('aktivasi', isTelnetConnected);
    return () => setBusy('aktivasi', false);
  }, [isTelnetConnected]);

  const resetIdleTimer = useCallback(() => {
    if (idleTimeoutRef.current) clearTimeout(idleTimeoutRef.current);
    idleTimeoutRef.current = setTimeout(() => {
      if (!isConnectedRef.current) return;
      xtermRef.current?.writeln("\r\n\x1b[33m[SESSION TIMEOUT: 3 MENIT TANPA AKTIVITAS]\x1b[0m");
      disconnectTerminal();
    }, 3 * 60_000);
  }, []);

  const applyData = useCallback((data: OltData) => {
    setOltConfigs(data.oltConfigs || {});
    setTemplates(data.templates || {});
    setTerminalShortcuts(data.terminalShortcuts || {});
    setSpeedProfiles(Array.isArray(data.speedProfiles) ? data.speedProfiles : []);
  }, []);

  const loadData = useCallback(async () => {
    setIsLoading(true);
    try {
      const res = await api.olt.getData();
      applyData(res.data);
      setSyncStatus('synced');
    } catch (err: any) {
      setSyncStatus('error');
      toast.error('Gagal memuat data OLT', err?.message);
    } finally {
      setIsLoading(false);
    }
  }, [applyData]);

  useEffect(() => { loadData(); }, [loadData]);

  // Otomatis pilih OLT pertama jika belum ada yang terpilih
  useEffect(() => {
    const keys = Object.keys(oltConfigs);
    if (keys.length > 0 && (!selectedOLT || !oltConfigs[selectedOLT])) {
      const firstOLT = keys[0];
      setSelectedOLT(firstOLT);
      const subKeys = Object.keys(oltConfigs[firstOLT]?.subtabs || {});
      if (subKeys.length > 0) {
        setSelectedSub(subKeys[0]);
      }
    }
  }, [oltConfigs, selectedOLT]);

  // Otomatis pilih Area pertama ketika OLT berganti
  useEffect(() => {
    if (selectedOLT && oltConfigs[selectedOLT]) {
      const subKeys = Object.keys(oltConfigs[selectedOLT]?.subtabs || {});
      if (subKeys.length > 0 && (!selectedSub || !oltConfigs[selectedOLT]?.subtabs?.[selectedSub])) {
        setSelectedSub(subKeys[0]);
      }
    }
  }, [selectedOLT, oltConfigs, selectedSub]);

  // Otomatis isi profile dari konfigurasi area jika kosong
  useEffect(() => {
    if (selectedOLT && selectedSub && oltConfigs[selectedOLT]?.subtabs?.[selectedSub]) {
      const cfg = oltConfigs[selectedOLT].subtabs[selectedSub];
      if (cfg.speedProfile && cfg.speedProfile.trim()) {
        setProfile(cfg.speedProfile);
      } else if (!profile && speedProfiles.length > 0) {
        setProfile(speedProfiles[0]);
      }
    }
  }, [selectedOLT, selectedSub, oltConfigs, speedProfiles]);

  /** Simpan ke server. Bila gagal, data dimuat ulang dari server agar tampilan tidak menyimpang. */
  const saveToServer = useCallback(async (
    configs: Record<string, OLTConfig>,
    tpls: Record<string, string>,
    shortcuts: Record<string, OltShortcut | string>,
    profilesOpt?: string[]
  ) => {
    setSyncStatus('syncing');
    try {
      const res = await api.olt.saveData({
        oltConfigs: configs,
        templates: tpls,
        terminalShortcuts: shortcuts,
        speedProfiles: profilesOpt !== undefined ? profilesOpt : speedProfiles,
      });
      applyData(res.data);
      setSyncStatus('synced');
    } catch (err: any) {
      setSyncStatus('error');
      toast.error('Gagal menyimpan pengaturan OLT', err?.message);
      loadData();
    }
  }, [speedProfiles, applyData, loadData]);

  const seedDatabaseManual = async () => {
    if (!confirm("Muat ulang seluruh konfigurasi OLT, Area & VLAN, Template, Shortcut dan Speed bawaan?\nData OLT saat ini akan DITIMPA.")) return;
    setIsLoading(true);
    try {
      const res = await api.olt.seed();
      applyData(res.data);
      toast.success('Data bawaan OLT berhasil dimuat');
    } catch (err: any) {
      toast.error('Gagal memuat data bawaan', err?.message);
    } finally {
      setIsLoading(false);
    }
  };

  const copyToClipboard = (text: string) => {
    if (!text) return;
    navigator.clipboard.writeText(text).then(() => {
      setCopySuccess(true);
      setTimeout(() => setCopySuccess(false), 2000);
    });
  };

  const insertParam = (p: string, isShortcut = false) => {
    const textarea = isShortcut ? shortcutAreaRef.current : templateAreaRef.current;
    if (!textarea) return;
    const start = textarea.selectionStart;
    const currentVal = isShortcut ? newShortcutBody : newTplBody;
    const newVal = currentVal.substring(0, start) + `{${p}}` + currentVal.substring(textarea.selectionEnd);
    if (isShortcut) setNewShortcutBody(newVal); else setNewTplBody(newVal);
    setTimeout(() => {
        textarea.focus();
        const newPos = start + p.length + 2;
        textarea.setSelectionRange(newPos, newPos);
    }, 0);
  };

  const disconnectTerminal = useCallback(() => {
    if (wsRef.current) {
        wsRef.current.close();
        wsRef.current = null;
    }
    setIsTelnetConnected(false);
    setIsTelnetConnecting(false);
    if (idleTimeoutRef.current) clearTimeout(idleTimeoutRef.current);
  }, []);

  const initTerminal = useCallback(async () => {
    if (!terminalContainerRef.current) return;
    // xterm dimuat dari paket npm (bukan CDN) agar tetap jalan di jaringan NOC tanpa internet.
    const { Terminal: TerminalLib } = await import('@xterm/xterm');
    if (!terminalContainerRef.current) return;

    if (!xtermRef.current || !terminalContainerRef.current.hasChildNodes()) {
      terminalContainerRef.current.innerHTML = '';
      if (xtermRef.current) {
        try { xtermRef.current.dispose(); } catch {}
        xtermRef.current = null;
      }

      const term = new TerminalLib({
        cursorBlink: true, 
        fontSize: terminalFontSize, 
        fontFamily: 'JetBrains Mono, monospace',
        theme: {
          background: '#050505',
          foreground: '#10b981',
          cursor: '#10b981',
          selectionBackground: 'rgba(16, 185, 129, 0.3)'
        },
        convertEol: true, 
        rows: 45,
        cols: 100
      });
      term.open(terminalContainerRef.current);
      xtermRef.current = term;

      term.onData((data: string) => {
        resetIdleTimer();
        const ws = wsRef.current;
        if (ws && ws.readyState === WebSocket.OPEN) {
          if (data === '\r') {
            term.write('\r\n');
            ws.send(JSON.stringify({ type: 'input', data: '\r' }));
          } else {
            if (stateRef.current === 'USERNAME') term.write(data);
            ws.send(JSON.stringify({ type: 'input', data }));
          }
        }
      });
    }
  }, [terminalFontSize, resetIdleTimer]);

  useEffect(() => {
    if (activeRightTab === 'telnet' && activeNav === 'generator') {
      const timer = setTimeout(() => {
        initTerminal().then(() => xtermRef.current?.focus());
      }, 80);
      return () => clearTimeout(timer);
    }
  }, [activeRightTab, activeNav, initTerminal]);

  // Tutup sesi terminal & bersihkan xterm saat halaman OLT ditinggalkan.
  useEffect(() => {
    return () => {
      try { wsRef.current?.close(); } catch {}
      wsRef.current = null;
      try { xtermRef.current?.dispose(); } catch {}
      xtermRef.current = null;
      if (idleTimeoutRef.current) clearTimeout(idleTimeoutRef.current);
    };
  }, []);

  useEffect(() => {
    if (xtermRef.current) {
      xtermRef.current.options.fontSize = terminalFontSize;
      try {
        xtermRef.current.resize(xtermRef.current.cols || 100, 45);
      } catch {}
    }
  }, [terminalFontSize]);

  const addNode = () => {
    if (!newNodeName || !newNodeIP) return;
    const key = newNodeName.trim().toUpperCase().replace(/\s+/g, '_');
    if (oltConfigs[key] && !confirm(`Node ${key} sudah ada. Timpa datanya?`)) return;
    const updated = { ...oltConfigs, [key]: { code: `${newNodeName} - ${newNodeIP}`, username: newNodeUser, password: newNodePass, subtabs: {} } };
    setOltConfigs(updated); saveToServer(updated, templates, terminalShortcuts);
    setNewNodeName(''); setNewNodeIP(''); setNewNodeUser(''); setNewNodePass('');
  };

  const deleteNode = (k: string) => {
    if (confirm(`Hapus Node ${k}?`)) {
      const updated = { ...oltConfigs }; 
      delete updated[k];
      setOltConfigs(updated); saveToServer(updated, templates, terminalShortcuts);
    }
  };

  const addSubArea = () => {
    const target = targetNodeForSub || selectedOLT;
    if (!target || !newSubName || !newSubVlan || !newSubTemplate) return toast.error("Lengkapi data area!");
    const node = oltConfigs[target];
    if (!node) return;
    const updated = { ...oltConfigs, [target]: { ...node, subtabs: { ...(node.subtabs || {}), [newSubName]: { vlan: parseInt(newSubVlan), ppp_prefix: newSubPrefix, ip_olt: node.code.split(' - ')[1] || node.code, vlanProfile: newSubProfile, speedProfile: '', template: newSubTemplate } } } };
    setOltConfigs(updated); saveToServer(updated, templates, terminalShortcuts);
    setNewSubName(''); setNewSubVlan(''); setNewSubPrefix(''); setNewSubProfile('');
  };

  const deleteSubArea = (nodeKey: string, subKey: string) => {
    if (confirm(`Hapus Area ${subKey} di OLT ${nodeKey}?`)) {
        const node = oltConfigs[nodeKey];
        if (node && node.subtabs) {
            const subtabs = { ...node.subtabs };
            delete subtabs[subKey];
            const updated = { ...oltConfigs, [nodeKey]: { ...node, subtabs } };
            setOltConfigs(updated); saveToServer(updated, templates, terminalShortcuts);
        }
    }
  };

  const addTemplate = () => {
    if (!newTplName || !newTplBody) return;
    const updated = { ...templates, [newTplName]: newTplBody };
    setTemplates(updated); saveToServer(oltConfigs, updated, terminalShortcuts);
    setNewTplName(''); setNewTplBody('');
  };

  const deleteTemplate = (name: string) => {
    if (confirm(`Hapus Template ${name}?`)) {
        const updated = { ...templates };
        delete updated[name];
        setTemplates(updated); saveToServer(oltConfigs, updated, terminalShortcuts);
    }
  };

  const addShortcut = () => {
    if (!newShortcutName || !newShortcutBody) return;
    const cat = newShortcutCategory.trim() || 'ZTE C320';
    const updated = { ...terminalShortcuts, [newShortcutName]: { body: newShortcutBody, category: cat } };
    setTerminalShortcuts(updated); saveToServer(oltConfigs, templates, updated);
    setNewShortcutName(''); setNewShortcutBody('');
  };

  const deleteShortcut = (name: string) => {
    if (confirm(`Hapus Shortcut ${name}?`)) {
        const updated = { ...terminalShortcuts };
        delete updated[name];
        setTerminalShortcuts(updated);
        saveToServer(oltConfigs, templates, updated);
    }
  };

  const addSpeedProfile = () => {
    if (!newProfileName || !newProfileName.trim()) return;
    const trimmed = newProfileName.trim();
    if (speedProfiles.includes(trimmed)) return toast.error("Profile sudah ada!");
    const updated = [...speedProfiles, trimmed];
    setSpeedProfiles(updated);
    saveToServer(oltConfigs, templates, terminalShortcuts, updated);
    setNewProfileName('');
  };

  const startEditProfile = (index: number) => {
    setEditingProfileIndex(index);
    setEditingProfileValue(speedProfiles[index]);
  };

  const saveEditProfile = () => {
    if (editingProfileIndex === null || !editingProfileValue.trim()) return;
    const trimmed = editingProfileValue.trim();
    const updated = [...speedProfiles];
    updated[editingProfileIndex] = trimmed;
    setSpeedProfiles(updated);
    saveToServer(oltConfigs, templates, terminalShortcuts, updated);
    setEditingProfileIndex(null);
    setEditingProfileValue('');
    if (profile === speedProfiles[editingProfileIndex]) {
      setProfile(trimmed);
    }
  };

  const cancelEditProfile = () => {
    setEditingProfileIndex(null);
    setEditingProfileValue('');
  };

  const deleteSpeedProfile = (index: number) => {
    const profileToDelete = speedProfiles[index];
    if (confirm(`Hapus Profile Speed "${profileToDelete}"?`)) {
      const updated = speedProfiles.filter((_, i) => i !== index);
      setSpeedProfiles(updated);
      saveToServer(oltConfigs, templates, terminalShortcuts, updated);
      if (profile === profileToDelete) {
        setProfile('');
      }
    }
  };

  const clearTerminal = () => {
    if (xtermRef.current) xtermRef.current.reset();
  };

  const copyTerminalText = () => {
    const selection = xtermRef.current?.getSelection();
    if (selection) {
      navigator.clipboard.writeText(selection);
      toast.success('Teks terseleksi berhasil disalin');
    } else {
      toast.info('Blok/seleksi teks di terminal terlebih dahulu');
    }
  };

  // Kredensial CLI di "Opsi OLT" hanya PENGGANTI sementara; bila kosong server memakai kredensial tersimpan.
  useEffect(() => {
    setTerminalUser('');
    setTerminalPass('');
  }, [selectedOLT]);

  const wsSend = (obj: unknown) => {
    const ws = wsRef.current;
    if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(obj));
  };

  const loginOLTAuto = () => {
    if (!isTelnetConnected || !wsRef.current) return toast.error('Terminal belum terhubung', 'Klik [Connect] terlebih dahulu.');
    wsSend({ type: 'autologin', user: terminalUser || undefined, password: terminalPass || undefined });
    resetIdleTimer();
  };

  const testConnection = async () => {
    if (!selectedOLT) return toast.error('Pilih OLT terlebih dahulu!');
    setIsTestingPing(true);
    const targetPort = terminalPort || (terminalProtocol === 'ssh' ? '22' : '23');
    xtermRef.current?.write(`\r\n\x1b[1;36m[DIAGNOSTIK: Memeriksa konektivitas ke OLT ${currentOltIP}:${targetPort}...]\x1b[0m\r\n`);
    try {
      const { data } = await api.olt.testConnection(selectedOLT, targetPort);
      if (data.reachable) {
        xtermRef.current?.writeln(`\x1b[1;32m✓ ${data.message}\x1b[0m`);
      } else {
        xtermRef.current?.writeln(`\x1b[1;31m✗ ${data.message}\x1b[0m`);
        xtermRef.current?.writeln(`\x1b[33mTips: Pastikan server memiliki rute ke IP OLT (${data.host}) atau VPN aktif.\x1b[0m\r\n`);
      }
    } catch (err: any) {
      xtermRef.current?.writeln(`\x1b[1;31m✗ Gagal tes koneksi: ${err.message}\x1b[0m\r\n`);
    } finally {
      setIsTestingPing(false);
    }
  };

  const openWebOLT = () => {
    if (!currentOltIP) return toast.error('Pilih OLT dulu!');
    window.open(`http://${currentOltIP}`, '_blank', 'noopener,noreferrer');
  };

  const sendCommandToTerminal = (scriptRaw: string) => {
    if (!isTelnetConnected) return toast.error('Terminal offline', 'Hubungkan ke OLT dengan klik [Connect] terlebih dahulu.');
    const lockCommands = Object.entries(locks).map(([n, l]) => `interface eth eth_0/${n} state ${l ? 'lock' : 'unlock'}`).join('\n');
    const data: ScriptData = { slot, port, onu, sn, odp, profile, vlan: currentCfg?.vlan || 0, vlanProfile: currentCfg?.vlanProfile || '', pppoe: (currentCfg?.ppp_prefix || '') + pppSuffix, locks: lockCommands, vlanLines: '' };
    let processed = String(scriptRaw);
    Object.keys(data).forEach(k => { processed = processed.replace(new RegExp(`{${k}}`, 'g'), String((data as any)[k])); });

    if (!wsRef.current || wsRef.current.readyState !== WebSocket.OPEN) {
      toast.error('Koneksi terminal ke OLT terputus!');
      return;
    }
    xtermRef.current?.write(`\r\n\x1b[1;33m[MENGIRIM PERINTAH KE OLT...]\x1b[0m\r\n`);

    processed.split('\n').forEach(line => {
      if (line.trim().length > 0) {
        xtermRef.current?.write(`\x1b[1;36m>> ${line}\x1b[0m\r\n`);
        wsSend({ type: 'input', data: line + '\r' });
      }
    });
    setShowPasteConfirm(false);
    resetIdleTimer();
  };

  const connectTerminal = () => {
    if (!selectedOLT || !currentOltIP) {
      toast.error('Pilih Node OLT di panel kiri terlebih dahulu!');
      return;
    }
    const token = getStoredToken();
    if (!token) {
      toast.error('Sesi login tidak ditemukan. Silakan login ulang.');
      return;
    }

    setIsTelnetConnecting(true);
    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const wsUrl = `${proto}//${window.location.host}/ws/olt-terminal`;

    try {
      if (wsRef.current) {
        try { wsRef.current.close(); } catch {}
      }

      const ws = new WebSocket(wsUrl);
      wsRef.current = ws;
      const targetPort = terminalPort || (terminalProtocol === 'ssh' ? '22' : '23');
      const isCurrent = () => wsRef.current === ws;

      ws.onopen = () => {
        ws.send(JSON.stringify({ type: 'auth', token }));
        ws.send(JSON.stringify({
          type: 'connect',
          oltId: selectedOLT,
          protocol: terminalProtocol,
          port: targetPort,
          user: terminalUser || undefined,
          password: terminalPass || undefined,
        }));
        resetIdleTimer();
      };

      ws.onmessage = (e) => {
        if (!isCurrent()) return;
        try {
          const d = JSON.parse(e.data);
          if (d.type === 'connection_status') {
            setIsTelnetConnecting(false);
            setIsTelnetConnected(Boolean(d.connected));
            if (!d.connected) setTerminalState('NORMAL');
          } else if (d.type === 'data' || d.type === 'status') {
            xtermRef.current?.write(d.data || '');
          } else if (d.type === 'state') {
            setTerminalState(d.data as TerminalState);
          } else if (d.type === 'error') {
            xtermRef.current?.writeln(`\r\n\x1b[1;31m[DITOLAK: ${d.message}]\x1b[0m\r\n`);
          }
        } catch {
          /* abaikan pesan tidak dikenal */
        }
      };

      ws.onerror = () => {
        if (!isCurrent()) return;
        setIsTelnetConnecting(false);
        setIsTelnetConnected(false);
        xtermRef.current?.writeln("\r\n\x1b[1;31m[WEBSOCKET ERROR: Gagal terhubung ke server]\x1b[0m");
        xtermRef.current?.writeln("\x1b[33mBila memakai Nginx, pastikan lokasi /ws/ meneruskan header Upgrade (lihat README).\x1b[0m\r\n");
      };

      ws.onclose = () => {
        if (!isCurrent()) return;
        wsRef.current = null;
        setIsTelnetConnecting(false);
        setIsTelnetConnected(false);
        xtermRef.current?.writeln("\r\n\x1b[31m[SESI TERMINAL OLT DITUTUP / OFFLINE]\x1b[0m\r\n");
      };
    } catch (e: any) {
      setIsTelnetConnecting(false);
      setIsTelnetConnected(false);
      xtermRef.current?.writeln(`\r\n\x1b[31m[KONEKSI GAGAL: ${e.message}]\x1b[0m\r\n`);
    }
  };

  const currentOltIP = useMemo(() => {
    if (!selectedOLT || !oltConfigs[selectedOLT]) return '';
    const parts = (oltConfigs[selectedOLT] as OLTConfig).code.split(' - ');
    return parts.length > 1 ? parts[1] : parts[0];
  }, [selectedOLT, oltConfigs]);

  const currentCfg = useMemo<SubTabConfig | null>(() => {
    if (!selectedOLT || !selectedSub || !oltConfigs[selectedOLT]) return null;
    const node = oltConfigs[selectedOLT] as OLTConfig;
    return node.subtabs?.[selectedSub] || null;
  }, [selectedOLT, selectedSub, oltConfigs]);

  const generatedScript = useMemo<string>(() => {
    if (isLoading || !selectedOLT || !selectedSub || !currentCfg || !templates[currentCfg.template]) return '-- Konfigurasi belum lengkap --';
    const lockCommands = Object.entries(locks).map(([n, l]) => `interface eth eth_0/${n} state ${l ? 'lock' : 'unlock'}`).join('\n');
    const data: ScriptData = { slot, port, onu, sn, odp, profile, vlan: currentCfg.vlan, vlanProfile: currentCfg.vlanProfile || '', pppoe: (currentCfg.ppp_prefix || '') + pppSuffix, locks: lockCommands, vlanLines: '' };
    let tpl = String(templates[currentCfg.template] || '');
    Object.keys(data).forEach(k => { tpl = tpl.replace(new RegExp(`{${k}}`, 'g'), String((data as any)[k])); });
    return tpl;
  }, [currentCfg, templates, slot, port, onu, sn, odp, pppSuffix, profile, locks, isLoading, selectedOLT, selectedSub]);

  const paramList = ['slot', 'port', 'onu', 'sn', 'odp', 'pppoe', 'profile', 'vlan', 'vlanProfile', 'locks'];
  const navItems: { id: OltNav; label: string; icon: React.ReactNode; count?: number; settings: boolean }[] = [
    { id: 'generator', label: 'Generator & Terminal', icon: <FileCode2 className="w-3.5 h-3.5" />, settings: false },
    { id: 'terminal', label: 'Terminal Telnet', icon: <Terminal className="w-3.5 h-3.5" />, settings: false },
    { id: 'olt', label: 'Node OLT', icon: <Server className="w-3.5 h-3.5" />, count: Object.keys(oltConfigs).length, settings: true },
    { id: 'area', label: 'Area & VLAN', icon: <FolderTree className="w-3.5 h-3.5" />, count: Object.values(oltConfigs).reduce((acc, o) => acc + Object.keys(o?.subtabs || {}).length, 0), settings: true },
    { id: 'template', label: 'Template', icon: <FileCode2 className="w-3.5 h-3.5" />, count: Object.keys(templates).length, settings: true },
    { id: 'shortcut', label: 'Shortcut', icon: <Command className="w-3.5 h-3.5" />, count: Object.keys(terminalShortcuts).length, settings: true },
    { id: 'speed', label: 'Profile / Speed', icon: <Gauge className="w-3.5 h-3.5" />, count: speedProfiles.length, settings: true },
  ];

  const navTitle: Record<OltNav, { title: string; subtitle: string }> = {
    generator: { title: 'Aktivasi OLT', subtitle: 'Generator script GPON & terminal CLI OLT (Telnet/SSH)' },
    terminal: { title: 'Terminal Telnet OLT', subtitle: 'Terminal CLI interaktif ke OLT — ketik langsung dari keyboard' },
    olt: { title: 'Manajemen Node OLT', subtitle: 'Kelola data OLT, IP address, username & password koneksi' },
    area: { title: 'Manajemen Area & VLAN', subtitle: 'Pemetaan area, VLAN ID, PPP prefix dan template OLT' },
    template: { title: 'Template Script Designer', subtitle: 'Template script GPON dengan placeholder parameter otomatis' },
    shortcut: { title: 'Shortcut Perintah Terminal', subtitle: 'Perintah cepat CLI OLT dengan kategori & parameter dinamis' },
    speed: { title: 'Manajemen Profile / Speed', subtitle: 'Daftar paket kecepatan internet untuk OLT' },
  };

  return (
    <div className="olt-scope space-y-6 text-xs text-slate-800 dark:text-zinc-200">
      {/* View Header */}
      <div className="flex flex-col xl:flex-row xl:items-center justify-between gap-3">
        <div>
          <h2 className="text-xl font-bold tracking-tight text-slate-900 dark:text-white flex items-center gap-2">
            <span>{navTitle[activeNav].title}</span>
            <span
              title={syncStatus === 'synced' ? 'Tersinkron dengan server' : syncStatus === 'syncing' ? 'Menyimpan...' : 'Gagal sinkron'}
              className={`w-2 h-2 rounded-full ${syncStatus === 'synced' ? 'bg-emerald-500' : syncStatus === 'syncing' ? 'bg-amber-500 animate-pulse' : 'bg-rose-500'}`}
            />
          </h2>
          <p className="text-xs text-slate-500 dark:text-zinc-400 mt-0.5">{navTitle[activeNav].subtitle}</p>
        </div>

        {/* Sub-menu modul OLT */}
        <div className="flex flex-wrap items-center gap-1 p-1 bg-slate-100 dark:bg-zinc-900 border border-slate-200 dark:border-zinc-800 rounded-lg">
          {navItems.filter((item) => !item.settings || canEdit).map((item) => {
            const active = activeNav === item.id;
            return (
              <button
                key={item.id}
                onClick={() => setActiveNav(item.id)}
                className={`flex items-center gap-1.5 px-3 py-1.5 rounded-md text-xs font-medium transition-colors ${
                  active
                    ? 'bg-white dark:bg-zinc-800 text-sky-600 dark:text-sky-400 shadow-2xs'
                    : 'text-slate-600 dark:text-zinc-400 hover:text-slate-900 dark:hover:text-white'
                }`}
              >
                {item.icon}
                <span>{item.label}</span>
                {item.count !== undefined && (
                  <span className={`text-[10px] px-1.5 rounded-full font-mono ${active ? 'bg-sky-50 dark:bg-sky-950/60 text-sky-600 dark:text-sky-400' : 'bg-slate-200 dark:bg-zinc-800 text-slate-500 dark:text-zinc-400'}`}>
                    {item.count}
                  </span>
                )}
              </button>
            );
          })}
        </div>
      </div>

      {/* Loading Progress Indicator */}
      {isLoading && (
        <div className="h-1 w-full bg-sky-100/40 dark:bg-zinc-800 rounded-full overflow-hidden relative">
          <div className="h-full bg-gradient-to-r from-sky-500 via-indigo-500 to-sky-400 animate-progress-indeterminate" />
        </div>
      )}

      <div>
          {/* 1. GENERATOR & LIVE TERMINAL VIEW */}
          {/* Disembunyikan (bukan dilepas) agar input form & sesi Live Terminal tetap utuh saat pindah tab. */}
            <div className={`grid grid-cols-1 lg:grid-cols-12 gap-6 h-auto ${activeNav !== 'generator' ? 'hidden' : ''}`}>
              {/* Left Column: Configuration & Parameters */}
              <div className="lg:col-span-5 space-y-6 overflow-y-auto lg:custom-scrollbar pr-0 lg:pr-2">
                {/* Node OLT Selector */}
                <section className={`rounded-xl p-4 md:p-6 shadow-xs relative border transition-colors bg-white dark:bg-zinc-900 border-slate-200 dark:border-zinc-800 text-slate-800 dark:text-zinc-200 shadow-xs`}>
                  <div className="flex justify-between items-center mb-4">
                    <h3 className={`text-xs font-semibold flex items-center gap-1.5 text-slate-500 dark:text-zinc-400`}>
                      <Server className="w-3.5 h-3.5 text-sky-600 dark:text-sky-400" />
                      <span>Pilih Node OLT</span>
                    </h3>
                    <div className="flex items-center gap-2">
                      <button
                        onClick={() => setActiveNav('olt')}
                        className={`text-[10px] font-bold px-2 py-0.5 rounded border transition-all text-sky-700 dark:text-sky-400 bg-sky-50 dark:bg-sky-500/10 border-sky-200 dark:border-sky-500/20 hover:bg-sky-100 dark:hover:bg-sky-500/20`}
                        title="Buka Manajemen OLT"
                      >
                        + Kelola
                      </button>
                      {Object.keys(oltConfigs).length > 5 && (
                        <button onClick={() => setIsOLTExpanded(!isOLTExpanded)} className={`text-[10px] font-bold px-2 py-0.5 rounded border transition-all text-sky-700 dark:text-sky-400 bg-sky-50 dark:bg-sky-500/10 border-sky-200 dark:border-sky-500/20 hover:bg-sky-100 dark:hover:bg-sky-500/20`}>
                          {isOLTExpanded ? 'Show Less' : 'View All'}
                        </button>
                      )}
                    </div>
                  </div>
                  <div className={`flex flex-wrap gap-2 overflow-hidden transition-all duration-500 ease-in-out ${isOLTExpanded ? 'max-h-[1000px]' : 'max-h-[44px]'}`}>
                    {Object.keys(oltConfigs).length === 0 ? (
                      <div className="flex items-center justify-between w-full py-2">
                        <span className="text-[11px] text-slate-500 italic">Data OLT Kosong.</span>
                        <button onClick={() => setActiveNav('olt')} className="text-xs text-sky-500 font-bold hover:underline">Tambah OLT</button>
                      </div>
                    ) : (
                      Object.keys(oltConfigs).map(k => (
                        <button
                          key={k}
                          onClick={() => { setSelectedOLT(k); setSelectedSub(''); }}
                          className={`px-4 py-2 rounded-xl text-xs font-bold border transition-all ${
                            selectedOLT === k
                              ? 'bg-sky-600 text-white border-sky-500 shadow-2xs'
                              : 'bg-white dark:bg-zinc-800 text-slate-700 dark:text-zinc-300 border-slate-200 dark:border-zinc-700 hover:border-sky-400 dark:hover:border-sky-600'
                          }`}
                        >
                          {k}
                        </button>
                      ))
                    )}
                  </div>

                  {selectedOLT && oltConfigs[selectedOLT] && (
                    <div className={`pt-6 mt-6 border-t animate-in slide-in-from-top-2 duration-300 border-slate-200 dark:border-zinc-800`}>
                      <div className="flex justify-between items-center mb-3">
                        <div className="flex items-center gap-2">
                          <h3 className={`text-xs font-semibold flex items-center gap-1.5 text-slate-500 dark:text-zinc-400`}>
                            <FolderTree className="w-3.5 h-3.5 text-sky-600 dark:text-sky-400" />
                            <span>Pilih Area & VLAN</span>
                          </h3>
                          {Object.keys((oltConfigs[selectedOLT] as OLTConfig).subtabs || {}).length > 0 && (
                            <span className="text-[9px] px-1.5 py-0.5 rounded-full font-mono font-bold bg-sky-50 dark:bg-sky-500/10 text-sky-700 dark:text-sky-400 border border-sky-200 dark:border-sky-500/20">
                              {Object.keys((oltConfigs[selectedOLT] as OLTConfig).subtabs || {}).length} Area
                            </span>
                          )}
                        </div>
                        <div className="flex items-center gap-2">
                          <button
                            onClick={() => { setTargetNodeForSub(selectedOLT); setActiveNav('area'); }}
                            className={`text-[10px] font-bold px-2 py-0.5 rounded border transition-all text-sky-700 dark:text-sky-400 bg-sky-50 dark:bg-sky-500/10 border-sky-200 dark:border-sky-500/20 hover:bg-sky-100 dark:hover:bg-sky-500/20`}
                            title="Buka Manajemen Area"
                          >
                            + Area
                          </button>
                          <button
                            type="button"
                            onClick={() => setIsAreaExpanded(!isAreaExpanded)}
                            className={`text-[10px] font-bold px-2 py-0.5 rounded border transition-all flex items-center gap-1 ${
                              isAreaExpanded
                                ? 'bg-sky-600 text-white border-sky-500 shadow-2xs'
                                : 'text-sky-700 dark:text-sky-400 bg-sky-50 dark:bg-sky-500/10 border-sky-200 dark:border-sky-500/20 hover:bg-sky-100 dark:hover:bg-sky-500/20'
                            }`}
                            title={isAreaExpanded ? 'Tampilkan tampilan ringkas' : 'Tampilkan seluruh area'}
                          >
                            {isAreaExpanded ? 'Ringkas' : `View All (${Object.keys((oltConfigs[selectedOLT] as OLTConfig).subtabs || {}).length})`}
                          </button>
                        </div>
                      </div>

                      {/* Search box if view is expanded and there are areas */}
                      {isAreaExpanded && Object.keys((oltConfigs[selectedOLT] as OLTConfig).subtabs || {}).length > 2 && (
                        <div className="relative mb-2.5">
                          <Search className="w-3 h-3 absolute left-2.5 top-1/2 -translate-y-1/2 text-slate-500" />
                          <input
                            type="text"
                            placeholder="Cari nama area, VLAN ID, atau prefix..."
                            value={areaSearchQuery}
                            onChange={e => setAreaSearchQuery(e.target.value)}
                            className={`w-full pl-8 pr-7 py-1.5 rounded-lg text-xs outline-none border transition-colors bg-white dark:bg-zinc-800 border-slate-300 dark:border-zinc-700 text-slate-900 dark:text-white placeholder:text-slate-400 dark:placeholder:text-zinc-500 focus:ring-2 focus:ring-sky-500/20 focus:border-sky-500`}
                          />
                          {areaSearchQuery && (
                            <button onClick={() => setAreaSearchQuery('')} className="absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-500 dark:text-zinc-400 hover:text-white text-xs">✕</button>
                          )}
                        </div>
                      )}

                      <div className={`flex flex-wrap gap-2 transition-all duration-300 ease-in-out ${
                        isAreaExpanded ? 'max-h-[360px] overflow-y-auto custom-scrollbar p-0.5' : 'max-h-[44px] overflow-hidden'
                      }`}>
                        {Object.keys((oltConfigs[selectedOLT] as OLTConfig).subtabs || {}).length === 0 ? (
                          <div className="flex items-center justify-between w-full py-1">
                            <span className="text-[11px] text-slate-500 italic">Belum ada Area/VLAN untuk OLT ini.</span>
                            <button onClick={() => { setTargetNodeForSub(selectedOLT); setActiveNav('area'); }} className="text-xs text-sky-600 dark:text-sky-400 font-bold hover:underline">Tambah Area</button>
                          </div>
                        ) : (
                          (() => {
                            const subtabEntries = Object.entries((oltConfigs[selectedOLT] as OLTConfig).subtabs || {});
                            const filtered = (isAreaExpanded && areaSearchQuery.trim())
                              ? subtabEntries.filter(([s, cfg]) =>
                                  s.toLowerCase().includes(areaSearchQuery.toLowerCase()) ||
                                  String(cfg.vlan).includes(areaSearchQuery) ||
                                  (cfg.ppp_prefix && cfg.ppp_prefix.toLowerCase().includes(areaSearchQuery.toLowerCase()))
                                )
                              : subtabEntries;

                            if (filtered.length === 0) {
                              return <span className="text-[11px] text-slate-500 italic py-1">Tidak ada area yang cocok dengan pencarian "{areaSearchQuery}".</span>;
                            }

                            return filtered.map(([s, cfg]) => (
                              <button
                                key={s}
                                onClick={() => setSelectedSub(s)}
                                title={`Area: ${s} | VLAN: ${cfg.vlan} | Prefix: ${cfg.ppp_prefix || '-'} | Template: ${cfg.template || 'STANDAR'}`}
                                className={`px-3 py-1.5 rounded-lg text-[10px] font-bold border transition-all flex items-center gap-1.5 ${
                                  selectedSub === s
                                    ? 'bg-sky-600 text-white border-sky-500 shadow-2xs'
                                    : 'bg-white dark:bg-zinc-800 text-slate-700 dark:text-zinc-300 border-slate-200 dark:border-zinc-700 hover:border-sky-400 dark:hover:border-sky-600'
                                }`}
                              >
                                <span>{s}</span>
                                <span className={`text-[9px] px-1 py-0.2 rounded font-mono ${
                                  selectedSub === s ? 'bg-white/20 text-white' : 'bg-slate-100 dark:bg-zinc-700 text-slate-500 dark:text-zinc-400'
                                }`}>
                                  VLAN {cfg.vlan}
                                </span>
                              </button>
                            ));
                          })()
                        )}
                      </div>
                    </div>
                  )}
                </section>

                {/* Form Parameters */}
                <section className={`rounded-xl p-4 md:p-6 space-y-4 shadow-xs border transition-colors bg-white dark:bg-zinc-900 border-slate-200 dark:border-zinc-800 text-slate-800 dark:text-zinc-200 shadow-xs`}>
                  <div className="grid grid-cols-2 gap-2">
                    <div className={`border rounded p-2 flex flex-col bg-slate-50 dark:bg-zinc-950/50 border-slate-200 dark:border-zinc-800`}>
                      <span className="text-[10px] text-slate-500 dark:text-zinc-400 font-medium">Target IP</span>
                      <span className="text-[11px] font-mono text-sky-500 font-bold">{currentOltIP || '0.0.0.0'}</span>
                    </div>
                    <div className={`border rounded p-2 flex flex-col bg-slate-50 dark:bg-zinc-950/50 border-slate-200 dark:border-zinc-800`}>
                      <span className="text-[10px] text-slate-500 dark:text-zinc-400 font-medium">VLAN ID</span>
                      <span className="text-[11px] font-mono text-sky-600 dark:text-sky-400 font-bold">{currentCfg?.vlan || '----'}</span>
                    </div>
                  </div>

                  <div className="grid grid-cols-3 gap-3">
                    <div className="space-y-1">
                      <label className="text-xs font-semibold text-slate-700 dark:text-zinc-300">Slot</label>
                      <input
                        value={slot}
                        onChange={e => setSlot(e.target.value)}
                        className={`w-full rounded p-2 text-sm outline-none border transition-colors bg-white dark:bg-zinc-800 border-slate-300 dark:border-zinc-700 text-slate-900 dark:text-white placeholder:text-slate-400 dark:placeholder:text-zinc-500 focus:ring-2 focus:ring-sky-500/20 focus:border-sky-500`}
                      />
                    </div>
                    <div className="space-y-1">
                      <label className="text-xs font-semibold text-slate-700 dark:text-zinc-300">Port</label>
                      <input
                        value={port}
                        onChange={e => setPort(e.target.value)}
                        className={`w-full rounded p-2 text-sm outline-none border transition-colors bg-white dark:bg-zinc-800 border-slate-300 dark:border-zinc-700 text-slate-900 dark:text-white placeholder:text-slate-400 dark:placeholder:text-zinc-500 focus:ring-2 focus:ring-sky-500/20 focus:border-sky-500`}
                      />
                    </div>
                    <div className="space-y-1">
                      <label className="text-xs font-semibold text-slate-700 dark:text-zinc-300">ONU ID</label>
                      <input
                        value={onu}
                        onChange={e => setOnu(e.target.value)}
                        className={`w-full rounded p-2 text-sm outline-none border transition-colors bg-white dark:bg-zinc-800 border-slate-300 dark:border-zinc-700 text-slate-900 dark:text-white placeholder:text-slate-400 dark:placeholder:text-zinc-500 focus:ring-2 focus:ring-sky-500/20 focus:border-sky-500`}
                      />
                    </div>
                  </div>

                  <div className="space-y-1">
                    <label className="text-xs font-semibold text-slate-700 dark:text-zinc-300">Serial Number (SN)</label>
                    <input
                      value={sn}
                      onChange={e => setSn(e.target.value)}
                      className={`w-full rounded p-2 text-sm font-mono outline-none border transition-colors bg-white dark:bg-zinc-800 border-slate-300 dark:border-zinc-700 text-slate-900 dark:text-white placeholder:text-slate-400 dark:placeholder:text-zinc-500 focus:ring-2 focus:ring-sky-500/20 focus:border-sky-500`}
                      placeholder="ZTEGC..."
                    />
                  </div>

                  <div className="space-y-1">
                    <label className="text-xs font-semibold text-slate-700 dark:text-zinc-300">ODP / Label</label>
                    <input
                      value={odp}
                      onChange={e => setOdp(e.target.value)}
                      className={`w-full rounded p-2 text-sm outline-none border transition-colors bg-white dark:bg-zinc-800 border-slate-300 dark:border-zinc-700 text-slate-900 dark:text-white placeholder:text-slate-400 dark:placeholder:text-zinc-500 focus:ring-2 focus:ring-sky-500/20 focus:border-sky-500`}
                      placeholder="ODP-..."
                    />
                  </div>

                  <div className="space-y-1">
                    <label className="text-xs font-semibold text-slate-700 dark:text-zinc-300">PPPoE User</label>
                    <div className="flex gap-2">
                      <div className={`border rounded px-2.5 py-2 text-[11px] font-mono flex items-center min-w-[65px] bg-slate-100 dark:bg-zinc-950 border-slate-300 dark:border-zinc-700 text-slate-600 dark:text-zinc-400`}>
                        {currentCfg?.ppp_prefix || '...'}
                      </div>
                      <input
                        value={pppSuffix}
                        onChange={e => setPppSuffix(e.target.value)}
                        className={`flex-1 rounded p-2 text-sm outline-none border transition-colors bg-white dark:bg-zinc-800 border-slate-300 dark:border-zinc-700 text-slate-900 dark:text-white placeholder:text-slate-400 dark:placeholder:text-zinc-500 focus:ring-2 focus:ring-sky-500/20 focus:border-sky-500`}
                        placeholder="username"
                      />
                    </div>
                  </div>

                  <div className="space-y-1 relative" ref={dropdownRef}>
                    <div className="flex justify-between items-center">
                      <label className="text-xs font-semibold text-slate-700 dark:text-zinc-300">Profile / Speed</label>
                      <button
                        onClick={() => setActiveNav('speed')}
                        className="text-[9px] text-sky-500 hover:underline font-bold"
                      >
                        + Edit Profile
                      </button>
                    </div>
                    <div className="relative">
                      <input
                        value={profile}
                        onChange={e => {
                          setProfile(e.target.value);
                          setProfileSearchQuery(e.target.value);
                          setIsProfileDropdownOpen(true);
                        }}
                        onFocus={() => {
                          setProfileSearchQuery(profile);
                          setIsProfileDropdownOpen(true);
                        }}
                        onKeyDown={handleProfileKeyDown}
                        className={`w-full rounded p-2 pr-8 text-sm outline-none font-medium border transition-colors bg-white dark:bg-zinc-800 border-slate-300 dark:border-zinc-700 text-slate-900 dark:text-white placeholder:text-slate-400 dark:placeholder:text-zinc-500 focus:ring-2 focus:ring-sky-500/20 focus:border-sky-500`}
                        placeholder="Cari atau ketik Profile..."
                      />
                      <button
                        type="button"
                        onClick={() => {
                          setProfileSearchQuery('');
                          setIsProfileDropdownOpen(!isProfileDropdownOpen);
                        }}
                        className="absolute right-2 top-1/2 -translate-y-1/2 text-slate-500 dark:text-zinc-400 hover:text-sky-500"
                      >
                        <svg xmlns="http://www.w3.org/2000/svg" className={`h-4 w-4 transition-transform duration-200 ${isProfileDropdownOpen ? 'rotate-180' : ''}`} fill="none" viewBox="0 0 24 24" stroke="currentColor">
                          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 9l-7 7-7-7" />
                        </svg>
                      </button>
                    </div>

                    {isProfileDropdownOpen && (
                      <div ref={optionsContainerRef} className={`absolute z-50 w-full mt-1 border rounded-lg shadow-2xl max-h-48 overflow-y-auto custom-scrollbar bg-white dark:bg-zinc-900 border-slate-200 dark:border-zinc-700 text-slate-800 dark:text-zinc-200`}>
                        <div className={`p-2 border-b sticky top-0 bg-slate-50 dark:bg-zinc-900 border-slate-200 dark:border-zinc-800`}>
                          <input
                            type="text"
                            placeholder="Ketik untuk mencari..."
                            value={profileSearchQuery}
                            onChange={e => setProfileSearchQuery(e.target.value)}
                            onKeyDown={handleProfileKeyDown}
                            className={`w-full rounded p-1.5 text-xs outline-none border bg-white dark:bg-zinc-800 border-slate-300 dark:border-zinc-700 text-slate-900 dark:text-white placeholder:text-slate-400 dark:placeholder:text-zinc-500 focus:ring-2 focus:ring-sky-500/20 focus:border-sky-500`}
                            onClick={(e) => e.stopPropagation()}
                          />
                        </div>

                        <div className="py-1">
                          {(() => {
                            if (filteredProfiles.length === 0) {
                              return (
                                <div className="px-3 py-2 text-xs text-slate-500 italic">
                                  Tidak ada profile cocok. Coba simpan di menu Profile / Speed.
                                </div>
                              );
                            }
                            return filteredProfiles.map((p, idx) => (
                              <button
                                key={p}
                                type="button"
                                data-index={idx}
                                onClick={() => {
                                  setProfile(p);
                                  setIsProfileDropdownOpen(false);
                                }}
                                className={`w-full text-left px-3 py-2 text-xs transition-colors font-mono ${
                                  highlightedProfileIndex === idx
                                    ? 'bg-sky-600 text-white font-semibold'
                                    : profile === p
                                    ? 'bg-sky-500/20 text-sky-600 dark:text-sky-400 font-medium'
                                    : 'text-slate-700 dark:text-zinc-300 hover:bg-slate-100 dark:hover:bg-zinc-800'
                                }`}
                              >
                                {p}
                              </button>
                            ));
                          })()}
                        </div>
                      </div>
                    )}
                  </div>

                  <div className={`space-y-1 pt-2 border-t border-slate-200 dark:border-zinc-800`}>
                    <label className="text-xs font-semibold text-slate-700 dark:text-zinc-300 flex items-center gap-1.5">
                      <Lock className="w-3 h-3 text-sky-600 dark:text-sky-400" />
                      <span>Eth Port Lock (ONU)</span>
                    </label>
                    <div className="grid grid-cols-4 gap-2">
                      {[1, 2, 3, 4].map(n => (
                        <button
                          key={n}
                          onClick={() => setLocks(prev => ({ ...prev, [n]: !prev[n] }))}
                          className={`py-1.5 rounded-lg text-[10px] font-bold border transition-all flex items-center justify-center gap-1 ${
                            locks[n]
                              ? 'bg-rose-500/20 border-rose-500 text-rose-500 '
                              : 'bg-emerald-500/20 border-emerald-500 text-emerald-500 '
                          }`}
                        >
                          {locks[n] ? <Lock className="w-3 h-3" /> : <Unlock className="w-3 h-3" />}
                          <span>{locks[n] ? `Eth${n} LOCK` : `Eth${n} OPEN`}</span>
                        </button>
                      ))}
                    </div>
                  </div>
                </section>
              </div>

              {/* Right Column: Script Preview & Live Terminal */}
              <div className="lg:col-span-7 flex flex-col min-h-[920px] lg:min-h-[980px]">
                <section className={`border rounded-xl flex flex-col h-full overflow-hidden relative transition-colors bg-white dark:bg-zinc-900 border-slate-200 dark:border-zinc-800 shadow-xs`}>
                  <div className={`flex border-b shrink-0 bg-slate-50 dark:bg-zinc-900/80 border-slate-200 dark:border-zinc-800`}>
                    <button
                      onClick={() => setActiveRightTab('script')}
                      className={`flex-1 py-3 text-xs font-semibold transition-all flex items-center justify-center gap-2 ${
                        activeRightTab === 'script'
                          ? 'text-sky-600 dark:text-sky-400 border-b-2 border-sky-500 bg-white dark:bg-zinc-900'
                          : 'text-slate-500 dark:text-zinc-400 hover:text-slate-800 dark:hover:text-white'
                      }`}
                    >
                      <FileCode2 className="w-3.5 h-3.5" />
                      <span>Script Preview</span>
                    </button>
                    <button
                      onClick={() => setActiveRightTab('telnet')}
                      className={`flex-1 py-3 text-xs font-semibold transition-all flex items-center justify-center gap-2 ${
                        activeRightTab === 'telnet'
                          ? 'text-sky-600 dark:text-sky-400 border-b-2 border-sky-500 bg-white dark:bg-zinc-900'
                          : 'text-slate-500 dark:text-zinc-400 hover:text-slate-800 dark:hover:text-white'
                      }`}
                    >
                      <Terminal className="w-3.5 h-3.5" />
                      <span>Live Terminal</span>
                    </button>
                  </div>

                  {/* SCRIPT PREVIEW PANEL */}
                  <div className={`flex-1 flex flex-col p-4 md:p-6 overflow-hidden ${activeRightTab !== 'script' ? 'hidden' : ''} bg-white dark:bg-zinc-900`}>
                    <div className="flex justify-between items-center mb-4">
                      <span className="text-[10px] font-mono text-slate-500 font-bold flex items-center gap-1.5">
                        <FileCode2 className="w-3 h-3 text-sky-600 dark:text-sky-400" />
                        Script Output GPON
                      </span>
                      <div className="flex gap-2">
                        <button
                          onClick={openWebOLT}
                          className={`px-4 py-2 border rounded-lg text-[11px] font-semibold transition-all flex items-center gap-1.5 bg-white dark:bg-zinc-800 border-slate-300 dark:border-zinc-700 text-slate-700 dark:text-zinc-300 hover:bg-slate-100 dark:hover:bg-zinc-700`}
                        >
                          <ExternalLink className="w-3 h-3" />
                          <span>Web OLT</span>
                        </button>
                        <button
                          onClick={() => copyToClipboard(generatedScript)}
                          className={`px-4 md:px-6 py-2 rounded-lg text-[11px] font-semibold text-white transition-all flex items-center gap-1.5 ${
                            copySuccess ? 'bg-emerald-600 shadow-2xs' : 'bg-sky-600 shadow-2xs'
                          }`}
                        >
                          {copySuccess ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
                          <span>{copySuccess ? 'Berhasil disalin' : 'Salin Script'}</span>
                        </button>
                      </div>
                    </div>
                    <pre className={`flex-1 overflow-auto text-[13px] font-mono p-4 rounded-xl border whitespace-pre-wrap custom-scrollbar bg-zinc-950 text-sky-200 border-slate-200 dark:border-zinc-800`}>
                      {generatedScript}
                    </pre>
                  </div>

                  {/* LIVE TERMINAL PANEL */}
                  <div className={`olt-terminal flex-1 flex flex-col bg-[#050505] overflow-hidden relative ${activeRightTab !== 'telnet' ? 'hidden' : ''}`}>
                    {/* Top Terminal Status & Control Bar */}
                    <div className="p-2.5 sm:p-3 border-b border-zinc-800 bg-zinc-950 z-10 shrink-0 flex flex-wrap items-center justify-between gap-2.5">
                      <div className="flex items-center gap-2 overflow-hidden">
                        <div className={`shrink-0 w-2.5 h-2.5 rounded-full ${
                          isTelnetConnected
                            ? 'bg-emerald-500 '
                            : isTelnetConnecting
                            ? 'bg-amber-500 animate-pulse'
                            : 'bg-red-500'
                        }`}></div>
                        <div className="flex items-center gap-1.5 truncate">
                          <span className="text-[11px] font-semibold text-emerald-400 truncate">
                            {isTelnetConnected
                              ? `OLT: ${selectedOLT || currentOltIP || '10.123.123.15'}`
                              : isTelnetConnecting
                              ? 'Menyambungkan ke OLT...'
                              : 'Terminal OLT offline'}
                          </span>
                          <span className="text-[10px] px-1.5 py-0.5 rounded-md font-semibold bg-zinc-800 text-zinc-300 border border-zinc-700">
                            {terminalProtocol.toUpperCase()} (PORT {terminalPort})
                          </span>
                          <span className={`text-[10px] px-1.5 py-0.5 rounded-md font-semibold flex items-center gap-1 ${
                            isTelnetConnected
                              ? 'bg-emerald-950/70 text-emerald-400 border border-emerald-800/60'
                              : 'bg-sky-950/70 text-sky-400 border border-sky-800/60'
                          }`}>
                            <Server className="w-2.5 h-2.5" />
                            <span>Direct</span>
                          </span>
                          <span
                            title="Setiap sesi terminal (siapa, OLT, waktu & seluruh isi layar) direkam. Lihat di tab Terminal Telnet > Log Sesi."
                            className="text-[10px] px-1.5 py-0.5 rounded-md font-semibold bg-rose-950/60 text-rose-300 border border-rose-900/60"
                          >
                            ● Direkam
                          </span>
                        </div>
                      </div>

                      <div className="flex flex-wrap items-center gap-2 shrink-0">
                        {/* Settings Button (Port, Protocol, Kredensial) */}
                        <button
                          type="button"
                          onClick={() => setShowTerminalSettings(!showTerminalSettings)}
                          className={`px-2 py-1 border rounded-md text-[10px] font-semibold transition-all flex items-center gap-1 ${
                            showTerminalSettings
                              ? 'bg-zinc-700 border-sky-500 text-sky-300'
                              : 'bg-zinc-800 border-zinc-700 text-zinc-300 hover:bg-zinc-700'
                          }`}
                          title="Pengaturan Port & Kredensial Real OLT"
                        >
                          <Settings2 className="w-3 h-3" />
                          <span>Opsi OLT</span>
                        </button>

                        {/* Ping / Cek Real OLT */}
                        <button
                          type="button"
                          onClick={testConnection}
                          disabled={isTestingPing}
                          className="px-2 py-1 bg-zinc-800 border border-zinc-700 text-sky-400 rounded-md text-[10px] font-semibold hover:bg-zinc-700 disabled:opacity-50 flex items-center gap-1"
                          title="Cek apakah IP Real OLT dapat dijangkau dari server"
                        >
                          <Radio className="w-3 h-3" />
                          <span>{isTestingPing ? 'Cek...' : 'Ping'}</span>
                        </button>

                        {/* Clear Terminal */}
                        <button
                          type="button"
                          onClick={clearTerminal}
                          className="px-2 py-1 bg-zinc-800 border border-zinc-700 text-zinc-400 rounded-md text-[10px] font-semibold hover:bg-zinc-700 hover:text-white flex items-center gap-1"
                          title="Bersihkan layar terminal"
                        >
                          <Trash2 className="w-3 h-3" />
                          <span>Clear</span>
                        </button>

                        {/* Salin teks terseleksi */}
                        <button
                          type="button"
                          onClick={copyTerminalText}
                          className="px-2 py-1 bg-zinc-800 border border-zinc-700 text-zinc-400 rounded-md text-[10px] font-semibold hover:bg-zinc-700 hover:text-white flex items-center gap-1"
                          title="Salin teks yang diblok di terminal"
                        >
                          <Copy className="w-3 h-3" />
                          <span>Salin</span>
                        </button>

                        {/* Auto Login */}
                        <button
                          type="button"
                          onClick={loginOLTAuto}
                          disabled={!isTelnetConnected}
                          title="Kirim username & password otomatis ke Real OLT"
                          className="px-2.5 py-1 bg-zinc-800 border border-zinc-700 text-amber-400 rounded-md text-[10px] font-semibold hover:bg-zinc-700 disabled:opacity-30 flex items-center gap-1"
                        >
                          <KeyRound className="w-3 h-3" />
                          <span>Login</span>
                        </button>

                        {/* Connect / Disconnect Buttons */}
                        {!isTelnetConnected ? (
                          <button
                            type="button"
                            onClick={() => connectTerminal()}
                            disabled={isTelnetConnecting}
                            className="px-3.5 py-1 bg-emerald-600 text-white rounded-md text-[10px] font-semibold disabled:opacity-50 hover:bg-emerald-500 transition-all  flex items-center gap-1"
                          >
                            <PlugZap className="w-3 h-3" />
                            <span>{isTelnetConnecting ? 'Connecting...' : 'Connect'}</span>
                          </button>
                        ) : (
                          <div className="flex gap-1.5">
                            <button
                              type="button"
                              onClick={disconnectTerminal}
                              className="px-3 py-1 bg-rose-600 text-white rounded-md text-[10px] font-semibold hover:bg-rose-500 transition-all flex items-center gap-1"
                            >
                              <Unplug className="w-3 h-3" />
                              <span>Disconnect</span>
                            </button>
                            <button
                              type="button"
                              onClick={() => setShowPasteConfirm(true)}
                              className="px-3 py-1 bg-sky-600 text-white rounded-md text-[10px] font-semibold hover:bg-sky-500 transition-all  flex items-center gap-1"
                            >
                              <FileCode2 className="w-3 h-3" />
                              <span>Kirim Script</span>
                            </button>
                          </div>
                        )}
                      </div>
                    </div>

                    {/* Secondary Collapsible Terminal Settings Bar */}
                    {showTerminalSettings && (
                      <div className="p-2.5 bg-zinc-900 border-b border-zinc-800 text-xs flex flex-wrap items-center gap-3 animate-in slide-in-from-top-2 duration-150">
                        <div className="flex items-center gap-1.5">
                          <label className="text-[10px] text-zinc-400 font-semibold">Protokol:</label>
                          <select
                            value={terminalProtocol}
                            onChange={(e) => {
                              const proto = e.target.value as 'telnet' | 'ssh';
                              setTerminalProtocol(proto);
                              setTerminalPort(proto === 'ssh' ? '22' : '23');
                            }}
                            className="bg-zinc-900 border border-zinc-700 rounded px-2 py-0.5 text-xs text-white outline-none"
                          >
                            <option value="telnet">Telnet (23)</option>
                            <option value="ssh">SSH (22)</option>
                          </select>
                        </div>

                        <div className="flex items-center gap-1.5">
                          <label className="text-[10px] text-zinc-400 font-semibold">Port:</label>
                          <input
                            type="text"
                            value={terminalPort}
                            onChange={(e) => setTerminalPort(e.target.value)}
                            placeholder="23"
                            className="w-14 bg-zinc-900 border border-zinc-700 rounded px-2 py-0.5 text-xs text-white font-mono outline-none"
                          />
                        </div>

                        <div className="flex items-center gap-1.5">
                          <label className="text-[10px] text-zinc-400 font-semibold">CLI User:</label>
                          <input
                            type="text"
                            value={terminalUser}
                            onChange={(e) => setTerminalUser(e.target.value)}
                            placeholder={oltConfigs[selectedOLT]?.username || 'tersimpan'}
                            className="w-24 bg-zinc-900 border border-zinc-700 rounded px-2 py-0.5 text-xs text-white outline-none"
                          />
                        </div>

                        <div className="flex items-center gap-1.5">
                          <label className="text-[10px] text-zinc-400 font-semibold">CLI Pass:</label>
                          <input
                            type="password"
                            value={terminalPass}
                            onChange={(e) => setTerminalPass(e.target.value)}
                            placeholder={oltConfigs[selectedOLT]?.hasPassword ? 'tersimpan' : '••••••'}
                            className="w-24 bg-zinc-900 border border-zinc-700 rounded px-2 py-0.5 text-xs text-white outline-none"
                          />
                        </div>

                        <div className="flex items-center gap-1.5 ml-auto">
                          <span className="text-[10px] text-zinc-400 font-semibold">Font: {terminalFontSize}px</span>
                          <input
                            type="range"
                            min="8"
                            max="20"
                            value={terminalFontSize}
                            onChange={(e) => setTerminalFontSize(parseInt(e.target.value))}
                            className="w-16 h-1 bg-zinc-800 rounded-lg appearance-none cursor-pointer accent-emerald-500"
                          />
                        </div>
                      </div>
                    )}

                    {/* Terminal Display and Controls Container */}
                    <div className="flex-1 overflow-y-auto custom-scrollbar bg-[#050505] flex flex-col">
                      {/* The terminal wrapper - guaranteed minimum 45 rows layout, never covered */}
                      <div
                        ref={terminalContainerRef}
                        className="w-full shrink-0 min-h-[730px] p-2 bg-[#050505]"
                        style={{ minHeight: '730px' }}
                      />

                      {/* QUICK COMMANDS UNDER TERMINAL (PLACED STRICTLY BELOW TERMINAL - NEVER COVERS TERMINAL) */}
                      <div className="bg-zinc-950 border-t border-zinc-800 shrink-0 flex flex-col mt-auto">
                        <div className="flex flex-wrap items-center justify-between px-3.5 py-2 bg-zinc-900 border-b border-zinc-800/80 gap-2">
                          <div className="flex items-center gap-1.5 overflow-x-auto scrollbar-none max-w-full">
                            <span className="text-[10px] text-zinc-500 font-semibold mr-1 shrink-0 flex items-center gap-1.5">
                              <Command className="w-3.5 h-3.5 text-emerald-400" />
                              <span>Shortcut:</span>
                            </span>
                            {shortcutCategories.map(cat => (
                              <button
                                key={cat}
                                type="button"
                                onClick={() => setActiveShortcutCategoryTab(cat)}
                                className={`px-2.5 py-0.5 rounded-md text-[10px] font-semibold transition-all whitespace-nowrap ${
                                  activeShortcutCategoryTab === cat
                                    ? 'bg-emerald-500/20 text-emerald-400 border border-emerald-500/40 '
                                    : 'text-zinc-400 hover:text-zinc-200 border border-zinc-800 hover:bg-zinc-800/60'
                                }`}
                              >
                                {cat}
                              </button>
                            ))}
                          </div>
                          <div className="flex items-center gap-2 shrink-0">
                            <button
                              onClick={() => setActiveNav('shortcut')}
                              className="text-[10px] text-sky-400 hover:underline font-semibold"
                            >
                              + Kelola
                            </button>
                            {Object.keys(terminalShortcuts).length > 0 && (
                              <button
                                onClick={() => setIsShortcutsExpanded(!isShortcutsExpanded)}
                                className={`text-[10px] font-semibold px-2.5 py-1 rounded-md border transition-all flex items-center gap-1.5 ${
                                  isShortcutsExpanded
                                    ? 'bg-emerald-500/20 text-emerald-400 border-emerald-500/40'
                                    : 'bg-zinc-800 text-zinc-300 border-zinc-700 hover:bg-zinc-700 hover:text-white'
                                }`}
                                title={isShortcutsExpanded ? "Kecilkan daftar shortcut" : "Buka seluruh shortcut di bawah terminal"}
                              >
                                <span>{isShortcutsExpanded ? 'Sembunyikan' : 'Lihat semua shortcut'}</span>
                              </button>
                            )}
                          </div>
                        </div>

                        {/* Mode Normal: Baris horizontal kompak */}
                        {!isShortcutsExpanded ? (
                          <div className="overflow-x-auto p-2 scrollbar-none flex items-center gap-1.5 bg-zinc-950">
                            {(() => {
                              const filtered = Object.entries(terminalShortcuts).filter(([_, s]) => {
                                const cat = typeof s === 'object' && s !== null ? (s as any).category : 'ZTE C320';
                                return cat === activeShortcutCategoryTab;
                              });

                              if (filtered.length === 0) {
                                return <span className="text-[11px] text-zinc-500 italic px-2 py-0.5">Belum ada perintah dalam kategori ini.</span>;
                              }

                              return filtered.map(([name, s]) => {
                                const script = typeof s === 'object' && s !== null ? (s as any).body : s;
                                return (
                                  <button
                                    key={name}
                                    onClick={() => isTelnetConnected && sendCommandToTerminal(script)}
                                    disabled={!isTelnetConnected}
                                    title={script}
                                    className={`px-2.5 py-1 bg-zinc-800/80 border border-zinc-700/70 rounded-md text-[11px] font-sans font-semibold transition-all whitespace-nowrap shrink-0 ${
                                      isTelnetConnected
                                        ? 'text-zinc-200 hover:text-emerald-400 hover:border-emerald-500 hover:bg-zinc-800 shadow-sm cursor-pointer'
                                        : 'text-zinc-600 opacity-40 cursor-not-allowed'
                                    }`}
                                  >
                                    {name}
                                  </button>
                                );
                              });
                            })()}
                          </div>
                        ) : (
                          /* Mode Extend: Tetap tombol-tombol kecil (tanpa detail) yang membungkus banyak baris di bawah terminal */
                          <div className="p-2.5 bg-zinc-950 border-t border-zinc-800/80 max-h-48 overflow-y-auto custom-scrollbar flex flex-wrap gap-1.5 content-start animate-in fade-in duration-150">
                            {(() => {
                              const filtered = Object.entries(terminalShortcuts).filter(([_, s]) => {
                                const cat = typeof s === 'object' && s !== null ? (s as any).category : 'ZTE C320';
                                return cat === activeShortcutCategoryTab;
                              });

                              if (filtered.length === 0) {
                                return <span className="text-[11px] text-zinc-500 italic px-2 py-1">Belum ada perintah dalam kategori ini.</span>;
                              }

                              return filtered.map(([name, s]) => {
                                const script = typeof s === 'object' && s !== null ? (s as any).body : s;
                                return (
                                  <button
                                    key={name}
                                    onClick={() => isTelnetConnected && sendCommandToTerminal(script)}
                                    disabled={!isTelnetConnected}
                                    title={script}
                                    className={`px-2.5 py-1 bg-zinc-800/80 border border-zinc-700/70 rounded-md text-[11px] font-sans font-semibold transition-all whitespace-nowrap ${
                                      isTelnetConnected
                                        ? 'text-zinc-200 hover:text-emerald-400 hover:border-emerald-500 hover:bg-zinc-800 shadow-sm cursor-pointer'
                                        : 'text-zinc-600 opacity-40 cursor-not-allowed'
                                    }`}
                                  >
                                    {name}
                                  </button>
                                );
                              });
                            })()}
                          </div>
                        )}
                      </div>
                    </div>
                  </div>
                </section>
              </div>
            </div>

          {/* 1b. TERMINAL TELNET INTERAKTIF (selalu ter-mount; sesi tetap hidup saat pindah tab/menu) */}
          <div className={activeNav !== 'terminal' ? 'hidden' : ''}>
            <OltTelnetTerminal active={activeNav === 'terminal'} oltConfigs={oltConfigs} />
          </div>

          {/* 2. MANAJEMEN OLT VIEW */}
          {activeNav === 'olt' && (
            <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 animate-in fade-in duration-200">
              {/* Form Tambah OLT */}
              <div className="lg:col-span-5">
                <div className={`p-6 rounded-xl border space-y-4 bg-white dark:bg-zinc-900 border-slate-200 dark:border-zinc-800 text-slate-800 dark:text-zinc-200 shadow-xs`}>
                  <div className="border-b pb-3 flex justify-between items-center border-slate-200 dark:border-zinc-800">
                    <h3 className="text-sm font-semibold text-slate-900 dark:text-white flex items-center gap-2">
                      <Server className="w-4 h-4" />
                      <span>Tambah Node OLT Baru</span>
                    </h3>
                  </div>
                  <div className="space-y-3">
                    <div>
                      <label className="block text-xs font-semibold text-slate-700 dark:text-zinc-300 mb-1">Nama OLT</label>
                      <input
                        placeholder="e.g. OLT-PUSAT-01"
                        value={newNodeName}
                        onChange={e => setNewNodeName(e.target.value)}
                        className={`w-full px-3 py-2 rounded-lg text-xs outline-none border transition-colors bg-white dark:bg-zinc-800 border-slate-300 dark:border-zinc-700 text-slate-900 dark:text-white placeholder:text-slate-400 dark:placeholder:text-zinc-500 focus:ring-2 focus:ring-sky-500/20 focus:border-sky-500`}
                      />
                    </div>
                    <div>
                      <label className="block text-xs font-semibold text-slate-700 dark:text-zinc-300 mb-1">IP Address</label>
                      <input
                        placeholder="e.g. 192.168.10.1"
                        value={newNodeIP}
                        onChange={e => setNewNodeIP(e.target.value)}
                        className={`w-full px-3 py-2 rounded-lg text-xs font-mono outline-none border transition-colors bg-white dark:bg-zinc-800 border-slate-300 dark:border-zinc-700 text-slate-900 dark:text-white placeholder:text-slate-400 dark:placeholder:text-zinc-500 focus:ring-2 focus:ring-sky-500/20 focus:border-sky-500`}
                      />
                    </div>
                    <div className="grid grid-cols-2 gap-3">
                      <div>
                        <label className="block text-xs font-semibold text-slate-700 dark:text-zinc-300 mb-1">CLI Username</label>
                        <input
                          placeholder="admin"
                          value={newNodeUser}
                          onChange={e => setNewNodeUser(e.target.value)}
                          className={`w-full px-3 py-2 rounded-lg text-xs outline-none border transition-colors bg-white dark:bg-zinc-800 border-slate-300 dark:border-zinc-700 text-slate-900 dark:text-white placeholder:text-slate-400 dark:placeholder:text-zinc-500 focus:ring-2 focus:ring-sky-500/20 focus:border-sky-500`}
                        />
                      </div>
                      <div>
                        <label className="block text-xs font-semibold text-slate-700 dark:text-zinc-300 mb-1">CLI Password</label>
                        <input
                          type="password"
                          placeholder="••••••••"
                          value={newNodePass}
                          onChange={e => setNewNodePass(e.target.value)}
                          className={`w-full px-3 py-2 rounded-lg text-xs outline-none border transition-colors bg-white dark:bg-zinc-800 border-slate-300 dark:border-zinc-700 text-slate-900 dark:text-white placeholder:text-slate-400 dark:placeholder:text-zinc-500 focus:ring-2 focus:ring-sky-500/20 focus:border-sky-500`}
                        />
                      </div>
                    </div>
                    <button
                      onClick={addNode}
                      className="w-full mt-2 py-2.5 bg-sky-600 hover:bg-sky-500 text-white font-semibold rounded-lg text-xs shadow-2xs transition-all"
                    >
                      Simpan Node OLT
                    </button>
                  </div>
                </div>
              </div>

              {/* Daftar OLT */}
              <div className="lg:col-span-7">
                <div className={`p-6 rounded-xl border space-y-4 bg-white dark:bg-zinc-900 border-slate-200 dark:border-zinc-800 text-slate-800 dark:text-zinc-200 shadow-xs`}>
                  <div className="border-b pb-3 flex justify-between items-center border-slate-200 dark:border-zinc-800">
                    <h3 className="text-sm font-semibold text-slate-900 dark:text-white">
                      Daftar Node OLT Terdaftar ({Object.keys(oltConfigs).length})
                    </h3>
                    <button
                      type="button"
                      onClick={() => seedDatabaseManual()}
                      className="px-3 py-1.5 rounded-lg text-xs font-bold transition-all bg-white dark:bg-zinc-800 text-slate-700 dark:text-zinc-300 hover:bg-slate-100 dark:hover:bg-zinc-700 border border-slate-300 dark:border-zinc-700 flex items-center gap-1.5 shadow-sm"
                      title="Isi ulang / pulihkan seluruh data bawaan ke database MySQL & Server"
                    >
                      <RotateCw className="w-3.5 h-3.5" />
                      <span>Muat Data Bawaan</span>
                    </button>
                  </div>

                  <div className="space-y-2.5 max-h-[600px] overflow-y-auto custom-scrollbar pr-1">
                    {Object.keys(oltConfigs).length === 0 ? (
                      <div className="text-center py-8 px-4 rounded-xl border border-dashed border-slate-300 dark:border-zinc-700 space-y-3">
                        <p className="text-sm font-bold text-slate-700 dark:text-zinc-300">Database OLT Saat Ini Belum Memiliki Data</p>
                        <p className="text-xs text-slate-500 dark:text-zinc-400 max-w-md mx-auto">
                          Anda dapat mengisi database secara otomatis dengan konfigurasi lengkap OLT Whusnet, Area & VLAN, Template, dan Shortcut CLI bawaan.
                        </p>
                        <button
                          type="button"
                          onClick={() => seedDatabaseManual()}
                          className="px-4 py-2 bg-sky-600 hover:bg-sky-500 text-white font-semibold rounded-lg text-xs shadow-2xs transition-all inline-flex items-center gap-2"
                        >
                          <RotateCw className="w-3.5 h-3.5" />
                          <span>Muat Seluruh Data Bawaan Sekarang</span>
                        </button>
                      </div>
                    ) : (
                      (Object.entries(oltConfigs) as [string, OLTConfig][]).map(([k, cfg]) => {
                        const isSelected = selectedOLT === k;
                        const subCount = Object.keys(cfg.subtabs || {}).length;
                        return (
                          <div
                            key={k}
                            className={`p-4 rounded-xl border flex flex-col sm:flex-row sm:items-center justify-between gap-3 transition-all ${
                              isSelected
                                ? 'border-sky-500/60 bg-sky-500/10'
                                : 'bg-slate-50 dark:bg-zinc-950/50 border-slate-200 dark:border-zinc-800'
                            }`}
                          >
                            <div>
                              <div className="flex items-center gap-2">
                                <span className="font-bold text-sm text-sky-600 dark:text-sky-400">{k}</span>
                                {isSelected && (
                                  <span className="text-[9px] px-2 py-0.5 rounded bg-sky-600 text-white font-semibold">
                                    Sedang Dipilih
                                  </span>
                                )}
                              </div>
                              <div className="text-xs text-slate-500 dark:text-zinc-400 font-mono mt-1 flex flex-wrap items-center gap-3">
                                <span>Code/IP: <strong className="text-slate-800 dark:text-zinc-200">{cfg.code}</strong></span>
                                <span>User: <strong className="text-slate-800 dark:text-zinc-200">{cfg.username || '-'}</strong></span>
                                <span>Area: <strong className="text-sky-600 dark:text-sky-400">{subCount} area</strong></span>
                              </div>
                            </div>
                            <div className="flex items-center gap-2 shrink-0">
                              <button
                                onClick={() => { setSelectedOLT(k); setSelectedSub(''); setActiveNav('generator'); }}
                                className="px-3 py-1.5 rounded-lg bg-sky-600 hover:bg-sky-500 text-white font-semibold text-xs"
                              >
                                Pilih di Generator
                              </button>
                              <button
                                onClick={() => deleteNode(k)}
                                className="px-3 py-1.5 rounded-lg bg-rose-50 dark:bg-rose-950/40 text-rose-700 dark:text-rose-400 hover:bg-rose-100 dark:hover:bg-rose-900/40 border border-rose-200 dark:border-rose-800 font-bold text-xs transition-all"
                              >
                                Hapus
                              </button>
                            </div>
                          </div>
                        );
                      })
                    )}
                  </div>
                </div>
              </div>
            </div>
          )}

          {/* 3. MANAJEMEN AREA & VLAN VIEW */}
          {activeNav === 'area' && (
            <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 animate-in fade-in duration-200">
              {/* Form Tambah Area */}
              <div className="lg:col-span-5">
                <div className={`p-6 rounded-xl border space-y-4 bg-white dark:bg-zinc-900 border-slate-200 dark:border-zinc-800 text-slate-800 dark:text-zinc-200 shadow-xs`}>
                  <div className="border-b pb-3 flex justify-between items-center border-slate-200 dark:border-zinc-800">
                    <h3 className="text-sm font-semibold text-slate-900 dark:text-white flex items-center gap-2">
                      <FolderTree className="w-4 h-4" />
                      <span>Tambah Area & Sub-Tab Baru</span>
                    </h3>
                  </div>

                  <div className="space-y-3">
                    <div>
                      <label className="block text-xs font-semibold text-slate-700 dark:text-zinc-300 mb-1">Target Node OLT</label>
                      <select
                        value={targetNodeForSub}
                        onChange={e => setTargetNodeForSub(e.target.value)}
                        className={`w-full px-3 py-2 rounded-lg text-xs outline-none border transition-colors bg-white dark:bg-zinc-800 border-slate-300 dark:border-zinc-700 text-slate-900 dark:text-white placeholder:text-slate-400 dark:placeholder:text-zinc-500 focus:ring-2 focus:ring-sky-500/20 focus:border-sky-500`}
                      >
                        <option value="">-- Pilih Node OLT --</option>
                        {Object.keys(oltConfigs).map(k => <option key={k} value={k}>{k}</option>)}
                      </select>
                    </div>

                    <div>
                      <label className="block text-xs font-semibold text-slate-700 dark:text-zinc-300 mb-1">Nama Area / Sub-Tab</label>
                      <input
                        placeholder="e.g. AREA-CLUSTER-01"
                        value={newSubName}
                        onChange={e => setNewSubName(e.target.value)}
                        className={`w-full px-3 py-2 rounded-lg text-xs outline-none border transition-colors bg-white dark:bg-zinc-800 border-slate-300 dark:border-zinc-700 text-slate-900 dark:text-white placeholder:text-slate-400 dark:placeholder:text-zinc-500 focus:ring-2 focus:ring-sky-500/20 focus:border-sky-500`}
                      />
                    </div>

                    <div className="grid grid-cols-2 gap-3">
                      <div>
                        <label className="block text-xs font-semibold text-slate-700 dark:text-zinc-300 mb-1">VLAN ID</label>
                        <input
                          type="number"
                          placeholder="e.g. 100"
                          value={newSubVlan}
                          onChange={e => setNewSubVlan(e.target.value)}
                          className={`w-full px-3 py-2 rounded-lg text-xs font-mono outline-none border transition-colors bg-white dark:bg-zinc-800 border-slate-300 dark:border-zinc-700 text-slate-900 dark:text-white placeholder:text-slate-400 dark:placeholder:text-zinc-500 focus:ring-2 focus:ring-sky-500/20 focus:border-sky-500`}
                        />
                      </div>
                      <div>
                        <label className="block text-xs font-semibold text-slate-700 dark:text-zinc-300 mb-1">VLAN Profile</label>
                        <input
                          placeholder="e.g. UP-100"
                          value={newSubProfile}
                          onChange={e => setNewSubProfile(e.target.value)}
                          className={`w-full px-3 py-2 rounded-lg text-xs outline-none border transition-colors bg-white dark:bg-zinc-800 border-slate-300 dark:border-zinc-700 text-slate-900 dark:text-white placeholder:text-slate-400 dark:placeholder:text-zinc-500 focus:ring-2 focus:ring-sky-500/20 focus:border-sky-500`}
                        />
                      </div>
                    </div>

                    <div className="grid grid-cols-2 gap-3">
                      <div>
                        <label className="block text-xs font-semibold text-slate-700 dark:text-zinc-300 mb-1">PPP Prefix</label>
                        <input
                          placeholder="e.g. whus-"
                          value={newSubPrefix}
                          onChange={e => setNewSubPrefix(e.target.value)}
                          className={`w-full px-3 py-2 rounded-lg text-xs font-mono outline-none border transition-colors bg-white dark:bg-zinc-800 border-slate-300 dark:border-zinc-700 text-slate-900 dark:text-white placeholder:text-slate-400 dark:placeholder:text-zinc-500 focus:ring-2 focus:ring-sky-500/20 focus:border-sky-500`}
                        />
                      </div>
                      <div>
                        <label className="block text-xs font-semibold text-slate-700 dark:text-zinc-300 mb-1">Template Script</label>
                        <select
                          value={newSubTemplate}
                          onChange={e => setNewSubTemplate(e.target.value)}
                          className={`w-full px-3 py-2 rounded-lg text-xs outline-none border transition-colors bg-white dark:bg-zinc-800 border-slate-300 dark:border-zinc-700 text-slate-900 dark:text-white placeholder:text-slate-400 dark:placeholder:text-zinc-500 focus:ring-2 focus:ring-sky-500/20 focus:border-sky-500`}
                        >
                          <option value="">Pilih Template...</option>
                          {Object.keys(templates).map(k => <option key={k} value={k}>{k}</option>)}
                        </select>
                      </div>
                    </div>

                    <button
                      onClick={addSubArea}
                      className="w-full mt-2 py-2.5 bg-sky-600 hover:bg-sky-500 text-white font-semibold rounded-lg text-xs shadow-2xs transition-all"
                    >
                      Simpan Area & VLAN
                    </button>
                  </div>
                </div>
              </div>

              {/* Daftar Area */}
              <div className="lg:col-span-7">
                <div className={`p-6 rounded-xl border space-y-4 bg-white dark:bg-zinc-900 border-slate-200 dark:border-zinc-800 text-slate-800 dark:text-zinc-200 shadow-xs`}>
                  <div className="border-b pb-3 flex justify-between items-center border-slate-200 dark:border-zinc-800">
                    <h3 className="text-sm font-semibold text-slate-900 dark:text-white">
                      Daftar Pemetaan Area & VLAN
                    </h3>
                  </div>

                  <div className="space-y-2.5 max-h-[600px] overflow-y-auto custom-scrollbar pr-1">
                    {(() => {
                      const allSubs = (Object.entries(oltConfigs) as [string, OLTConfig][]).flatMap(([nodeKey, cfg]) =>
                        Object.entries(cfg.subtabs || {}).map(([subKey, subCfg]) => ({
                          nodeKey,
                          subKey,
                          subCfg
                        }))
                      );

                      if (allSubs.length === 0) {
                        return <p className="text-xs text-slate-500 italic py-4">Belum ada Area/VLAN terdaftar.</p>;
                      }

                      return allSubs.map(({ nodeKey, subKey, subCfg }) => (
                        <div
                          key={`${nodeKey}-${subKey}`}
                          className={`p-4 rounded-xl border flex flex-col sm:flex-row sm:items-center justify-between gap-3 bg-slate-50 dark:bg-zinc-950/50 border-slate-200 dark:border-zinc-800`}
                        >
                          <div>
                            <div className="flex items-center gap-2">
                              <span className="font-bold text-sm text-sky-600 dark:text-sky-400">{subKey}</span>
                              <span className="text-[10px] text-slate-500 dark:text-zinc-400 font-mono">({nodeKey})</span>
                            </div>
                            <div className="text-xs text-slate-500 dark:text-zinc-400 font-mono mt-1 flex flex-wrap items-center gap-3">
                              <span>VLAN ID: <strong className="text-sky-700 dark:text-sky-300 font-bold">{subCfg.vlan}</strong></span>
                              <span>Prefix: <strong className="text-slate-800 dark:text-zinc-200">{subCfg.ppp_prefix || '-'}</strong></span>
                              <span>Template: <strong className="text-purple-600 dark:text-purple-400">{subCfg.template}</strong></span>
                            </div>
                          </div>
                          <div className="flex items-center gap-2 shrink-0">
                            <button
                              onClick={() => { setSelectedOLT(nodeKey); setSelectedSub(subKey); setActiveNav('generator'); }}
                              className="px-3 py-1.5 rounded-lg bg-sky-600 hover:bg-sky-500 text-white font-semibold text-xs"
                            >
                              Pilih di Generator
                            </button>
                            <button
                              onClick={() => deleteSubArea(nodeKey, subKey)}
                              className="px-3 py-1.5 rounded-lg bg-rose-50 dark:bg-rose-950/40 text-rose-700 dark:text-rose-400 hover:bg-rose-100 dark:hover:bg-rose-900/40 border border-rose-200 dark:border-rose-800 font-bold text-xs transition-all"
                            >
                              Hapus
                            </button>
                          </div>
                        </div>
                      ));
                    })()}
                  </div>
                </div>
              </div>
            </div>
          )}

          {/* 4. TEMPLATE SCRIPT DESIGNER VIEW */}
          {activeNav === 'template' && (
            <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 animate-in fade-in duration-200">
              {/* Form Tambah Template */}
              <div className="lg:col-span-6">
                <div className={`p-6 rounded-xl border space-y-4 bg-white dark:bg-zinc-900 border-slate-200 dark:border-zinc-800 text-slate-800 dark:text-zinc-200 shadow-xs`}>
                  <div className="border-b pb-3 flex justify-between items-center border-slate-200 dark:border-zinc-800">
                    <h3 className="text-sm font-semibold text-slate-900 dark:text-white flex items-center gap-2">
                      <FileCode2 className="w-4 h-4" />
                      <span>Script Designer GPON</span>
                    </h3>
                  </div>

                  <div className="space-y-3">
                    <div>
                      <label className="block text-xs font-semibold text-slate-700 dark:text-zinc-300 mb-1">Nama Template</label>
                      <input
                        placeholder="e.g. ZTE_F670L_STANDARD"
                        value={newTplName}
                        onChange={e => setNewTplName(e.target.value)}
                        className={`w-full px-3 py-2 rounded-lg text-xs outline-none border transition-colors bg-white dark:bg-zinc-800 border-slate-300 dark:border-zinc-700 text-slate-900 dark:text-white placeholder:text-slate-400 dark:placeholder:text-zinc-500 focus:ring-2 focus:ring-sky-500/20 focus:border-sky-500`}
                      />
                    </div>

                    <div>
                      <label className="block text-xs font-semibold text-slate-700 dark:text-zinc-300 mb-1.5">
                        Placeholder Parameter Otomatis (Klik untuk menyisipkan)
                      </label>
                      <div className="flex flex-wrap gap-1.5">
                        {paramList.map(p => (
                          <button
                            key={p}
                            type="button"
                            onClick={() => insertParam(p)}
                            className="px-2 py-1 bg-slate-100 dark:bg-zinc-800 border border-slate-200 dark:border-zinc-700 text-slate-700 dark:text-zinc-300 hover:border-sky-400 hover:text-sky-600 dark:hover:text-sky-400 rounded-md text-[10px] font-mono font-bold transition-all"
                          >
                            +{`{${p}}`}
                          </button>
                        ))}
                      </div>
                    </div>

                    <div>
                      <label className="block text-xs font-semibold text-slate-700 dark:text-zinc-300 mb-1">Isi Template Script</label>
                      <textarea
                        ref={templateAreaRef}
                        rows={12}
                        placeholder="interface gpon-olt_1/{slot}/{port}&#10;onu {onu} type ZTE-F670L sn {sn}&#10;..."
                        value={newTplBody}
                        onChange={e => setNewTplBody(e.target.value)}
                        className={`w-full p-3 rounded-lg text-xs font-mono outline-none border transition-colors custom-scrollbar bg-white dark:bg-zinc-800 border-slate-300 dark:border-zinc-700 text-slate-900 dark:text-white placeholder:text-slate-400 dark:placeholder:text-zinc-500 focus:ring-2 focus:ring-sky-500/20 focus:border-sky-500`}
                      />
                    </div>

                    <button
                      onClick={addTemplate}
                      className="w-full py-2.5 bg-sky-600 hover:bg-sky-500 text-white font-semibold rounded-lg text-xs shadow-2xs transition-all"
                    >
                      Simpan Template Script
                    </button>
                  </div>
                </div>
              </div>

              {/* Daftar Template */}
              <div className="lg:col-span-6">
                <div className={`p-6 rounded-xl border space-y-4 bg-white dark:bg-zinc-900 border-slate-200 dark:border-zinc-800 text-slate-800 dark:text-zinc-200 shadow-xs`}>
                  <div className="border-b pb-3 flex justify-between items-center border-slate-200 dark:border-zinc-800">
                    <h3 className="text-sm font-semibold text-slate-900 dark:text-white">
                      Daftar Template Script ({Object.keys(templates).length})
                    </h3>
                  </div>

                  <div className="space-y-3 max-h-[620px] overflow-y-auto custom-scrollbar pr-1">
                    {Object.entries(templates).map(([k, tpl]) => (
                      <div
                        key={k}
                        className={`p-4 rounded-xl border space-y-2 bg-slate-50 dark:bg-zinc-950/50 border-slate-200 dark:border-zinc-800`}
                      >
                        <div className="flex justify-between items-center">
                          <span className="font-bold text-purple-600 dark:text-purple-400 text-xs">{k}</span>
                          <div className="flex items-center gap-2">
                            <button
                              onClick={() => { setNewTplName(k); setNewTplBody(tpl); }}
                              className="text-xs text-sky-600 dark:text-sky-400 hover:underline font-bold"
                            >
                              Muat ke Editor
                            </button>
                            <button
                              onClick={() => deleteTemplate(k)}
                              className="text-xs text-rose-500 hover:underline font-bold"
                            >
                              Hapus
                            </button>
                          </div>
                        </div>
                        <pre className="text-[10px] font-mono text-slate-500 dark:text-zinc-400 bg-slate-100 dark:bg-zinc-950 border border-slate-200 dark:border-zinc-800 p-2.5 rounded-lg max-h-28 overflow-y-auto whitespace-pre-wrap custom-scrollbar">
                          {tpl}
                        </pre>
                      </div>
                    ))}
                  </div>
                </div>
              </div>
            </div>
          )}

          {/* 5. SHORTCUT TERMINAL VIEW */}
          {activeNav === 'shortcut' && (
            <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 animate-in fade-in duration-200">
              {/* Form Tambah Shortcut */}
              <div className="lg:col-span-5">
                <div className={`p-6 rounded-xl border space-y-4 bg-white dark:bg-zinc-900 border-slate-200 dark:border-zinc-800 text-slate-800 dark:text-zinc-200 shadow-xs`}>
                  <div className="border-b pb-3 flex justify-between items-center border-slate-200 dark:border-zinc-800">
                    <h3 className="text-sm font-semibold text-slate-900 dark:text-white flex items-center gap-2">
                      <Command className="w-4 h-4" />
                      <span>Tambah Perintah CLI Shortcut</span>
                    </h3>
                  </div>

                  <div className="space-y-3">
                    <div>
                      <label className="block text-xs font-semibold text-slate-700 dark:text-zinc-300 mb-1">Nama Shortcut</label>
                      <input
                        placeholder="e.g. Cek Optical Power"
                        value={newShortcutName}
                        onChange={e => setNewShortcutName(e.target.value)}
                        className={`w-full px-3 py-2 rounded-lg text-xs outline-none border transition-colors bg-white dark:bg-zinc-800 border-slate-300 dark:border-zinc-700 text-slate-900 dark:text-white placeholder:text-slate-400 dark:placeholder:text-zinc-500 focus:ring-2 focus:ring-sky-500/20 focus:border-sky-500`}
                      />
                    </div>

                    <div className="space-y-1 relative" ref={categoryDropdownRef}>
                      <label className="block text-xs font-semibold text-slate-700 dark:text-zinc-300 mb-1">Kategori OLT</label>
                      <input
                        placeholder="Kategori / Tab (e.g. ZTE C320, HUAWEI)"
                        value={newShortcutCategory}
                        onChange={e => {
                          setNewShortcutCategory(e.target.value);
                          setCategorySearchQuery(e.target.value);
                          setIsCategoryDropdownOpen(true);
                        }}
                        onFocus={() => {
                          setCategorySearchQuery(newShortcutCategory);
                          setIsCategoryDropdownOpen(true);
                        }}
                        className={`w-full px-3 py-2 rounded-lg text-xs outline-none border transition-colors bg-white dark:bg-zinc-800 border-slate-300 dark:border-zinc-700 text-slate-900 dark:text-white placeholder:text-slate-400 dark:placeholder:text-zinc-500 focus:ring-2 focus:ring-sky-500/20 focus:border-sky-500`}
                      />
                      {isCategoryDropdownOpen && (
                        <div className="absolute z-50 w-full mt-1 bg-white dark:bg-zinc-900 border border-slate-200 dark:border-zinc-700 rounded-lg shadow-2xl max-h-32 overflow-y-auto custom-scrollbar">
                          <div className="py-1">
                            {shortcutCategories.filter(c => c.toLowerCase().includes(categorySearchQuery.toLowerCase())).map(c => (
                              <button
                                key={c}
                                type="button"
                                onClick={() => {
                                  setNewShortcutCategory(c);
                                  setIsCategoryDropdownOpen(false);
                                }}
                                className="w-full text-left px-3 py-1.5 text-xs text-slate-700 dark:text-zinc-300 hover:bg-sky-50 dark:hover:bg-zinc-800"
                              >
                                {c}
                              </button>
                            ))}
                          </div>
                        </div>
                      )}
                    </div>

                    <div>
                      <label className="block text-xs font-semibold text-slate-700 dark:text-zinc-300 mb-1.5">
                        Placeholder Parameter
                      </label>
                      <div className="flex flex-wrap gap-1.5">
                        {paramList.map(p => (
                          <button
                            key={p}
                            type="button"
                            onClick={() => insertParam(p, true)}
                            className="px-2 py-0.5 bg-slate-100 dark:bg-zinc-800 border border-slate-200 dark:border-zinc-700 text-slate-700 dark:text-zinc-300 hover:border-sky-400 hover:text-sky-600 dark:hover:text-sky-400 rounded text-[9px] font-mono font-bold"
                          >
                            +{`{${p}}`}
                          </button>
                        ))}
                      </div>
                    </div>

                    <div>
                      <label className="block text-xs font-semibold text-slate-700 dark:text-zinc-300 mb-1">Perintah CLI (Baris perintah)</label>
                      <textarea
                        ref={shortcutAreaRef}
                        rows={5}
                        placeholder="show pon power attenuation gpon-onu_1/{slot}/{port}:{onu}"
                        value={newShortcutBody}
                        onChange={e => setNewShortcutBody(e.target.value)}
                        className={`w-full p-3 rounded-lg text-xs font-mono outline-none border transition-colors bg-white dark:bg-zinc-800 border-slate-300 dark:border-zinc-700 text-slate-900 dark:text-white placeholder:text-slate-400 dark:placeholder:text-zinc-500 focus:ring-2 focus:ring-sky-500/20 focus:border-sky-500`}
                      />
                    </div>

                    <button
                      onClick={addShortcut}
                      className="w-full py-2.5 bg-sky-600 hover:bg-sky-500 text-white font-semibold rounded-lg text-xs shadow-2xs transition-all"
                    >
                      Simpan Shortcut CLI
                    </button>
                  </div>
                </div>
              </div>

              {/* Daftar Shortcut */}
              <div className="lg:col-span-7">
                <div className={`p-6 rounded-xl border space-y-4 bg-white dark:bg-zinc-900 border-slate-200 dark:border-zinc-800 text-slate-800 dark:text-zinc-200 shadow-xs`}>
                  <div className="border-b pb-3 flex flex-wrap justify-between items-center gap-2 border-slate-200 dark:border-zinc-800">
                    <h3 className="text-sm font-semibold text-slate-900 dark:text-white">
                      Koleksi Perintah CLI ({Object.keys(terminalShortcuts).length})
                    </h3>
                    <div className="flex gap-1.5 overflow-x-auto max-w-full">
                      {shortcutCategories.map(cat => (
                        <button
                          key={cat}
                          onClick={() => setActiveShortcutCategoryTab(cat)}
                          className={`px-2.5 py-1 rounded-lg text-xs font-bold transition-all ${
                            activeShortcutCategoryTab === cat
                              ? 'bg-sky-600 text-white shadow-2xs'
                              : 'bg-slate-100 dark:bg-zinc-800 text-slate-600 dark:text-zinc-400 hover:text-slate-900 dark:hover:text-white'
                          }`}
                        >
                          {cat}
                        </button>
                      ))}
                    </div>
                  </div>

                  <div className="space-y-2.5 max-h-[550px] overflow-y-auto custom-scrollbar pr-1">
                    {(() => {
                      const filtered = Object.entries(terminalShortcuts).filter(([_, s]) => {
                        const cat = typeof s === 'object' && s !== null ? (s as any).category : 'ZTE C320';
                        return cat === activeShortcutCategoryTab;
                      });

                      if (filtered.length === 0) {
                        return <p className="text-xs text-slate-500 italic py-4">Belum ada perintah dalam kategori "{activeShortcutCategoryTab}".</p>;
                      }

                      return filtered.map(([name, s]) => {
                        const body = typeof s === 'object' && s !== null ? (s as any).body : s;
                        return (
                          <div
                            key={name}
                            className={`p-3.5 rounded-xl border space-y-2 bg-slate-50 dark:bg-zinc-950/50 border-slate-200 dark:border-zinc-800`}
                          >
                            <div className="flex justify-between items-center">
                              <span className="font-bold text-xs text-emerald-600 dark:text-emerald-400">{name}</span>
                              <div className="flex gap-2">
                                <button
                                  onClick={() => { setNewShortcutName(name); setNewShortcutBody(body); }}
                                  className="text-xs text-sky-600 dark:text-sky-400 hover:underline font-bold"
                                >
                                  Muat
                                </button>
                                <button
                                  onClick={() => deleteShortcut(name)}
                                  className="text-xs text-rose-500 hover:underline font-bold"
                                >
                                  Hapus
                                </button>
                              </div>
                            </div>
                            <pre className="text-[10px] font-mono text-slate-500 dark:text-zinc-400 bg-slate-100 dark:bg-zinc-950 border border-slate-200 dark:border-zinc-800 p-2 rounded max-h-20 overflow-y-auto whitespace-pre-wrap">
                              {body}
                            </pre>
                          </div>
                        );
                      });
                    })()}
                  </div>
                </div>
              </div>
            </div>
          )}

          {/* 6. MANAJEMEN PROFILE / SPEED VIEW */}
          {activeNav === 'speed' && (
            <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 animate-in fade-in duration-200">
              {/* Form Tambah Profile */}
              <div className="lg:col-span-5">
                <div className={`p-6 rounded-xl border space-y-4 bg-white dark:bg-zinc-900 border-slate-200 dark:border-zinc-800 text-slate-800 dark:text-zinc-200 shadow-xs`}>
                  <div className="border-b pb-3 flex justify-between items-center border-slate-200 dark:border-zinc-800">
                    <h3 className="text-sm font-semibold text-slate-900 dark:text-white flex items-center gap-2">
                      <Gauge className="w-4 h-4" />
                      <span>Tambah Profile Bandwidth</span>
                    </h3>
                  </div>

                  <div className="space-y-3">
                    <div>
                      <label className="block text-xs font-semibold text-slate-700 dark:text-zinc-300 mb-1">Nama Profile Baru</label>
                      <input
                        placeholder="e.g. INTERNET_300M"
                        value={newProfileName}
                        onChange={e => setNewProfileName(e.target.value)}
                        onKeyDown={e => { if (e.key === 'Enter') addSpeedProfile(); }}
                        className={`w-full px-3 py-2 rounded-lg text-xs font-mono outline-none border transition-colors bg-white dark:bg-zinc-800 border-slate-300 dark:border-zinc-700 text-slate-900 dark:text-white placeholder:text-slate-400 dark:placeholder:text-zinc-500 focus:ring-2 focus:ring-sky-500/20 focus:border-sky-500`}
                      />
                    </div>
                    <p className="text-[11px] text-slate-500">
                      Profile ini akan muncul secara otomatis pada kolom pencarian pilihan kecepatan di formulir aktivasi OLT.
                    </p>

                    <button
                      onClick={addSpeedProfile}
                      className="w-full py-2.5 bg-sky-600 hover:bg-sky-500 text-white font-semibold rounded-lg text-xs shadow-2xs transition-all"
                    >
                      Tambah Profile Speed
                    </button>
                  </div>
                </div>
              </div>

              {/* Daftar Speed Profile */}
              <div className="lg:col-span-7">
                <div className={`p-6 rounded-xl border space-y-4 bg-white dark:bg-zinc-900 border-slate-200 dark:border-zinc-800 text-slate-800 dark:text-zinc-200 shadow-xs`}>
                  <div className="border-b pb-3 flex justify-between items-center border-slate-200 dark:border-zinc-800">
                    <h3 className="text-sm font-semibold text-slate-900 dark:text-white">
                      Daftar Paket / Profile Speed ({speedProfiles.length})
                    </h3>
                  </div>

                  <div className="space-y-2 max-h-[550px] overflow-y-auto custom-scrollbar pr-1">
                    {speedProfiles.length === 0 ? (
                      <p className="text-xs text-slate-500 italic py-4">Belum ada paket kecepatan.</p>
                    ) : (
                      speedProfiles.map((p, index) => {
                        const isEditing = editingProfileIndex === index;
                        return (
                          <div
                            key={`${p}-${index}`}
                            className={`p-3 rounded-xl border flex items-center justify-between transition-all bg-slate-50 dark:bg-zinc-950/50 border-slate-200 dark:border-zinc-800`}
                          >
                            {isEditing ? (
                              <div className="flex-1 flex items-center gap-2">
                                <input
                                  value={editingProfileValue}
                                  onChange={e => setEditingProfileValue(e.target.value)}
                                  className={`flex-1 p-2 rounded-lg text-xs font-mono border outline-none bg-white dark:bg-zinc-800 border-slate-300 dark:border-zinc-700 text-slate-900 dark:text-white placeholder:text-slate-400 dark:placeholder:text-zinc-500 focus:ring-2 focus:ring-sky-500/20 focus:border-sky-500`}
                                />
                                <button
                                  onClick={saveEditProfile}
                                  className="px-3 py-1.5 rounded-lg bg-sky-600 hover:bg-sky-500 text-white text-xs font-semibold"
                                >
                                  Simpan
                                </button>
                                <button
                                  onClick={cancelEditProfile}
                                  className="px-3 py-1.5 rounded-lg bg-slate-200 dark:bg-zinc-700 text-slate-800 dark:text-white text-xs font-bold"
                                >
                                  Batal
                                </button>
                              </div>
                            ) : (
                              <>
                                <span className="font-mono text-sky-600 dark:text-sky-400 font-bold text-xs">{p}</span>
                                <div className="flex items-center gap-2">
                                  <button
                                    onClick={() => startEditProfile(index)}
                                    className="text-sky-600 dark:text-sky-400 hover:underline font-bold text-xs"
                                  >
                                    Edit
                                  </button>
                                  <button
                                    onClick={() => deleteSpeedProfile(index)}
                                    className="text-rose-500 hover:underline font-bold text-xs"
                                  >
                                    Hapus
                                  </button>
                                </div>
                              </>
                            )}
                          </div>
                        );
                      })
                    )}
                  </div>
                </div>
              </div>
            </div>
          )}
      </div>

      {showPasteConfirm && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-900/60 dark:bg-black/70 backdrop-blur-xs">
          <div className="w-full max-w-2xl bg-white dark:bg-zinc-900 border border-slate-200 dark:border-zinc-800 rounded-xl shadow-xl">
            <div className="px-5 py-4 border-b border-slate-200 dark:border-zinc-800">
              <h3 className="text-sm font-semibold text-slate-900 dark:text-white">Kirim Script ke Terminal?</h3>
              <p className="text-xs text-slate-500 dark:text-zinc-400 mt-0.5">
                Script di bawah akan dikirim baris per baris ke OLT <span className="font-mono font-semibold">{selectedOLT}</span>.
              </p>
            </div>
            <div className="p-5">
              <pre className="max-h-[50vh] overflow-auto p-3 rounded-lg bg-zinc-950 border border-slate-200 dark:border-zinc-800 font-mono text-[12px] text-sky-200 whitespace-pre-wrap custom-scrollbar">{generatedScript}</pre>
            </div>
            <div className="px-5 py-3 border-t border-slate-200 dark:border-zinc-800 flex justify-end gap-2">
              <button
                onClick={() => setShowPasteConfirm(false)}
                className="px-4 py-2 text-xs font-medium text-slate-700 dark:text-zinc-300 hover:bg-slate-100 dark:hover:bg-zinc-800 rounded-lg"
              >
                Batal
              </button>
              <button
                onClick={() => sendCommandToTerminal(generatedScript)}
                className="px-4 py-2 text-xs font-semibold text-white bg-sky-600 hover:bg-sky-500 rounded-lg shadow-2xs"
              >
                Ya, Kirim
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
