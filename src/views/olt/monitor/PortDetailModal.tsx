import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Loader2, RefreshCw, Power, PowerOff, AlertTriangle, Users } from 'lucide-react';
import { api } from '../../../api/client.ts';
import { Modal } from '../../../components/common/Modal.tsx';
import type { PortDetail, PortRow, VlanResponse } from '../monitorTypes.ts';
import { btnCls, fmtBps, fmtTime, fmtUptime, rxClass } from './shared.ts';

const Field: React.FC<{ label: string; children: React.ReactNode; mono?: boolean }> = ({ label, children, mono }) => (
  <div className="flex justify-between gap-3 py-1 border-b border-slate-100 dark:border-zinc-800 last:border-0">
    <span className="text-slate-500 dark:text-zinc-400 shrink-0">{label}</span>
    <span className={`text-right text-slate-800 dark:text-zinc-100 font-medium break-all ${mono ? 'font-mono' : ''}`}>
      {children}
    </span>
  </div>
);

const Section: React.FC<{ title: string; children: React.ReactNode; className?: string }> = ({
  title,
  children,
  className,
}) => (
  <div className={`rounded-lg border border-slate-200 dark:border-zinc-800 p-3 ${className || ''}`}>
    <div className="text-[11px] font-bold uppercase tracking-wide text-slate-500 dark:text-zinc-400 mb-1.5">
      {title}
    </div>
    <div className="text-xs">{children}</div>
  </div>
);

const REFRESH_SEC = 10;
const nf = new Intl.NumberFormat('id-ID');
const fmtCount = (v: string | number | null | undefined) => {
  if (v === null || v === undefined || v === '') return '-';
  try {
    return nf.format(BigInt(v));
  } catch {
    return String(v);
  }
};
const fmtBytes = (v: string | null) => {
  if (v === null) return '-';
  let n = Number(v);
  const u = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];
  let i = 0;
  while (n >= 1024 && i < u.length - 1) {
    n /= 1024;
    i++;
  }
  return `${n.toFixed(i ? 2 : 0)} ${u[i]}`;
};
const fmtSpeed = (m: number | null) => (m ? (m >= 1000 ? `${m / 1000} Gbps` : `${m} Mbps`) : '-');
const normPort = (s: string) => s.toLowerCase().replace(/[^a-z0-9/]/g, '');

const statusBadge = (admin: PortRow['admin'], oper: PortRow['oper']) => {
  if (admin === 'down')
    return (
      <span className="px-1.5 py-0.5 rounded text-[10px] font-bold bg-slate-200 text-slate-600 dark:bg-zinc-700 dark:text-zinc-300">
        nonaktif (admin down)
      </span>
    );
  if (oper === 'up')
    return (
      <span className="px-1.5 py-0.5 rounded text-[10px] font-bold bg-emerald-100 text-emerald-700 dark:bg-emerald-900/40 dark:text-emerald-300">
        up
      </span>
    );
  if (oper === 'down')
    return (
      <span className="px-1.5 py-0.5 rounded text-[10px] font-bold bg-rose-100 text-rose-700 dark:bg-rose-900/40 dark:text-rose-300">
        down
      </span>
    );
  return <span className="text-slate-400">-</span>;
};

