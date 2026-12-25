import React, { useEffect, useState } from 'react';
import { Loader2, RotateCcw, Pencil, Lock, Unlock, Trash2, Copy, Activity, History } from 'lucide-react';
import { api } from '../../../api/client.ts';
import { Modal } from '../../../components/common/Modal.tsx';
import { useToast } from '../../../components/common/Toast.tsx';
import { copyToClipboard } from '../../../utils/clipboard.ts';
import type { OnuAction, OnuHistory, OnuRow, OnuStateInfo } from '../monitorTypes.ts';
import { RxHistoryChart } from './RxHistoryChart.tsx';
import { OnuConfigPanel } from './OnuConfigPanel.tsx';
import {
  ACTION_TEXT,
  STATUS_LABEL,
  STATUS_STYLE,
  btnCls,
  fmtAgo,
  fmtDateTime,
  fmtOnuUptime,
  onuUptime,
  rxClass,
  selectCls,
} from './shared.ts';

const DAY_OPTIONS = [1, 7, 30, 90];

const Field: React.FC<{ label: string; children: React.ReactNode; mono?: boolean }> = ({ label, children, mono }) => (
  <div className="flex justify-between gap-3 py-1 border-b border-slate-100 dark:border-zinc-800 last:border-0">
    <span className="text-slate-500 dark:text-zinc-400 shrink-0">{label}</span>
    <span className={`text-right text-slate-800 dark:text-zinc-100 font-medium break-all ${mono ? 'font-mono' : ''}`}>{children}</span>
  </div>
);

const Section: React.FC<{ title: string; children: React.ReactNode }> = ({ title, children }) => (
  <div className="rounded-lg border border-slate-200 dark:border-zinc-800 p-3">
    <div className="text-[11px] font-bold uppercase tracking-wide text-slate-500 dark:text-zinc-400 mb-1.5">{title}</div>
    <div className="text-xs">{children}</div>
  </div>
);

const dbm = (v: number | null) => (v === null ? '-' : `${v.toFixed(2)} dBm`);

