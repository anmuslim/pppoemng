import React, { useCallback, useState } from 'react';
import { AlertTriangle, Loader2, Pencil, Plus, RefreshCw, Settings2, Trash2 } from 'lucide-react';
import { api } from '../../../api/client.ts';
import { useToast } from '../../../components/common/Toast.tsx';
import type { ZteItemKind, ZteOnuConfig, ZteRegisterOptions } from '../monitorTypes.ts';
import { btnCls, btnPrimaryCls } from './shared.ts';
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
} from './zteConfigForms.tsx';

/**
 * Konfigurasi ONU ZTE C3xx di detail ONU: identitas, T-CONT, GEM, service-port, service ONU, WAN —
 * dibaca langsung dari OLT; tiap item bisa diubah/dihapus/ditambah (satu SET per perubahan).
 */

const LIST_KEY: Record<ZteItemKind, keyof CfgLists> = {
  tcont: 'tconts',
  gem: 'gems',
  servicePort: 'servicePorts',
  service: 'services',
  wan: 'wans',
};
const ORDER: ZteItemKind[] = ['tcont', 'gem', 'servicePort', 'service', 'wan'];

type Editing = { kind: ZteItemKind | 'identity'; op: 'create' | 'update'; id?: number; value: any } | null;

const smallInput =
  'w-full px-2.5 py-1.5 text-xs rounded-lg border border-slate-300 dark:border-zinc-700 bg-white dark:bg-zinc-900 text-slate-900 dark:text-zinc-100 focus:outline-none focus:ring-2 focus:ring-sky-500';

/** "DYG1_NAMA" → ODP + nama (untuk form ubah identitas). */
function splitName(full: string): { odp: string; name: string } {
  const i = full.indexOf('_');
  if (i > 0 && /^[A-Z0-9.-]+$/.test(full.slice(0, i))) return { odp: full.slice(0, i), name: full.slice(i + 1) };
  return { odp: '', name: full };
}

