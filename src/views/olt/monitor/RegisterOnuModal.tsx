import React, { useEffect, useMemo, useState } from 'react';
import { AlertTriangle, CheckCircle2, Loader2, PlugZap, Plus, Trash2, XCircle } from 'lucide-react';
import { api } from '../../../api/client.ts';
import { Modal } from '../../../components/common/Modal.tsx';
import { useToast } from '../../../components/common/Toast.tsx';
import type {
  UnregisteredOnu,
  ZteItemKind,
  ZteRegisterOptions,
  ZteRegisterResult,
  ZteWan,
} from '../monitorTypes.ts';
import { btnCls, btnPrimaryCls, inputCls } from './shared.ts';
import {
  CfgLists,
  ItemEditor,
  KIND_LABEL,
  MAX_ITEM_ID,
  NAME_RE,
  itemProblems,
  itemSummary,
  labelCls,
  newGem,
  newService,
  newServicePort,
  newTcont,
  newWan,
  pickVlanProfile,
} from './zteConfigForms.tsx';

/**
 * Form "Daftarkan ONU" (ZTE C3xx), urutan:
 *   1. Identitas ONU  2. T-CONT  3. GEM-Port  4. Service-port  5. ONU service  6. WAN
 * Semua dikirim server lewat SNMP SET (server/olt/monitor/zteRegister.ts). Nama dikirim ke OLT
 * sebagai ODP_NAMA.
 */

const defaultsKey = (deviceId: string) => `olt_register_defaults_v2_${deviceId}`;

interface Defaults {
  type?: string;
  odp?: string;
  lists?: CfgLists;
  save?: boolean;
}

function loadDefaults(deviceId: string): Defaults {
  try {
    return JSON.parse(localStorage.getItem(defaultsKey(deviceId)) || '{}') || {};
  } catch {
    return {};
  }
}

const sectionCls = 'rounded-xl border border-slate-200 dark:border-zinc-800 p-3 space-y-2';
const LIST_KEY: Record<ZteItemKind, keyof CfgLists> = {
  tcont: 'tconts',
  gem: 'gems',
  servicePort: 'servicePorts',
  service: 'services',
  wan: 'wans',
};

/** Buang data yang tidak boleh disimpan di browser (password) & sesuaikan ke profil yang ada di OLT. */
function sanitizeLists(l: CfgLists | undefined, o: ZteRegisterOptions): CfgLists | null {
  if (!l?.tconts?.length) return null;
  const bw = new Set(o.bwProfiles.map((p) => p.index));
  const tr = new Set(o.trafficProfiles.map((p) => p.index));
  const vp = new Set(o.vlanProfiles.map((p) => p.name));
  const ip = new Set(o.ipProfiles.map((p) => p.name));
  return {
    tconts: l.tconts.map((t) => ({ ...t, profile: bw.has(t.profile) ? t.profile : 0 })),
    gems: (l.gems || []).map((g) => ({ ...g, up: g.up && tr.has(g.up) ? g.up : null, down: g.down && tr.has(g.down) ? g.down : null })),
    servicePorts: l.servicePorts || [],
    services: l.services || [],
    wans: (l.wans || []).map((w) => ({
      ...w,
      vlanProfile: vp.has(w.vlanProfile) ? w.vlanProfile : '',
      ipProfile: w.ipProfile && ip.has(w.ipProfile) ? w.ipProfile : undefined,
      pppoeUser: '',
      pppoePass: '',
      ip: '',
    })),
  };
}