/** Detail satu port PON / uplink: status, interface, traffic, error, modul optik, VLAN, ringkasan ONU. */
export const PortDetailModal: React.FC<{
  deviceId: string;
  port: PortRow | null;
  thresholds: { weak: number; critical: number };
  /** Tombol aktif/nonaktif (khusus PON). null = disembunyikan. */
  toggle: { enabled: boolean; hint: string } | null;
  onToggle: (port: PortRow, action: 'enable' | 'disable') => void;
  onShowOnu: (pon: string) => void;
  onClose: () => void;
}> = ({ deviceId, port, thresholds, toggle, onToggle, onShowOnu, onClose }) => {
  const [data, setData] = useState<PortDetail | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [vlans, setVlans] = useState<VlanResponse | null>(null);
  const [vlanErr, setVlanErr] = useState<string | null>(null);
  const token = useRef(0);

  const load = useCallback(async () => {
    if (!port) return;
    const t = ++token.current;
    setLoading(true);
    try {
      const r = await api.oltMonitor.portDetail(deviceId, port.ifIndex, port.name);
      if (t !== token.current) return;
      setData(r.data);
      setErr(null);
    } catch (e: any) {
      if (t === token.current) setErr(e.message);
    } finally {
      if (t === token.current) setLoading(false);
    }
  }, [deviceId, port?.ifIndex, port?.name]);

  useEffect(() => {
    setData(null);
    setErr(null);
    if (!port) return;
    load();
    const iv = window.setInterval(() => document.visibilityState === 'visible' && load(), REFRESH_SEC * 1000);
    return () => window.clearInterval(iv);
  }, [load, port]);

  useEffect(() => {
    if (!port) return;
    let cancelled = false;
    setVlanErr(null);
    api.oltMonitor
      .vlans(deviceId)
      .then((r) => !cancelled && setVlans(r.data))
      .catch((e) => !cancelled && setVlanErr(e.message));
    return () => {
      cancelled = true;
    };
  }, [deviceId, port?.ifIndex, port?.name]);

  if (!port) return null;
  const d = data;
  const admin = d?.admin ?? port.admin;
  const oper = d?.oper ?? port.oper;
  const inBps = d?.inBps ?? port.inBps;
  const outBps = d?.outBps ?? port.outBps;
  const onu = d?.onu ?? port.onu;

  // Keanggotaan VLAN port ini.
  const key = normPort(d?.name || port.name);
  const vp = vlans?.ports.find((p) => (port.ifIndex > 0 && p.ifIndex === port.ifIndex) || normPort(p.port) === key);
  const vTagged = vlans?.vlans.filter((v) => v.tagged.some((p) => normPort(p) === key)) || [];
  const vUntagged = vlans?.vlans.filter((v) => v.untagged.some((p) => normPort(p) === key)) || [];

  const c = d?.counters;
  return (
    <Modal
      isOpen
      onClose={onClose}
      title={`Port ${d?.name || port.name}`}
      subtitle={`${port.kind === 'pon' ? 'Port PON' : 'Port uplink'}${port.ifIndex > 0 ? ` · ifIndex ${port.ifIndex}` : ''}`}
      maxWidth="3xl"
    >
      <div className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2 text-xs">
            {statusBadge(admin, oper)}
            <span className="text-[11px] text-slate-500 dark:text-zinc-400">
              {d ? `dibaca ${fmtTime(d.readAt)}` : ''} · refresh {REFRESH_SEC}s
            </span>
          </div>
          <div className="flex flex-wrap gap-2">
            {port.kind === 'pon' && onu && (
              <button className={btnCls} onClick={() => onShowOnu(onu.pon)}>
                <Users className="w-3.5 h-3.5" /> Lihat ONU
              </button>
            )}
            {toggle &&
              (admin === 'down' ? (
                <button
                  className={btnCls}
                  disabled={!toggle.enabled}
                  title={toggle.hint || undefined}
                  onClick={() => onToggle(port, 'enable')}
                >
                  <Power className="w-3.5 h-3.5 text-emerald-600" /> Aktifkan port
                </button>
              ) : (
                <button
                  className={`${btnCls} text-rose-600 dark:text-rose-400`}
                  disabled={!toggle.enabled}
                  title={toggle.hint || undefined}
                  onClick={() => onToggle(port, 'disable')}
                >
                  <PowerOff className="w-3.5 h-3.5" /> Nonaktifkan port
                </button>
              ))}
            <button className={btnCls} onClick={load} disabled={loading}>
              <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} /> Refresh
            </button>
          </div>
        </div>
        {toggle && !toggle.enabled && toggle.hint && (
          <p className="text-[11px] text-amber-700 dark:text-amber-300">{toggle.hint}</p>
        )}

        {err && (
          <div className="p-3 rounded-lg bg-rose-50 dark:bg-rose-950/30 border border-rose-200 dark:border-rose-900 text-xs text-rose-700 dark:text-rose-300 flex gap-2">
            <AlertTriangle className="w-4 h-4 shrink-0" /> {err}
          </div>
        )}
        {!d && !err && (
          <div className="py-10 flex flex-col items-center gap-2">
            <Loader2 className="w-6 h-6 text-sky-500 animate-spin" />
            <p className="text-xs text-slate-500 dark:text-zinc-400">Membaca detail port...</p>
          </div>
        )}

        {d && (
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
            <Section title="Interface">
              <Field label="Nama">{d.name}</Field>
              {d.descr && d.descr !== d.name && <Field label="Deskripsi">{d.descr}</Field>}
              <Field label="Alias">{d.alias || '-'}</Field>
              <Field label="Tipe">{d.type || '-'}</Field>
              <Field label="Kecepatan">{fmtSpeed(d.speedMbps)}</Field>
              {d.duplex && <Field label="Duplex">{d.duplex}</Field>}
              <Field label="MTU">{d.mtu ?? '-'}</Field>
              <Field label="MAC" mono>
                {d.mac || '-'}
              </Field>
              <Field label="Status berubah">
                {d.lastChangeAgoSec === null ? '-' : `${fmtUptime(d.lastChangeAgoSec)} lalu`}
              </Field>
              {d.extra.map((x) => (
                <Field key={x.label} label={x.label}>
                  {x.value}
                </Field>
              ))}
            </Section>

            <Section title="Traffic">
              <Field label="Masuk saat ini">{fmtBps(inBps)}</Field>
              <Field label="Keluar saat ini">{fmtBps(outBps)}</Field>
              <Field label="Total masuk">{fmtBytes(c?.inOctets ?? null)}</Field>
              <Field label="Total keluar">{fmtBytes(c?.outOctets ?? null)}</Field>
              <Field label="Unicast masuk / keluar">
                {fmtCount(c?.inUcast)} / {fmtCount(c?.outUcast)}
              </Field>
              <Field label="Multicast masuk / keluar">
                {fmtCount(c?.inMcast)} / {fmtCount(c?.outMcast)}
              </Field>
              <Field label="Broadcast masuk / keluar">
                {fmtCount(c?.inBcast)} / {fmtCount(c?.outBcast)}
              </Field>
              {inBps === null && (
                <p className="mt-1 text-[10px] text-slate-500 dark:text-zinc-400">
                  Traffic saat ini muncul setelah pembacaan kedua ({REFRESH_SEC} detik).
                </p>
              )}
            </Section>

            <Section title="Error & discard">
              <Field label="Error masuk / keluar">
                <span
                  className={(c?.inErrors || 0) + (c?.outErrors || 0) > 0 ? 'text-rose-600 dark:text-rose-400' : ''}
                >
                  {fmtCount(c?.inErrors)} / {fmtCount(c?.outErrors)}
                </span>
              </Field>
              <Field label="Discard masuk / keluar">
                {fmtCount(c?.inDiscards)} / {fmtCount(c?.outDiscards)}
              </Field>
              <Field label="Protokol tak dikenal">{fmtCount(c?.inUnknown)}</Field>
              <Field label="FCS error">{fmtCount(c?.fcsErrors)}</Field>
            </Section>

            {d.optical ? (
              <Section title="Modul optik (SFP)">
                <Field label="Daya Tx">{d.optical.txDbm === null ? '-' : `${d.optical.txDbm.toFixed(2)} dBm`}</Field>
                <Field label="Daya Rx">
                  <span
                    className={
                      port.kind === 'uplink' ? rxClass(d.optical.rxDbm, thresholds.weak, thresholds.critical) : ''
                    }
                  >
                    {d.optical.rxDbm === null ? '-' : `${d.optical.rxDbm.toFixed(2)} dBm`}
                  </span>
                </Field>
                <Field label="Suhu">{d.optical.tempC === null ? '-' : `${d.optical.tempC.toFixed(1)} °C`}</Field>
                <Field label="Tegangan">
                  {d.optical.voltageV === null ? '-' : `${d.optical.voltageV.toFixed(2)} V`}
                </Field>
                <Field label="Bias">{d.optical.biasMa === null ? '-' : `${d.optical.biasMa.toFixed(2)} mA`}</Field>
                <Field label="Panjang gelombang">{d.optical.wavelengthNm ? `${d.optical.wavelengthNm} nm` : '-'}</Field>
                <Field label="Rate modul">{d.optical.rateGbps ? `${d.optical.rateGbps} Gbps` : '-'}</Field>
                <Field label="Vendor / PN">
                  {[d.optical.vendor, d.optical.partNumber].filter(Boolean).join(' · ') || '-'}
                </Field>
                <Field label="SN modul" mono>
                  {d.optical.serial || '-'}
                </Field>
              </Section>
            ) : (
              port.kind === 'pon' &&
              onu && (
                <Section title="Ringkasan ONU">
                  <Field label="Online / total">
                    <b className="text-emerald-600 dark:text-emerald-400">{onu.online}</b> / {onu.total}
                  </Field>
                  <Field label="Offline">{onu.offline}</Field>
                  <Field label="LOS">{onu.los}</Field>
                  <Field label="Dying gasp">{onu.dyinggasp}</Field>
                  <Field label="Rata-rata Rx">
                    <span className={rxClass(onu.avgRx, thresholds.weak, thresholds.critical)}>
                      {onu.avgRx === null ? '-' : `${onu.avgRx.toFixed(2)} dBm`}
                    </span>
                  </Field>
                  <Field label="Rx lemah">{onu.weak}</Field>
                </Section>
              )
            )}

            {d.optical && port.kind === 'pon' && onu && (
              <Section title="Ringkasan ONU">
                <Field label="Online / total">
                  <b className="text-emerald-600 dark:text-emerald-400">{onu.online}</b> / {onu.total}
                </Field>
                <Field label="LOS / dying gasp">
                  {onu.los} / {onu.dyinggasp}
                </Field>
                <Field label="Rata-rata Rx">
                  <span className={rxClass(onu.avgRx, thresholds.weak, thresholds.critical)}>
                    {onu.avgRx === null ? '-' : `${onu.avgRx.toFixed(2)} dBm`}
                  </span>
                </Field>
                <Field label="Rx lemah">{onu.weak}</Field>
              </Section>
            )}

            <Section title="VLAN di port ini" className="md:col-span-2">
              {!vlans && !vlanErr && (
                <span className="text-slate-500 dark:text-zinc-400 flex items-center gap-1">
                  <Loader2 className="w-3 h-3 animate-spin" /> Membaca database VLAN...
                </span>
              )}
              {vlanErr && <span className="text-rose-600 dark:text-rose-400">{vlanErr}</span>}
              {vlans && !vlans.supported && (
                <span className="text-slate-500 dark:text-zinc-400">VLAN tidak terbaca lewat SNMP pada OLT ini.</span>
              )}
              {vlans?.supported && (
                <>
                  {vp && (
                    <div className="mb-1.5 flex flex-wrap gap-x-4 gap-y-1 text-slate-600 dark:text-zinc-300">
                      {vp.mode && (
                        <span>
                          Mode: <b>{vp.mode}</b>
                        </span>
                      )}
                      {vp.pvid !== null && (
                        <span>
                          PVID: <b>{vp.pvid}</b>
                        </span>
                      )}
                    </div>
                  )}
                  <Field label={`Tagged (${vTagged.length})`}>
                    {vTagged.length ? vTagged.map((v) => v.vid).join(', ') : vp?.tagged || '-'}
                  </Field>
                  <Field label={`Untagged (${vUntagged.length})`}>
                    {vUntagged.length ? vUntagged.map((v) => v.vid).join(', ') : vp?.untagged || '-'}
                  </Field>
                </>
              )}
            </Section>
          </div>
        )}
        {d && d.warnings.length > 0 && (
          <p className="text-[11px] text-amber-700 dark:text-amber-300">{d.warnings.join(' · ')}</p>
        )}
      </div>
    </Modal>
  );
};