export function OnuConfigPanel({
  deviceId,
  onuKey,
  ifIndex,
  pon,
  canEdit,
  onChanged,
}: {
  deviceId: string;
  onuKey: string;
  ifIndex: number;
  pon: string;
  canEdit: boolean;
  onChanged?: () => void;
}) {
  const { success, error } = useToast();
  const [cfg, setCfg] = useState<ZteOnuConfig | null>(null);
  const [opt, setOpt] = useState<ZteRegisterOptions | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadErr, setLoadErr] = useState<string | null>(null);
  const [editing, setEditing] = useState<Editing>(null);
  const [busy, setBusy] = useState(false);
  const [confirmDel, setConfirmDel] = useState<{ kind: ZteItemKind; id: number } | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setLoadErr(null);
    try {
      const [c, o] = await Promise.all([
        api.oltMonitor.onuConfig(deviceId, onuKey),
        canEdit ? api.oltMonitor.registerOptions(deviceId, ifIndex, pon).catch(() => null) : Promise.resolve(null),
      ]);
      setCfg(c.data);
      setOpt(o?.data ?? null);
    } catch (e: any) {
      setLoadErr(e.message);
    } finally {
      setLoading(false);
    }
  }, [deviceId, onuKey, ifIndex, pon, canEdit]);

  const send = async (kind: ZteItemKind | 'identity', op: 'create' | 'update' | 'delete', id?: number, item?: unknown) => {
    setBusy(true);
    try {
      const r = await api.oltMonitor.onuConfigChange(deviceId, { key: onuKey, kind, op, id, item });
      setCfg(r.data.config);
      if (r.data.ok) {
        success('Tersimpan di OLT', r.data.message);
        setEditing(null);
        setConfirmDel(null);
        onChanged?.();
      } else {
        error('Perubahan gagal', r.data.message);
      }
    } catch (e: any) {
      error('Perubahan gagal', e.message);
    } finally {
      setBusy(false);
    }
  };

  if (!cfg) {
    return (
      <div className="rounded-lg border border-slate-200 dark:border-zinc-800 p-3">
        <div className="flex items-center gap-2">
          <div className="text-[11px] font-bold uppercase tracking-wide text-slate-500 dark:text-zinc-400 flex items-center gap-1.5">
            <Settings2 className="w-3.5 h-3.5" /> Konfigurasi ONU (OLT)
          </div>
          <button onClick={load} disabled={loading} className={`${btnCls} ml-auto`}>
            {loading ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <RefreshCw className="w-3.5 h-3.5" />}
            {loading ? 'Membaca dari OLT...' : 'Tampilkan konfigurasi'}
          </button>
        </div>
        <p className="mt-1 text-[11px] text-slate-500 dark:text-zinc-400">
          T-CONT, GEM-Port, service-port, service ONU, dan WAN dibaca langsung dari OLT lewat SNMP
          {canEdit ? ' dan bisa diubah di sini.' : '.'}
        </p>
        {loadErr && (
          <p className="mt-2 text-[11px] text-rose-600 dark:text-rose-400 flex items-center gap-1">
            <AlertTriangle className="w-3.5 h-3.5" /> {loadErr}
          </p>
        )}
      </div>
    );
  }

  const lists: CfgLists = { tconts: cfg.tconts, gems: cfg.gems, servicePorts: cfg.servicePorts, services: cfg.services, wans: cfg.wans };
  const editable = canEdit && !!opt;
  const listsFor = (kind: ZteItemKind, value: any, op: 'create' | 'update'): CfgLists => {
    // Daftar dengan item yang sedang diedit sudah diganti (untuk validasi referensi & pilihan ID).
    const key = LIST_KEY[kind];
    const arr = (lists[key] as any[]).filter((x) => !(op === 'update' && x.id === editing?.id));
    return { ...lists, [key]: [...arr, value] } as CfgLists;
  };

  const startCreate = (kind: ZteItemKind) => {
    const v =
      kind === 'tcont'
        ? newTcont(lists, cfg.tconts[0]?.profile || 0)
        : kind === 'gem'
          ? newGem(lists)
          : kind === 'servicePort'
            ? newServicePort(lists)
            : kind === 'service'
              ? newService(lists)
              : newWan(lists, opt);
    setEditing({ kind, op: 'create', value: v });
  };

  const editor = (kind: ZteItemKind) => {
    if (!editing || editing.kind !== kind || !opt) return null;
    const existing = editing.op === 'update' && kind === 'wan' && cfg.wans.find((w) => w.id === editing.id)?.hasPassword;
    const l = listsFor(kind, editing.value, editing.op);
    const p = itemProblems(kind, editing.value, l, { requirePassword: !existing });
    const recreateNote =
      editing.op === 'update' &&
      ((kind === 'service' && true) ||
        (kind === 'servicePort' &&
          (() => {
            const b = cfg.servicePorts.find((s) => s.id === editing.id)!;
            const a = editing.value;
            return b.vport !== a.vport || b.userVlan !== a.userVlan || b.cvlan !== a.cvlan || (b.svlan ?? null) !== (a.svlan ?? null);
          })()) ||
        (kind === 'wan' &&
          (() => {
            const b = cfg.wans.find((w) => w.id === editing.id)!;
            const a = editing.value;
            return b.mode !== a.mode || b.host !== a.host || b.vlanProfile !== a.vlanProfile || (a.mode === 'static' && (b.ip !== a.ip || b.prefix !== a.prefix || b.ipProfile !== a.ipProfile));
          })()));
    return (
      <div className="rounded-lg border border-sky-200 dark:border-sky-900 bg-sky-50/50 dark:bg-sky-950/20 p-2 space-y-2">
        <ItemEditor
          kind={kind}
          value={editing.value}
          onChange={(value) => setEditing({ ...editing, value })}
          opt={opt}
          lists={l}
          lockId={editing.op === 'update'}
          existingPassword={!!existing}
        />
        {recreateNote && (
          <p className="text-[10px] text-amber-600 dark:text-amber-400">
            Perubahan ini tidak bisa diterapkan langsung oleh OLT: {KIND_LABEL[kind]} akan dihapus lalu dibuat ulang (layanan
            terputus sebentar){kind === 'wan' && editing.value.mode === 'pppoe' ? '; password PPPoE wajib diisi' : ''}.
          </p>
        )}
        <div className="flex flex-wrap items-center justify-end gap-2">
          {p.length > 0 && <span className="mr-auto text-[10px] text-amber-600 dark:text-amber-400">Lengkapi: {p.join(', ')}</span>}
          <button onClick={() => setEditing(null)} disabled={busy} className={btnCls}>
            Batal
          </button>
          <button
            onClick={() => send(kind, editing.op, editing.id, editing.value)}
            disabled={busy || p.length > 0}
            className={btnPrimaryCls}
          >
            {busy && <Loader2 className="w-3.5 h-3.5 animate-spin" />} Simpan ke OLT
          </button>
        </div>
      </div>
    );
  };

  const idEdit = editing?.kind === 'identity' ? editing.value : null;
  const idFull = idEdit ? `${idEdit.odp}${idEdit.odp ? '_' : ''}${String(idEdit.name).trim().replace(/\s+/g, '_')}` : '';
  const idProblem = idEdit && (!idEdit.name?.trim() || idFull.length > 64 || !NAME_RE.test(idFull));

  return (
    <div className="rounded-lg border border-slate-200 dark:border-zinc-800 p-3 space-y-3 text-xs">
      <div className="flex items-center gap-2">
        <div className="text-[11px] font-bold uppercase tracking-wide text-slate-500 dark:text-zinc-400 flex items-center gap-1.5">
          <Settings2 className="w-3.5 h-3.5" /> Konfigurasi ONU (OLT)
        </div>
        <button onClick={load} disabled={loading || busy} className={`${btnCls} ml-auto`}>
          <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} /> Muat ulang
        </button>
      </div>
      {canEdit && !opt && (
        <p className="text-[11px] text-amber-600 dark:text-amber-400">Daftar profil OLT tidak terbaca; pengubahan dinonaktifkan. Muat ulang.</p>
      )}

      {/* Identitas */}
      <div className="rounded-lg bg-slate-50 dark:bg-zinc-800/40 p-2">
        <div className="flex items-center gap-2">
          <span className="text-[11px] font-semibold text-slate-600 dark:text-zinc-300">Identitas</span>
          {editable && !editing && (
            <button
              onClick={() => setEditing({ kind: 'identity', op: 'update', value: { ...splitName(cfg.identity.name), description: cfg.identity.description } })}
              className="ml-auto p-1 rounded text-slate-500 hover:text-sky-600 hover:bg-slate-100 dark:hover:bg-zinc-800"
              aria-label="Ubah identitas"
            >
              <Pencil className="w-3.5 h-3.5" />
            </button>
          )}
        </div>
        {idEdit ? (
          <div className="mt-1.5 space-y-2">
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
              <div>
                <label className={labelCls}>ODP</label>
                <input
                  value={idEdit.odp}
                  onChange={(e) => setEditing({ ...editing!, value: { ...idEdit, odp: e.target.value.toUpperCase().replace(/[^A-Z0-9_.-]/g, '') } })}
                  className={`${smallInput} font-mono`}
                />
              </div>
              <div className="sm:col-span-3">
                <label className={labelCls}>Nama ONU</label>
                <input value={idEdit.name} onChange={(e) => setEditing({ ...editing!, value: { ...idEdit, name: e.target.value } })} className={smallInput} />
              </div>
              <div className="col-span-2 sm:col-span-4">
                <label className={labelCls}>Deskripsi</label>
                <input
                  value={idEdit.description}
                  onChange={(e) => setEditing({ ...editing!, value: { ...idEdit, description: e.target.value.replace(/\s/g, '_') } })}
                  className={smallInput}
                />
              </div>
            </div>
            <div className="flex items-center justify-end gap-2">
              <span className="mr-auto text-[10px] text-slate-500">
                Nama di OLT: <span className="font-mono">{idFull || '—'}</span>
              </span>
              <button onClick={() => setEditing(null)} disabled={busy} className={btnCls}>
                Batal
              </button>
              <button onClick={() => send('identity', 'update', undefined, idEdit)} disabled={busy || !!idProblem} className={btnPrimaryCls}>
                {busy && <Loader2 className="w-3.5 h-3.5 animate-spin" />} Simpan ke OLT
              </button>
            </div>
          </div>
        ) : (
          <div className="mt-1 grid grid-cols-1 sm:grid-cols-2 gap-x-4 gap-y-0.5 font-mono text-[11px] text-slate-700 dark:text-zinc-200">
            <span>tipe {cfg.identity.type || '-'}</span>
            <span>sn {cfg.identity.sn || '-'}</span>
            <span className="[overflow-wrap:anywhere]">name {cfg.identity.name || '-'}</span>
            <span className="[overflow-wrap:anywhere]">description {cfg.identity.description || '-'}</span>
          </div>
        )}
      </div>

      {ORDER.map((kind) => {
        const arr = lists[LIST_KEY[kind]] as any[];
        return (
          <div key={kind} className="space-y-1">
            <div className="flex items-center gap-2">
              <span className="text-[11px] font-semibold text-slate-600 dark:text-zinc-300">
                {KIND_LABEL[kind]} <span className="text-slate-400">({arr.length})</span>
              </span>
              {editable && !editing && arr.length < MAX_ITEM_ID && (
                <button onClick={() => startCreate(kind)} className={`${btnCls} ml-auto !py-0.5 !px-2`}>
                  <Plus className="w-3 h-3" /> Tambah
                </button>
              )}
            </div>
            {editing?.op === 'create' && editing.kind === kind && editor(kind)}
            {!arr.length && <p className="text-[11px] text-slate-400 dark:text-zinc-500">Tidak ada.</p>}
            <ul className="space-y-1">
              {arr.map((it) => (
                <li key={it.id}>
                  {editing?.op === 'update' && editing.kind === kind && editing.id === it.id ? (
                    editor(kind)
                  ) : (
                    <div className="flex items-start gap-2 rounded-lg bg-slate-50 dark:bg-zinc-800/40 px-2 py-1.5">
                      <div className="min-w-0 flex-1">
                        <div className="font-mono text-[11px] text-slate-700 dark:text-zinc-200 [overflow-wrap:anywhere]">
                          {itemSummary(kind, it, opt)}
                        </div>
                        {kind === 'wan' && (
                          <div className="text-[10px] text-slate-500 dark:text-zinc-400">
                            {it.currentIp && it.currentIp !== '0.0.0.0' ? (
                              <>
                                <span className="text-emerald-600 dark:text-emerald-400 font-semibold">terhubung</span> · IP {it.currentIp}
                                {it.currentGateway ? ` · gw ${it.currentGateway}` : ''}
                                {it.mac ? ` · ${it.mac}` : ''}
                              </>
                            ) : (
                              'belum mendapat IP'
                            )}
                          </div>
                        )}
                      </div>
                      {editable && !editing && (
                        <div className="flex shrink-0">
                          <button
                            onClick={() => setEditing({ kind, op: 'update', id: it.id, value: kind === 'wan' ? { ...it, pppoePass: '' } : { ...it } })}
                            className="p-1 rounded text-slate-500 hover:text-sky-600 hover:bg-slate-100 dark:hover:bg-zinc-800"
                            aria-label={`Ubah ${KIND_LABEL[kind]} ${it.id}`}
                          >
                            <Pencil className="w-3.5 h-3.5" />
                          </button>
                          {confirmDel?.kind === kind && confirmDel.id === it.id ? (
                            <span className="flex items-center gap-1 ml-1">
                              <button onClick={() => send(kind, 'delete', it.id)} disabled={busy} className="px-2 py-0.5 rounded bg-rose-600 text-white text-[10px] font-semibold">
                                {busy ? '...' : 'Hapus?'}
                              </button>
                              <button onClick={() => setConfirmDel(null)} className="px-1.5 py-0.5 rounded text-[10px] text-slate-500">
                                Batal
                              </button>
                            </span>
                          ) : (
                            <button
                              onClick={() => setConfirmDel({ kind, id: it.id })}
                              className="p-1 rounded text-slate-500 hover:text-rose-600 hover:bg-rose-50 dark:hover:bg-rose-950/30"
                              aria-label={`Hapus ${KIND_LABEL[kind]} ${it.id}`}
                            >
                              <Trash2 className="w-3.5 h-3.5" />
                            </button>
                          )}
                        </div>
                      )}
                    </div>
                  )}
                </li>
              ))}
            </ul>
          </div>
        );
      })}
      <p className="text-[10px] text-slate-400 dark:text-zinc-500">
        Perubahan langsung aktif di OLT tetapi belum disimpan ke flash; jalankan <span className="font-mono">write</span> di OLT bila
        ingin permanen.
      </p>
    </div>
  );
}
