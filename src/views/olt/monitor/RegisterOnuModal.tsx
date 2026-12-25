import React, { useEffect, useMemo, useState } from 'react';
import { AlertTriangle, CheckCircle2, Eye, EyeOff, Loader2, PlugZap, XCircle } from 'lucide-react';
import { api } from '../../../api/client.ts';
import { Modal } from '../../../components/common/Modal.tsx';
import { useToast } from '../../../components/common/Toast.tsx';
import type { UnregisteredOnu, ZteRegisterOptions, ZteRegisterResult, ZteWanMode } from '../monitorTypes.ts';
import { btnCls, btnPrimaryCls, inputCls } from './shared.ts';

/**
 * Form "Daftarkan ONU" untuk OLT ZTE C3xx: registrasi + T-CONT + GEM port + service-port + service + WAN,
 * semuanya dikirim server lewat SNMP SET (lihat server/olt/monitor/zteRegister.ts).
 */

const NAME_RE = /^[A-Za-z0-9_.\-:/@#]+$/;
const lastDefaultsKey = (deviceId: string) => `olt_register_defaults_${deviceId}`;

interface Defaults {
  type?: string;
  tcontProfile?: string;
  gemUp?: string;
  gemDown?: string;
  vlan?: string;
  serviceName?: string;
  wan?: ZteWanMode;
  vlanProfile?: string;
  save?: boolean;
}

function loadDefaults(deviceId: string): Defaults {
  try {
    return JSON.parse(localStorage.getItem(lastDefaultsKey(deviceId)) || '{}') || {};
  } catch {
    return {};
  }
}

const labelCls = 'block text-[11px] font-semibold text-slate-600 dark:text-zinc-300 mb-1';
const sectionCls = 'rounded-xl border border-slate-200 dark:border-zinc-800 p-3 space-y-3';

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
  const [opt, setOpt] = useState<ZteRegisterOptions | null>(null);
  const [optErr, setOptErr] = useState<string | null>(null);
  const d0 = useMemo(() => loadDefaults(deviceId), [deviceId]);

  const [onuId, setOnuId] = useState('');
  const [type, setType] = useState(d0.type || '');
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [serviceName, setServiceName] = useState(d0.serviceName || 'INET');
  const [tcontProfile, setTcontProfile] = useState(d0.tcontProfile || '');
  const [gemUp, setGemUp] = useState(d0.gemUp || '');
  const [gemDown, setGemDown] = useState(d0.gemDown || '');
  const [vlan, setVlan] = useState(d0.vlan || '');
  const [wan, setWan] = useState<ZteWanMode>(d0.wan || 'pppoe');
  const [vlanProfile, setVlanProfile] = useState(d0.vlanProfile || '');
  const [pppoeUser, setPppoeUser] = useState('');
  const [pppoePass, setPppoePass] = useState('');
  const [showPass, setShowPass] = useState(false);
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
        // Nilai tersimpan dipakai bila masih ada di OLT; bila tidak, ambil pilihan pertama yang masuk akal.
        setType((t) => (t && o.onuTypes.includes(t) ? t : o.onuTypes[0] || 'ALL'));
        setTcontProfile((p) => (p && o.bwProfiles.some((x) => String(x.index) === p) ? p : ''));
        setGemUp((p) => (p && o.trafficProfiles.some((x) => String(x.index) === p) ? p : ''));
        setGemDown((p) => (p && o.trafficProfiles.some((x) => String(x.index) === p) ? p : ''));
        setVlanProfile((p) => (p && o.vlanProfiles.some((x) => x.name === p) ? p : ''));
      })
      .catch((e) => alive && setOptErr(e.message));
    return () => {
      alive = false;
    };
  }, [deviceId, ifIndex, onu.pon]);

  // VLAN profile WAN mengikuti VLAN layanan bila ada profil dengan VLAN yang sama.
  const vlanNum = Number(vlan);
  useEffect(() => {
    if (!opt || !vlanNum) return;
    const cur = opt.vlanProfiles.find((v) => v.name === vlanProfile);
    if (cur && cur.vlan === vlanNum) return;
    const match =
      opt.vlanProfiles.find((v) => v.vlan === vlanNum && /pppoe/i.test(v.name)) ||
      opt.vlanProfiles.find((v) => v.vlan === vlanNum);
    if (match) setVlanProfile(match.name);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [opt, vlanNum]);

  const errors = useMemo(() => {
    const e: string[] = [];
    if (!onuId) e.push('ONU ID');
    if (!type) e.push('Tipe ONU');
    if (!name || name.length > 64 || !NAME_RE.test(name)) e.push('Nama (tanpa spasi, maks 64)');
    if (description && (description.length > 64 || !/^[\x21-\x7e]*$/.test(description)))
      e.push('Deskripsi (tanpa spasi)');
    if (!serviceName || !NAME_RE.test(serviceName)) e.push('Nama layanan');
    if (!tcontProfile) e.push('Profil T-CONT');
    if (!Number.isInteger(vlanNum) || vlanNum < 1 || vlanNum > 4094) e.push('VLAN 1–4094');
    if (wan !== 'none' && !vlanProfile) e.push('VLAN profile WAN');
    if (wan === 'pppoe') {
      if (!pppoeUser || /\s/.test(pppoeUser) || pppoeUser.length > 128) e.push('Username PPPoE');
      if (!pppoePass || /\s/.test(pppoePass) || pppoePass.length > 25) e.push('Password PPPoE (maks 25)');
    }
    return e;
  }, [onuId, type, name, description, serviceName, tcontProfile, vlanNum, wan, vlanProfile, pppoeUser, pppoePass]);

  const profName = (list: { index: number; name: string }[] | undefined, v: string) =>
    list?.find((p) => String(p.index) === v)?.name || '';
  const vp = opt?.vlanProfiles.find((v) => v.name === vlanProfile);
  const vlanMismatch = wan !== 'none' && vp && vlanNum && vp.vlan !== vlanNum;

  /** Pratinjau perintah setara CLI (sama dengan urutan SET di server). */
  const preview = useMemo(() => {
    const pos = onu.pon.replace(/^gpon-olt_/, '');
    const lines = [
      `interface gpon-olt_${pos}`,
      `  onu ${onuId || '?'} type ${type || '?'} sn ${onu.serial}`,
      `interface gpon-onu_${pos}:${onuId || '?'}`,
      `  name ${name || '?'}`,
      ...(description ? [`  description ${description}`] : []),
      `  tcont 1 name ${serviceName} profile ${profName(opt?.bwProfiles, tcontProfile) || '?'}`,
      `  gemport 1 name ${serviceName} tcont 1` +
        (gemUp || gemDown
          ? `  (traffic up ${profName(opt?.trafficProfiles, gemUp) || '-'} / down ${profName(opt?.trafficProfiles, gemDown) || '-'})`
          : ''),
      `  service-port 1 vport 1 user-vlan ${vlan || '?'} vlan ${vlan || '?'}`,
      `pon-onu-mng gpon-onu_${pos}:${onuId || '?'}`,
      `  service ${serviceName} gemport 1 vlan ${vlan || '?'}`,
    ];
    if (wan === 'pppoe')
      lines.push(
        `  wan-ip 1 mode pppoe username ${pppoeUser || '?'} password *** vlan-profile ${vlanProfile || '?'} host 1`
      );
    if (wan === 'dhcp') lines.push(`  wan-ip 1 mode dhcp vlan-profile ${vlanProfile || '?'} host 1`);
    if (save) lines.push('write');
    return lines.join('\n');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    onu,
    onuId,
    type,
    name,
    description,
    serviceName,
    tcontProfile,
    gemUp,
    gemDown,
    vlan,
    wan,
    pppoeUser,
    vlanProfile,
    save,
    opt,
  ]);

  const submit = async () => {
    if (errors.length || busy) return;
    setBusy(true);
    setResult(null);
    try {
      const r = await api.oltMonitor.register(deviceId, {
        ifIndex,
        onuId: Number(onuId),
        sn: onu.serial,
        type,
        name,
        description: description || undefined,
        tcontProfile: Number(tcontProfile),
        gemUpProfile: gemUp ? Number(gemUp) : undefined,
        gemDownProfile: gemDown ? Number(gemDown) : undefined,
        vlan: vlanNum,
        serviceName,
        wan,
        vlanProfile: wan === 'none' ? undefined : vlanProfile,
        pppoeUser: wan === 'pppoe' ? pppoeUser : undefined,
        pppoePass: wan === 'pppoe' ? pppoePass : undefined,
        save,
      });
      setResult(r.data);
      const defaults: Defaults = { type, tcontProfile, gemUp, gemDown, vlan, serviceName, wan, vlanProfile, save };
      localStorage.setItem(lastDefaultsKey(deviceId), JSON.stringify(defaults));
      if (r.data.ok) {
        success('ONU terdaftar', `${r.data.pon}:${onuId} ${name}`);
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

  return (
    <Modal
      isOpen
      onClose={busy ? () => undefined : onClose}
      title="Daftarkan ONU"
      subtitle={`${deviceName} · ${onu.pon} · ${onu.serial}${onu.type ? ` · ${onu.type}` : ''}`}
      maxWidth="3xl"
    >
      {optErr ? (
        <div className="p-3 rounded-lg bg-rose-50 dark:bg-rose-950/30 border border-rose-200 dark:border-rose-900 text-xs text-rose-700 dark:text-rose-300 flex gap-2">
          <AlertTriangle className="w-4 h-4 shrink-0" /> {optErr}
        </div>
      ) : !opt ? (
        <div className="py-12 flex flex-col items-center gap-2">
          <Loader2 className="w-5 h-5 text-sky-500 animate-spin" />
          <p className="text-xs text-slate-500 dark:text-zinc-400">
            Membaca ONU ID kosong, profil, dan VLAN profile dari OLT...
          </p>
        </div>
      ) : result ? (
        <ResultView result={result} onClose={onClose} onRetry={() => setResult(null)} />
      ) : (
        <div className="space-y-3 text-xs">
          {opt.bridgeCard === null && (
            <div className="p-2.5 rounded-lg bg-amber-50 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-900 text-amber-800 dark:text-amber-200 flex gap-2">
              <AlertTriangle className="w-4 h-4 shrink-0" />
              Indeks service-port slot ini belum terdeteksi (belum ada ONU dengan service-port di slot ini). Registrasi
              akan ditolak; daftarkan satu ONU lewat CLI terlebih dahulu.
            </div>
          )}

          <div className={sectionCls}>
            <p className="text-[11px] font-bold uppercase tracking-wide text-slate-500 dark:text-zinc-400">ONU</p>
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
              <div>
                <label className={labelCls}>Port PON</label>
                <input value={onu.pon} disabled className={`${inputCls} font-mono opacity-80`} />
              </div>
              <div>
                <label className={labelCls}>ONU ID</label>
                <select value={onuId} onChange={(e) => setOnuId(e.target.value)} className={inputCls}>
                  {opt.freeIds.map((i) => (
                    <option key={i} value={i}>
                      {i}
                    </option>
                  ))}
                </select>
              </div>
              <div className="col-span-2">
                <label className={labelCls}>Serial Number</label>
                <input value={onu.serial} disabled className={`${inputCls} font-mono opacity-80`} />
              </div>
              <div>
                <label className={labelCls}>Tipe ONU (profil OLT)</label>
                <input
                  list="olt-reg-types"
                  value={type}
                  onChange={(e) => setType(e.target.value.trim())}
                  className={inputCls}
                />
                <datalist id="olt-reg-types">
                  {opt.onuTypes.map((t) => (
                    <option key={t} value={t} />
                  ))}
                </datalist>
              </div>
              <div className="col-span-2 sm:col-span-3">
                <label className={labelCls}>Nama ONU *</label>
                <input
                  value={name}
                  onChange={(e) => setName(e.target.value.replace(/\s/g, '_'))}
                  placeholder="mis. ODP01_namapelanggan"
                  maxLength={64}
                  className={inputCls}
                  autoFocus
                />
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

          <div className={sectionCls}>
            <p className="text-[11px] font-bold uppercase tracking-wide text-slate-500 dark:text-zinc-400">Layanan</p>
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
              <div>
                <label className={labelCls}>Nama layanan</label>
                <input
                  value={serviceName}
                  onChange={(e) => setServiceName(e.target.value.trim())}
                  className={inputCls}
                />
              </div>
              <div>
                <label className={labelCls}>VLAN *</label>
                <input
                  value={vlan}
                  onChange={(e) => setVlan(e.target.value.replace(/\D/g, '').slice(0, 4))}
                  inputMode="numeric"
                  placeholder="1–4094"
                  className={inputCls}
                />
              </div>
              <div className="col-span-2">
                <label className={labelCls}>Profil T-CONT (bandwidth) *</label>
                <select value={tcontProfile} onChange={(e) => setTcontProfile(e.target.value)} className={inputCls}>
                  <option value="">— pilih —</option>
                  {opt.bwProfiles.map((p) => (
                    <option key={p.index} value={p.index}>
                      {p.name}
                    </option>
                  ))}
                </select>
              </div>
              <div className="col-span-2">
                <label className={labelCls}>GEM traffic upstream</label>
                <select value={gemUp} onChange={(e) => setGemUp(e.target.value)} className={inputCls}>
                  <option value="">(tidak dibatasi)</option>
                  {opt.trafficProfiles.map((p) => (
                    <option key={p.index} value={p.index}>
                      {p.name}
                    </option>
                  ))}
                </select>
              </div>
              <div className="col-span-2">
                <label className={labelCls}>GEM traffic downstream</label>
                <select value={gemDown} onChange={(e) => setGemDown(e.target.value)} className={inputCls}>
                  <option value="">(tidak dibatasi)</option>
                  {opt.trafficProfiles.map((p) => (
                    <option key={p.index} value={p.index}>
                      {p.name}
                    </option>
                  ))}
                </select>
              </div>
            </div>
          </div>

          <div className={sectionCls}>
            <div className="flex flex-wrap items-center gap-2">
              <p className="text-[11px] font-bold uppercase tracking-wide text-slate-500 dark:text-zinc-400 mr-auto">
                WAN (OMCI)
              </p>
              {(['pppoe', 'dhcp', 'none'] as ZteWanMode[]).map((m) => (
                <button
                  key={m}
                  type="button"
                  onClick={() => setWan(m)}
                  className={`px-2.5 py-1 rounded-lg border text-[11px] font-semibold ${
                    wan === m
                      ? 'bg-sky-600 border-sky-600 text-white'
                      : 'border-slate-300 dark:border-zinc-700 text-slate-600 dark:text-zinc-300'
                  }`}
                >
                  {m === 'pppoe' ? 'PPPoE' : m === 'dhcp' ? 'DHCP' : 'Tanpa WAN (bridge)'}
                </button>
              ))}
            </div>
            {wan !== 'none' && (
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
                <div className="col-span-2">
                  <label className={labelCls}>VLAN profile *</label>
                  <select value={vlanProfile} onChange={(e) => setVlanProfile(e.target.value)} className={inputCls}>
                    <option value="">— pilih —</option>
                    {opt.vlanProfiles.map((v) => (
                      <option key={v.name} value={v.name}>
                        {v.name} (VLAN {v.vlan})
                      </option>
                    ))}
                  </select>
                  {vlanMismatch && (
                    <p className="mt-1 text-[10px] text-amber-600 dark:text-amber-400">
                      VLAN profile ini memakai VLAN {vp!.vlan}, berbeda dari VLAN layanan {vlanNum}.
                    </p>
                  )}
                </div>
                {wan === 'pppoe' && (
                  <>
                    <div>
                      <label className={labelCls}>Username PPPoE *</label>
                      <input
                        value={pppoeUser}
                        onChange={(e) => setPppoeUser(e.target.value.trim())}
                        autoComplete="off"
                        className={inputCls}
                      />
                    </div>
                    <div>
                      <label className={labelCls}>Password PPPoE *</label>
                      <div className="relative">
                        <input
                          type={showPass ? 'text' : 'password'}
                          value={pppoePass}
                          onChange={(e) => setPppoePass(e.target.value.trim())}
                          autoComplete="new-password"
                          maxLength={25}
                          className={`${inputCls} pr-8`}
                        />
                        <button
                          type="button"
                          onClick={() => setShowPass((v) => !v)}
                          className="absolute right-2 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-600"
                          aria-label={showPass ? 'Sembunyikan password' : 'Tampilkan password'}
                        >
                          {showPass ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                        </button>
                      </div>
                    </div>
                  </>
                )}
              </div>
            )}
          </div>

          <details className="rounded-xl border border-slate-200 dark:border-zinc-800">
            <summary className="px-3 py-2 cursor-pointer text-[11px] font-semibold text-slate-600 dark:text-zinc-300">
              Pratinjau perintah (setara CLI, dikirim lewat SNMP)
            </summary>
            <pre className="px-3 pb-3 text-[11px] font-mono whitespace-pre-wrap text-slate-700 dark:text-zinc-300">
              {preview}
            </pre>
          </details>

          <label className="flex items-start gap-2 text-[11px] text-slate-600 dark:text-zinc-300">
            <input type="checkbox" checked={save} onChange={(e) => setSave(e.target.checked)} className="mt-0.5" />
            <span>
              Simpan konfigurasi OLT ke flash setelah berhasil (<span className="font-mono">write</span>). Tanpa ini
              konfigurasi aktif tetapi hilang bila OLT restart sebelum disimpan.
            </span>
          </label>

          <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
            {errors.length > 0 && (
              <span className="mr-auto text-[11px] text-slate-500 dark:text-zinc-400">
                Lengkapi: {errors.join(', ')}
              </span>
            )}
            <button onClick={onClose} disabled={busy} className={btnCls}>
              Batal
            </button>
            <button
              onClick={submit}
              disabled={busy || errors.length > 0 || opt.bridgeCard === null}
              className={btnPrimaryCls}
            >
              {busy ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <PlugZap className="w-3.5 h-3.5" />}
              {busy ? 'Mengirim ke OLT...' : 'Daftarkan ONU'}
            </button>
          </div>
        </div>
      )}
    </Modal>
  );
}

function ResultView({
  result,
  onClose,
  onRetry,
}: {
  result: ZteRegisterResult;
  onClose: () => void;
  onRetry: () => void;
}) {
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
            ? 'ONU berhasil didaftarkan. ONU akan sinkron (syncMib) lalu online; WAN biasanya terhubung dalam ±15–60 detik.'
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
              {s.ok && (s.attempt ?? 0) > 0 && (
                <span className="ml-1 text-[10px] text-slate-400">(jalur alternatif)</span>
              )}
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