export const OnuDetailModal: React.FC<{
  deviceId: string;
  onu: OnuRow | null;
  state?: OnuStateInfo;
  thresholds: { weak: number; critical: number };
  actions: OnuAction[];
  canAct: boolean;
  actionHint: string;
  historyDays: number;
  initialTab?: 'info' | 'history';
  /** Konfigurasi ONU (ZTE C3xx): 'none' = tidak ditampilkan, 'read' = lihat saja, 'write' = lihat & ubah. */
  configAccess?: 'none' | 'read' | 'write';
  onClose: () => void;
  onAction: (action: OnuAction, onu: OnuRow) => void;
}> = ({ deviceId, onu, state, thresholds, actions, canAct, actionHint, historyDays, initialTab, configAccess = 'none', onClose, onAction }) => {
  const { success, error } = useToast();
  const [days, setDays] = useState(7);
  const [hist, setHist] = useState<OnuHistory | null>(null);
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    if (!onu) return;
    let cancelled = false;
    setLoading(true);
    api.oltMonitor
      .onuHistory(deviceId, onu.key, days)
      .then((r) => !cancelled && setHist(r.data))
      .catch((err) => !cancelled && error('Gagal memuat riwayat ONU', err.message))
      .finally(() => !cancelled && setLoading(false));
    return () => {
      cancelled = true;
    };
  }, [deviceId, onu?.key, days, error]);

  useEffect(() => {
    if (onu && initialTab === 'history') {
      setTimeout(() => document.getElementById('onu-history-section')?.scrollIntoView({ behavior: 'smooth' }), 150);
    }
  }, [onu, initialTab]);

  if (!onu) return null;
  const online = onu.status === 'online';
  const has = (a: OnuAction) => canAct && actions.includes(a);

  const actBtn = (a: OnuAction, icon: React.ReactNode) =>
    has(a) ? (
      <button
        key={a}
        onClick={() => onAction(a, onu)}
        className={`${btnCls} ${ACTION_TEXT[a].destructive ? 'text-rose-600 dark:text-rose-400 border-rose-200 dark:border-rose-900 hover:bg-rose-50 dark:hover:bg-rose-950/30' : ''}`}
      >
        {icon} {ACTION_TEXT[a].label}
      </button>
    ) : null;

  return (
    <Modal
      isOpen={!!onu}
      onClose={onClose}
      title={onu.name || `${onu.pon}:${onu.onuId}`}
      subtitle={`${onu.pon} · ONU ${onu.onuId}${onu.serial ? ` · ${onu.serial}` : ''}`}
      maxWidth="4xl"
    >
      <div className="space-y-3">
        {/* Tindakan */}
        <div className="flex flex-wrap items-center gap-2">
          <span className={`text-[11px] font-bold px-2 py-0.5 rounded ${STATUS_STYLE[onu.status]}`}>{onu.statusText}</span>
          {state?.isNew && (
            <span className="text-[11px] font-bold px-2 py-0.5 rounded bg-sky-100 text-sky-700 dark:bg-sky-900/40 dark:text-sky-300">Baru</span>
          )}
          <div className="flex-1" />
          {actBtn('reboot', <RotateCcw className="w-3.5 h-3.5" />)}
          {actBtn('rename', <Pencil className="w-3.5 h-3.5" />)}
          {actBtn('disable', <Lock className="w-3.5 h-3.5" />)}
          {actBtn('enable', <Unlock className="w-3.5 h-3.5" />)}
          {actBtn('delete', <Trash2 className="w-3.5 h-3.5" />)}
          {onu.serial && (
            <button
              onClick={() => copyToClipboard(onu.serial).then((ok) => (ok ? success('SN disalin', onu.serial) : error('Gagal menyalin')))}
              className={btnCls}
            >
              <Copy className="w-3.5 h-3.5" /> Salin SN
            </button>
          )}
        </div>
        {actionHint && <p className="text-[11px] text-slate-500 dark:text-zinc-400">{actionHint}</p>}

        <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
          <Section title="Sinyal optik">
            <Field label="Rx ONU">
              <span className={rxClass(onu.rxPower, thresholds.weak, thresholds.critical)}>{dbm(onu.rxPower)}</span>
            </Field>
            <Field label="Tx ONU">{dbm(onu.txPower)}</Field>
            <Field label="Rx di OLT">
              <span className={rxClass(onu.oltRxPower, thresholds.weak, thresholds.critical)}>{dbm(onu.oltRxPower)}</span>
            </Field>
            <Field label="Suhu">{onu.temperature === null ? '-' : `${onu.temperature} °C`}</Field>
          </Section>
          <Section title="Koneksi">
            <Field label="Status">{onu.statusText}</Field>
            {online && (
              <Field label="Uptime ONU">
                {(() => {
                  const u = onuUptime(onu, state);
                  if (!u) return '-';
                  return u.exact
                    ? `${fmtOnuUptime(u)} (sejak ${fmtDateTime(u.since)}, ${u.source === 'olt' ? 'dari OLT' : 'dari pemantauan'})`
                    : `${fmtOnuUptime(u)} (sudah online sejak sebelum dipantau, ${fmtDateTime(u.since)})`;
                })()}
              </Field>
            )}
            <Field label="Terakhir online">
              {online ? 'sekarang' : state?.lastOnline ? `${fmtDateTime(state.lastOnline)} (${fmtAgo(state.lastOnline)})` : '-'}
            </Field>
            <Field label="Terakhir offline">{state?.lastOffline ? fmtDateTime(state.lastOffline) : '-'}</Field>
            <Field label="Sebab / waktu down">{onu.lastDown || '-'}</Field>
            <Field label="Pertama terlihat">{state?.firstSeen ? fmtDateTime(state.firstSeen) : '-'}</Field>
          </Section>
          <Section title="Perangkat">
            <Field label="Posisi" mono>
              {onu.pon}:{onu.onuId}
            </Field>
            <Field label="Serial / MAC" mono>
              {onu.serial || '-'}
            </Field>
            <Field label="Tipe">{onu.type || '-'}</Field>
            <Field label="Jarak">{onu.distance === null ? '-' : `${onu.distance} m`}</Field>
            {onu.description && <Field label="Deskripsi">{onu.description}</Field>}
          </Section>
        </div>

        {configAccess !== 'none' && (
          <OnuConfigPanel
            key={onu.key}
            deviceId={deviceId}
            onuKey={onu.key}
            ifIndex={Number(onu.key.split('.')[0])}
            pon={onu.pon}
            canEdit={configAccess === 'write'}
          />
        )}

        <div id="onu-history-section" className="rounded-lg border border-slate-200 dark:border-zinc-800 p-3">
          <div className="flex items-center justify-between mb-2">
            <div className="text-[11px] font-bold uppercase tracking-wide text-slate-500 dark:text-zinc-400 flex items-center gap-1.5">
              <Activity className="w-3.5 h-3.5" /> Riwayat redaman
            </div>
            <select value={days} onChange={(e) => setDays(Number(e.target.value))} className={selectCls}>
              {DAY_OPTIONS.filter((d) => d <= historyDays).map((d) => (
                <option key={d} value={d}>
                  {d === 1 ? '24 jam' : `${d} hari`}
                </option>
              ))}
            </select>
          </div>
          {loading && !hist ? (
            <div className="py-10 flex justify-center">
              <Loader2 className="w-5 h-5 text-sky-500 animate-spin" />
            </div>
          ) : (
            <RxHistoryChart data={hist?.rx || []} weak={thresholds.weak} critical={thresholds.critical} />
          )}
        </div>

        <div className="rounded-lg border border-slate-200 dark:border-zinc-800 p-3">
          <div className="text-[11px] font-bold uppercase tracking-wide text-slate-500 dark:text-zinc-400 mb-2 flex items-center gap-1.5">
            <History className="w-3.5 h-3.5" /> Riwayat status
          </div>
          {!hist?.events.length ? (
            <p className="text-xs text-slate-500 dark:text-zinc-400">Belum ada perubahan status tercatat pada rentang ini.</p>
          ) : (
            <ul className="max-h-56 overflow-auto divide-y divide-slate-100 dark:divide-zinc-800 text-xs">
              {hist.events.map((e, i) => (
                <li key={i} className="py-1.5 flex flex-wrap items-center gap-2">
                  <span className="text-slate-500 dark:text-zinc-400 tabular-nums w-32 shrink-0">{fmtDateTime(e.ts)}</span>
                  {e.from !== 'new' && (
                    <>
                      <span className={`text-[10px] font-bold px-1.5 py-0.5 rounded ${STATUS_STYLE[e.from as keyof typeof STATUS_STYLE] || STATUS_STYLE.unknown}`}>
                        {STATUS_LABEL[e.from] || e.from}
                      </span>
                      <span className="text-slate-400">→</span>
                    </>
                  )}
                  <span className={`text-[10px] font-bold px-1.5 py-0.5 rounded ${STATUS_STYLE[e.to as keyof typeof STATUS_STYLE] || STATUS_STYLE.unknown}`}>
                    {STATUS_LABEL[e.to] || e.to}
                  </span>
                  {e.detail && <span className="text-slate-500 dark:text-zinc-400">{e.detail}</span>}
                </li>
              ))}
            </ul>
          )}
        </div>
      </div>
    </Modal>
  );
};