export function RegisterOnuModal({
  deviceId,
  deviceName,
  onu,
  onClose,
  onDone,
}: {
  deviceId: string;
  deviceName: string;
  onu: UnregisteredOnu;
  onClose: () => void;
  onDone: () => void;
}) {
  const { success, error } = useToast();
  const ifIndex = Number(onu.key.split('.')[0]);
  const d0 = useMemo(() => loadDefaults(deviceId), [deviceId]);
  const [opt, setOpt] = useState<ZteRegisterOptions | null>(null);
  const [optErr, setOptErr] = useState<string | null>(null);

  const [onuId, setOnuId] = useState('');
  const [type, setType] = useState('ALL');
  const [odp, setOdp] = useState(d0.odp || '');
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [lists, setLists] = useState<CfgLists>({ tconts: [], gems: [], servicePorts: [], services: [], wans: [] });
  const [save, setSave] = useState(d0.save ?? false);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<ZteRegisterResult | null>(null);

  useEffect(() => {
    let alive = true;
    api.oltMonitor
      .registerOptions(deviceId, ifIndex, onu.pon)
      .then((r) => {
        if (!alive) return;
        const o = r.data;
        setOpt(o);
        setOnuId(String(o.freeIds[0] ?? ''));
        setType(d0.type && o.onuTypes.includes(d0.type) ? d0.type : o.onuTypes.includes('ALL') ? 'ALL' : o.onuTypes[0] || 'ALL');
        const saved = sanitizeLists(d0.lists, o);
        if (saved) setLists(saved);
        else {
          // Satu set layanan bawaan: T-CONT 1 → GEM 1 → service-port 1 → service INET → WAN 1 PPPoE.
          const l: CfgLists = { tconts: [], gems: [], servicePorts: [], services: [], wans: [] };
          l.tconts = [newTcont(l)];
          l.gems = [newGem(l)];
          l.servicePorts = [newServicePort(l)];
          l.services = [newService(l)];
          l.wans = [newWan(l, o)];
          setLists(l);
        }
      })
      .catch((e) => alive && setOptErr(e.message));
    return () => {
      alive = false;
    };
  }, [deviceId, ifIndex, onu.pon, d0]);

  const fullName = `${odp}${odp ? '_' : ''}${name.trim().replace(/\s+/g, '_')}`;

  const setItem = (kind: ZteItemKind, idx: number, v: any) =>
    setLists((l) => {
      const key = LIST_KEY[kind];
      const arr = [...(l[key] as any[])];
      const prev = arr[idx];
      arr[idx] = v;
      const next = { ...l, [key]: arr } as CfgLists;
      // VLAN service-port berubah → service & VLAN profile WAN yang memakai VLAN lama ikut.
      if (kind === 'servicePort' && prev.userVlan !== v.userVlan) {
        next.services = next.services.map((s) => (s.vlan === prev.userVlan ? { ...s, vlan: v.userVlan } : s));
        next.wans = next.wans.map((w) => {
          const vp = opt?.vlanProfiles.find((x) => x.name === w.vlanProfile);
          if (w.vlanProfile && vp && vp.vlan !== prev.userVlan) return w;
          return { ...w, vlanProfile: pickVlanProfile(opt, v.userVlan, w.mode) || w.vlanProfile };
        });
      }
      return next;
    });

  const addItem = (kind: ZteItemKind) =>
    setLists((l) => {
      const key = LIST_KEY[kind];
      const item =
        kind === 'tcont'
          ? newTcont(l, l.tconts[0]?.profile || 0)
          : kind === 'gem'
            ? newGem(l)
            : kind === 'servicePort'
              ? newServicePort(l)
              : kind === 'service'
                ? newService(l)
                : newWan(l, opt);
      return { ...l, [key]: [...(l[key] as any[]), item] } as CfgLists;
    });

  const removeItem = (kind: ZteItemKind, idx: number) =>
    setLists((l) => {
      const key = LIST_KEY[kind];
      return { ...l, [key]: (l[key] as any[]).filter((_, i) => i !== idx) } as CfgLists;
    });

  const problems = useMemo(() => {
    const e: string[] = [];
    if (!onuId) e.push('ONU ID');
    if (!type) e.push('Tipe ONU');
    if (!odp || !/^[A-Z0-9_.-]+$/.test(odp)) e.push('ODP');
    if (!name.trim()) e.push('Nama ONU');
    else if (fullName.length > 64 || !NAME_RE.test(fullName)) e.push('Nama ONU (maks 64, tanpa karakter khusus)');
    if (description && !/^[\x21-\x7e]+$/.test(description)) e.push('Deskripsi');
    if (!lists.tconts.length) e.push('minimal 1 T-CONT');
    if (!lists.gems.length) e.push('minimal 1 GEM-Port');
    (Object.keys(LIST_KEY) as ZteItemKind[]).forEach((k) =>
      (lists[LIST_KEY[k]] as any[]).forEach((it) => {
        const p = itemProblems(k, it, lists);
        if (p.length) e.push(`${KIND_LABEL[k]} ${it.id}: ${p.join(', ')}`);
      })
    );
    return e;
  }, [onuId, type, odp, name, fullName, description, lists]);

  /** Pratinjau perintah setara CLI (urutan sama dengan SET di server). */
  const preview = useMemo(() => {
    const pos = onu.pon.replace(/^gpon-olt_/, '');
    const id = onuId || '?';
    const L = [
      `interface gpon-olt_${pos}`,
      `  onu ${id} type ${type || '?'} sn ${onu.serial}`,
      `interface gpon-onu_${pos}:${id}`,
      `  name ${fullName || '?'}`,
      ...(description ? [`  description ${description}`] : []),
      ...lists.tconts.map((t) => `  ${itemSummary('tcont', t, opt)}`),
      ...lists.gems.map((g) => `  ${itemSummary('gem', g, opt)}`),
      ...lists.servicePorts.map((s) => `  ${itemSummary('servicePort', s, opt)}`),
      `pon-onu-mng gpon-onu_${pos}:${id}`,
      ...lists.services.map((s) => `  ${itemSummary('service', s, opt)}`),
      ...lists.wans.map((w) => `  ${itemSummary('wan', w, opt)}${w.mode === 'pppoe' ? ' (password ***)' : ''}`),
    ];
    if (save) L.push('write');
    return L.join('\n');
  }, [onu, onuId, type, fullName, description, lists, save, opt]);

  const submit = async () => {
    if (problems.length || busy) return;
    setBusy(true);
    setResult(null);
    try {
      const r = await api.oltMonitor.register(deviceId, {
        ifIndex,
        onuId: Number(onuId),
        sn: onu.serial,
        type,
        odp,
        name: name.trim(),
        description: description || undefined,
        ...lists,
        save,
      });
      setResult(r.data);
      // Simpan pola konfigurasi (tanpa password/username/IP) untuk registrasi berikutnya di OLT ini.
      const keep: Defaults = { type, odp, save, lists: { ...lists, wans: lists.wans.map((w) => ({ ...w, pppoeUser: '', pppoePass: '', ip: '' })) } };
      localStorage.setItem(defaultsKey(deviceId), JSON.stringify(keep));
      if (r.data.ok) {
        success('ONU terdaftar', `${r.data.pon}:${onuId} ${fullName}`);
        onDone();
      } else {
        error('Registrasi gagal', r.data.steps.find((s) => s.error)?.error || 'OLT menolak perintah.');
      }
    } catch (e: any) {
      error('Registrasi gagal', e.message);
    } finally {
      setBusy(false);
    }
  };

  const renderList = (kind: ZteItemKind, no: number, title: string, hint?: string) => {
    const arr = lists[LIST_KEY[kind]] as any[];
    return (
      <div className={sectionCls}>
        <div className="flex items-center gap-2">
          <p className="text-[11px] font-bold uppercase tracking-wide text-slate-500 dark:text-zinc-400">
            {no}. {title}
          </p>
          {hint && <span className="text-[10px] text-slate-400 dark:text-zinc-500">{hint}</span>}
          <button
            type="button"
            onClick={() => addItem(kind)}
            disabled={arr.length >= MAX_ITEM_ID}
            className={`${btnCls} ml-auto !py-1`}
          >
            <Plus className="w-3.5 h-3.5" /> Tambah
          </button>
        </div>
        {!arr.length && <p className="text-[11px] text-slate-400 dark:text-zinc-500">Tidak ada.</p>}
        {arr.map((it, idx) => {
          const p = itemProblems(kind, it, lists);
          return (
            <div key={idx} className="rounded-lg bg-slate-50 dark:bg-zinc-800/40 p-2 space-y-1.5">
              <div className="flex items-center gap-2">
                <span className="text-[11px] font-semibold text-slate-600 dark:text-zinc-300">
                  {KIND_LABEL[kind]} #{it.id}
                </span>
                {p.length > 0 && <span className="text-[10px] text-amber-600 dark:text-amber-400">lengkapi: {p.join(', ')}</span>}
                <button
                  type="button"
                  onClick={() => removeItem(kind, idx)}
                  className="ml-auto p-1 rounded text-slate-400 hover:text-rose-600 hover:bg-rose-50 dark:hover:bg-rose-950/30"
                  aria-label={`Hapus ${KIND_LABEL[kind]} ${it.id}`}
                >
                  <Trash2 className="w-3.5 h-3.5" />
                </button>
              </div>
              <ItemEditor kind={kind} value={it} onChange={(v) => setItem(kind, idx, v)} opt={opt!} lists={lists} />
            </div>
          );
        })}
      </div>
    );
  };

  return (
    <Modal
      isOpen
      onClose={busy ? () => undefined : onClose}
      title="Daftarkan ONU"
      subtitle={`${deviceName} · ${onu.pon} · ${onu.serial}${onu.type ? ` · ${onu.type}` : ''}`}
      maxWidth="4xl"
    >
      {optErr ? (
        <div className="p-3 rounded-lg bg-rose-50 dark:bg-rose-950/30 border border-rose-200 dark:border-rose-900 text-xs text-rose-700 dark:text-rose-300 flex gap-2">
          <AlertTriangle className="w-4 h-4 shrink-0" /> {optErr}
        </div>
      ) : !opt ? (
        <div className="py-12 flex flex-col items-center gap-2">
          <Loader2 className="w-5 h-5 text-sky-500 animate-spin" />
          <p className="text-xs text-slate-500 dark:text-zinc-400">Membaca ONU ID kosong, tipe ONU, profil, dan VLAN profile dari OLT...</p>
        </div>
      ) : result ? (
        <ResultView result={result} onClose={onClose} onRetry={() => setResult(null)} />
      ) : (
        <div className="space-y-3 text-xs">
          {opt.bridgeCard === null && (
            <div className="p-2.5 rounded-lg bg-amber-50 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-900 text-amber-800 dark:text-amber-200 flex gap-2">
              <AlertTriangle className="w-4 h-4 shrink-0" />
              Indeks service-port slot ini belum terdeteksi (belum ada ONU dengan service-port di slot ini). Registrasi akan
              ditolak; daftarkan satu ONU lewat CLI terlebih dahulu.
            </div>
          )}

          <div className={sectionCls}>
            <p className="text-[11px] font-bold uppercase tracking-wide text-slate-500 dark:text-zinc-400">1. Identitas ONU</p>
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
              <div>
                <label className={labelCls}>Port PON</label>
                <input value={onu.pon} disabled className={`${inputCls} font-mono opacity-80`} />
              </div>
              <div>
                <label className={labelCls}>ONU ID (kosong)</label>
                <select value={onuId} onChange={(e) => setOnuId(e.target.value)} className={inputCls}>
                  {opt.freeIds.map((i) => (
                    <option key={i} value={i}>
                      {i}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label className={labelCls}>Serial Number</label>
                <input value={onu.serial} disabled className={`${inputCls} font-mono opacity-80`} />
              </div>
              <div>
                <label className={labelCls}>Tipe ONU</label>
                <select value={type} onChange={(e) => setType(e.target.value)} className={inputCls}>
                  {opt.onuTypes.map((t) => (
                    <option key={t} value={t}>
                      {t}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label className={labelCls}>ODP *</label>
                <input
                  value={odp}
                  onChange={(e) => setOdp(e.target.value.toUpperCase().replace(/[^A-Z0-9_.-]/g, '').slice(0, 32))}
                  placeholder="DYG1"
                  className={`${inputCls} font-mono`}
                />
              </div>
              <div className="col-span-1 sm:col-span-3">
                <label className={labelCls}>Nama ONU *</label>
                <input
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder="NAMAPELANGGAN"
                  maxLength={64}
                  className={inputCls}
                  autoFocus
                />
              </div>
              <div className="col-span-2 sm:col-span-4 -mt-1 text-[11px] text-slate-500 dark:text-zinc-400">
                Dikirim ke OLT sebagai nama: <span className="font-mono font-semibold text-slate-700 dark:text-zinc-200">{fullName || '—'}</span>
              </div>
              <div className="col-span-2 sm:col-span-4">
                <label className={labelCls}>Deskripsi (opsional)</label>
                <input
                  value={description}
                  onChange={(e) => setDescription(e.target.value.replace(/\s/g, '_'))}
                  maxLength={64}
                  className={inputCls}
                />
              </div>
            </div>
          </div>

          {renderList('tcont', 2, 'Penambahan T-CONT', 'bisa lebih dari 1')}
          {renderList('gem', 3, 'Penambahan GEM-Port')}
          {renderList('servicePort', 4, 'Service Port')}
          {renderList('service', 5, 'ONU Service', 'mode vlan')}
          {renderList('wan', 6, 'WAN')}

          <details className="rounded-xl border border-slate-200 dark:border-zinc-800">
            <summary className="px-3 py-2 cursor-pointer text-[11px] font-semibold text-slate-600 dark:text-zinc-300">
              Pratinjau perintah (setara CLI, dikirim lewat SNMP)
            </summary>
            <pre className="px-3 pb-3 text-[11px] font-mono whitespace-pre-wrap text-slate-700 dark:text-zinc-300">{preview}</pre>
          </details>

          <label className="flex items-start gap-2 text-[11px] text-slate-600 dark:text-zinc-300">
            <input type="checkbox" checked={save} onChange={(e) => setSave(e.target.checked)} className="mt-0.5" />
            <span>
              Simpan konfigurasi OLT ke flash setelah berhasil (<span className="font-mono">write</span>). Tanpa ini konfigurasi
              aktif tetapi hilang bila OLT restart sebelum disimpan.
            </span>
          </label>

          <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
            {problems.length > 0 && (
              <span className="mr-auto text-[11px] text-slate-500 dark:text-zinc-400 [overflow-wrap:anywhere]">
                Lengkapi: {problems.slice(0, 4).join(' · ')}
                {problems.length > 4 ? ` · +${problems.length - 4} lagi` : ''}
              </span>
            )}
            <button onClick={onClose} disabled={busy} className={btnCls}>
              Batal
            </button>
            <button onClick={submit} disabled={busy || problems.length > 0 || opt.bridgeCard === null} className={btnPrimaryCls}>
              {busy ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <PlugZap className="w-3.5 h-3.5" />}
              {busy ? 'Mengirim ke OLT...' : 'Daftarkan ONU'}
            </button>
          </div>
        </div>
      )}
    </Modal>
  );
}

function ResultView({ result, onClose, onRetry }: { result: ZteRegisterResult; onClose: () => void; onRetry: () => void }) {
  return (
    <div className="space-y-3 text-xs">
      <div
        className={`p-3 rounded-lg border flex gap-2 ${
          result.ok
            ? 'bg-emerald-50 dark:bg-emerald-950/30 border-emerald-200 dark:border-emerald-900 text-emerald-800 dark:text-emerald-200'
            : 'bg-rose-50 dark:bg-rose-950/30 border-rose-200 dark:border-rose-900 text-rose-700 dark:text-rose-300'
        }`}
      >
        {result.ok ? <CheckCircle2 className="w-4 h-4 shrink-0" /> : <XCircle className="w-4 h-4 shrink-0" />}
        <div>
          {result.ok
            ? 'ONU berhasil didaftarkan. ONU akan sinkron (syncMib) lalu online; WAN biasanya terhubung dalam ±15–60 detik. Konfigurasinya bisa dilihat & diubah di detail ONU (menu ONU).'
            : result.rolledBack
              ? 'Registrasi gagal; ONU yang sempat terdaftar sudah dihapus lagi dari OLT, sehingga kembali ke daftar belum teregister.'
              : result.rollbackError
                ? `Registrasi gagal dan penghapusan ulang ONU juga gagal (${result.rollbackError}). Periksa/hapus ONU ini lewat CLI.`
                : 'Registrasi gagal sebelum ONU terdaftar; tidak ada konfigurasi yang berubah.'}
          {result.ok && (
            <div className="mt-1">
              {result.saved
                ? 'Konfigurasi OLT sudah disimpan ke flash.'
                : result.saveError
                  ? `Menyimpan konfigurasi gagal: ${result.saveError}`
                  : 'Konfigurasi belum disimpan ke flash (write).'}
            </div>
          )}
        </div>
      </div>
      <ol className="space-y-1">
        {result.steps.map((s) => (
          <li key={s.id} className="flex items-start gap-2">
            {s.ok ? (
              <CheckCircle2 className="w-3.5 h-3.5 mt-0.5 text-emerald-500 shrink-0" />
            ) : s.error ? (
              <XCircle className="w-3.5 h-3.5 mt-0.5 text-rose-500 shrink-0" />
            ) : (
              <span className="w-3.5 h-3.5 mt-0.5 rounded-full border border-slate-300 dark:border-zinc-600 shrink-0" />
            )}
            <div className="min-w-0">
              <span className="font-mono text-slate-700 dark:text-zinc-200 [overflow-wrap:anywhere]">{s.label}</span>
              {s.ok && (s.attempt ?? 0) > 0 && <span className="ml-1 text-[10px] text-slate-400">(jalur alternatif)</span>}
              {s.error && <div className="text-[11px] text-rose-600 dark:text-rose-400">{s.error}</div>}
            </div>
          </li>
        ))}
      </ol>
      <div className="flex justify-end gap-2">
        {!result.ok && (
          <button onClick={onRetry} className={btnCls}>
            Ubah & coba lagi
          </button>
        )}
        <button onClick={onClose} className={btnPrimaryCls}>
          Tutup
        </button>
      </div>
    </div>
  );
}

export type { ZteWan };
