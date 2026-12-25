import React, { useState } from 'react';
import { AlertTriangle, Eye, EyeOff } from 'lucide-react';
import type {
  ZteGem,
  ZteItemKind,
  ZteOnuService,
  ZteRegisterOptions,
  ZteServicePort,
  ZteTcont,
  ZteWan,
  ZteWanMode,
} from '../monitorTypes.ts';
import { inputCls } from './shared.ts';

/**
 * Form item konfigurasi ONU ZTE C3xx (T-CONT, GEM port, service-port, service ONU, WAN), dipakai
 * form registrasi dan editor konfigurasi di detail ONU. Validasi akhir tetap di server.
 */

export const MAX_ITEM_ID = 8;
export const NAME_RE = /^[A-Za-z0-9_.\-:/@#]+$/;
const VISIBLE_RE = /^[\x21-\x7e]+$/;

export const KIND_LABEL: Record<ZteItemKind, string> = {
  tcont: 'T-CONT',
  gem: 'GEM port',
  servicePort: 'Service-port',
  service: 'Service ONU',
  wan: 'WAN',
};

export interface CfgLists {
  tconts: ZteTcont[];
  gems: ZteGem[];
  servicePorts: ZteServicePort[];
  services: ZteOnuService[];
  wans: ZteWan[];
}

export const labelCls = 'block text-[11px] font-semibold text-slate-600 dark:text-zinc-300 mb-1';
const smallInput = inputCls.replace('px-3 py-2 text-sm', 'px-2.5 py-1.5 text-xs');

export function nextId(list: { id: number }[]): number {
  for (let i = 1; i <= MAX_ITEM_ID; i++) if (!list.some((x) => x.id === i)) return i;
  return 0;
}

export function profName(list: { index: number; name: string }[] | undefined, v: number | null | undefined): string {
  return (v && list?.find((p) => p.index === v)?.name) || '';
}

export function isValidIp(ip: string): boolean {
  const p = ip.trim().split('.');
  return p.length === 4 && p.every((x) => /^\d{1,3}$/.test(x) && Number(x) <= 255);
}

export function sameSubnet(ip: string, gw: string, prefix: number): boolean {
  if (!isValidIp(ip) || !isValidIp(gw) || !(prefix >= 0 && prefix <= 32)) return false;
  const n = (s: string) => s.split('.').reduce((a, x) => a * 256 + Number(x), 0);
  const size = 2 ** (32 - prefix);
  return Math.floor(n(ip) / size) === Math.floor(n(gw) / size);
}

/** Masalah per item (tampil di bawah form; server memvalidasi ulang). */
export function itemProblems(kind: ZteItemKind, it: any, lists: CfgLists, opts: { requirePassword?: boolean } = {}): string[] {
  const e: string[] = [];
  const vlanOk = (n: number) => Number.isInteger(n) && n >= 1 && n <= 4094;
  if (!(it.id >= 1 && it.id <= MAX_ITEM_ID)) e.push('ID');
  switch (kind) {
    case 'tcont':
      if (!it.name || !NAME_RE.test(it.name)) e.push('nama (tanpa spasi)');
      if (!it.profile) e.push('bandwidth profile');
      break;
    case 'gem':
      if (!it.name || !NAME_RE.test(it.name)) e.push('nama (tanpa spasi)');
      if (!lists.tconts.some((t) => t.id === it.tcont)) e.push('T-CONT');
      break;
    case 'servicePort':
      if (!lists.gems.some((g) => g.id === it.vport)) e.push('vport (GEM)');
      if (!vlanOk(it.userVlan)) e.push('User VLAN');
      if (!vlanOk(it.cvlan)) e.push('C-VLAN');
      if (it.svlan !== null && !vlanOk(it.svlan)) e.push('S-VID');
      if (it.description && !VISIBLE_RE.test(it.description)) e.push('deskripsi (tanpa spasi)');
      break;
    case 'service':
      if (!it.name || !NAME_RE.test(it.name)) e.push('service name (tanpa spasi)');
      if (!lists.gems.some((g) => g.id === it.gem)) e.push('GEM-Port');
      if (!lists.servicePorts.some((s) => s.userVlan === it.vlan)) e.push('VLAN');
      break;
    case 'wan':
      if (!it.vlanProfile) e.push('VLAN profile');
      if (!(it.host >= 1 && it.host <= 255)) e.push('IP host');
      if (it.mode === 'pppoe') {
        if (!it.pppoeUser || !VISIBLE_RE.test(it.pppoeUser)) e.push('username PPPoE');
        if ((opts.requirePassword ?? true) || it.pppoePass)
          if (!it.pppoePass || !VISIBLE_RE.test(it.pppoePass) || it.pppoePass.length > 25) e.push('password PPPoE (maks 25)');
      }
      if (it.mode === 'static') {
        if (!it.ipProfile) e.push('IP profile');
        if (!it.ip || !isValidIp(it.ip)) e.push('alamat IP');
        if (!(it.prefix >= 1 && it.prefix <= 32)) e.push('prefix');
      }
      break;
  }
  return e;
}

/* ------------------------------ default item baru ------------------------------ */

export function newTcont(lists: CfgLists, profile = 0): ZteTcont {
  const id = nextId(lists.tconts);
  return { id, name: id === 1 ? 'INET' : `TCONT${id}`, profile };
}
export function newGem(lists: CfgLists, up: number | null = null, down: number | null = null): ZteGem {
  const id = nextId(lists.gems);
  const free = lists.tconts.find((t) => !lists.gems.some((g) => g.tcont === t.id));
  return { id, name: id === 1 ? 'INET' : `GEM${id}`, tcont: free?.id ?? lists.tconts[0]?.id ?? 1, up, down };
}
export function newServicePort(lists: CfgLists, vlan = 0): ZteServicePort {
  const id = nextId(lists.servicePorts);
  const freeGem = lists.gems.find((g) => !lists.servicePorts.some((s) => s.vport === g.id));
  return { id, vport: freeGem?.id ?? id, description: '', userVlan: vlan, cvlan: vlan, svlan: null };
}
export function newService(lists: CfgLists): ZteOnuService {
  const id = nextId(lists.services);
  const sp = lists.servicePorts.find((s) => !lists.services.some((x) => x.vlan === s.userVlan));
  return { id, name: id === 1 ? 'INET' : `SVC${id}`, gem: sp?.vport ?? lists.gems[0]?.id ?? 1, vlan: sp?.userVlan ?? 0 };
}
export function newWan(lists: CfgLists, opt: ZteRegisterOptions | null, mode: ZteWanMode = 'pppoe'): ZteWan {
  const id = nextId(lists.wans);
  let host = 1;
  while (lists.wans.some((w) => w.host === host) && host < 255) host++;
  const vlan = lists.services[lists.wans.length]?.vlan ?? lists.services[0]?.vlan ?? 0;
  return { id, mode, vlanProfile: pickVlanProfile(opt, vlan) || '', host, pppoeUser: '', pppoePass: '' };
}

/** VLAN profile yang VLAN-nya sama (utamakan nama berisi PPPoE untuk mode PPPoE). */
export function pickVlanProfile(opt: ZteRegisterOptions | null, vlan: number, mode: ZteWanMode = 'pppoe'): string {
  if (!opt || !vlan) return '';
  const same = opt.vlanProfiles.filter((v) => v.vlan === vlan);
  return (
    (mode === 'pppoe' ? same.find((v) => /pppoe/i.test(v.name)) : same.find((v) => !/pppoe/i.test(v.name)))?.name ||
    same[0]?.name ||
    ''
  );
}

/* ------------------------------ editor per item ------------------------------ */

const Field: React.FC<{ label: string; children: React.ReactNode; className?: string }> = ({ label, children, className }) => (
  <div className={className}>
    <label className={labelCls}>{label}</label>
    {children}
  </div>
);

function IdSelect({
  value,
  used,
  disabled,
  onChange,
}: {
  value: number;
  used: number[];
  disabled?: boolean;
  onChange: (v: number) => void;
}) {
  return (
    <select value={value} disabled={disabled} onChange={(e) => onChange(Number(e.target.value))} className={smallInput}>
      {Array.from({ length: MAX_ITEM_ID }, (_, i) => i + 1)
        .filter((i) => i === value || !used.includes(i))
        .map((i) => (
          <option key={i} value={i}>
            {i}
          </option>
        ))}
    </select>
  );
}

const vlanInput = (v: number | null, on: (n: number | null) => void, placeholder = '1–4094') => (
  <input
    value={v ?? ''}
    onChange={(e) => {
      const t = e.target.value.replace(/\D/g, '').slice(0, 4);
      on(t ? Number(t) : null);
    }}
    inputMode="numeric"
    placeholder={placeholder}
    className={smallInput}
  />
);

export interface ItemEditorProps {
  kind: ZteItemKind;
  value: any;
  onChange: (v: any) => void;
  opt: ZteRegisterOptions;
  lists: CfgLists;
  /** ID tidak bisa diubah (item sudah ada di OLT). */
  lockId?: boolean;
  /** WAN yang sudah ada: password boleh kosong (tidak diubah). */
  existingPassword?: boolean;
}

export function ItemEditor({ kind, value, onChange, opt, lists, lockId, existingPassword }: ItemEditorProps) {
  const set = (patch: any) => onChange({ ...value, ...patch });
  const usedIds = (lists[(kind === 'servicePort' ? 'servicePorts' : `${kind}s`) as keyof CfgLists] as { id: number }[])
    .map((x) => x.id)
    .filter((i) => i !== value.id);
  const idField = (label: string) => (
    <Field label={label}>
      <IdSelect value={value.id} used={usedIds} disabled={lockId} onChange={(id) => set({ id })} />
    </Field>
  );
  if (kind === 'tcont') {
    return (
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
        <Field label="Nama">
          <input value={value.name} onChange={(e) => set({ name: e.target.value.replace(/\s/g, '') })} className={smallInput} />
        </Field>
        {idField('TCONT ID')}
        <Field label="Bandwidth Profile" className="col-span-2">
          <select value={value.profile || ''} onChange={(e) => set({ profile: Number(e.target.value) })} className={smallInput}>
            <option value="">— pilih —</option>
            {opt.bwProfiles.map((p) => (
              <option key={p.index} value={p.index}>
                {p.name}
              </option>
            ))}
          </select>
        </Field>
      </div>
    );
  }
  if (kind === 'gem') {
    const traffic = (v: number | null, on: (n: number | null) => void) => (
      <select value={v ?? ''} onChange={(e) => on(e.target.value ? Number(e.target.value) : null)} className={smallInput}>
        <option value="">(default)</option>
        {opt.trafficProfiles
          .filter((p) => p.name.toLowerCase() !== 'default')
          .map((p) => (
            <option key={p.index} value={p.index}>
              {p.name}
            </option>
          ))}
      </select>
    );
    return (
      <div className="grid grid-cols-2 sm:grid-cols-5 gap-2">
        <Field label="Nama">
          <input value={value.name} onChange={(e) => set({ name: e.target.value.replace(/\s/g, '') })} className={smallInput} />
        </Field>
        {idField('GEMPORT ID')}
        <Field label="T-CONT">
          <select value={value.tcont} onChange={(e) => set({ tcont: Number(e.target.value) })} className={smallInput}>
            {!lists.tconts.some((t) => t.id === value.tcont) && <option value={value.tcont}>— pilih —</option>}
            {lists.tconts.map((t) => (
              <option key={t.id} value={t.id}>
                {t.id} · {t.name}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Downstream Profile">{traffic(value.down, (down) => set({ down }))}</Field>
        <Field label="Upstream Profile">{traffic(value.up, (up) => set({ up }))}</Field>
      </div>
    );
  }
  if (kind === 'servicePort') {
    return (
      <div className="grid grid-cols-2 sm:grid-cols-6 gap-2">
        {idField('ID Service Port')}
        <Field label="vport (GEM-Port)">
          <select value={value.vport} onChange={(e) => set({ vport: Number(e.target.value) })} className={smallInput}>
            {!lists.gems.some((g) => g.id === value.vport) && <option value={value.vport}>— pilih —</option>}
            {lists.gems.map((g) => (
              <option key={g.id} value={g.id}>
                {g.id} · {g.name}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Description">
          <input
            value={value.description}
            onChange={(e) => set({ description: e.target.value.replace(/\s/g, '_').slice(0, 32) })}
            className={smallInput}
          />
        </Field>
        <Field label="User VLAN">
          {vlanInput(value.userVlan || null, (n) =>
            // C-VLAN mengikuti User VLAN selama sebelumnya sama (pola umum: user-vlan V vlan V).
            set({ userVlan: n ?? 0, cvlan: value.cvlan === value.userVlan || !value.cvlan ? (n ?? 0) : value.cvlan })
          )}
        </Field>
        <Field label="C-VLAN">{vlanInput(value.cvlan || null, (n) => set({ cvlan: n ?? 0 }))}</Field>
        <Field label="S-VID (opsional)">{vlanInput(value.svlan, (n) => set({ svlan: n }), 'kosong')}</Field>
      </div>
    );
  }
  if (kind === 'service') {
    return (
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
        <Field label="Service Name">
          <input value={value.name} onChange={(e) => set({ name: e.target.value.replace(/\s/g, '') })} className={smallInput} />
        </Field>
        <Field label="GEM-Port">
          <select value={value.gem} onChange={(e) => set({ gem: Number(e.target.value) })} className={smallInput}>
            {!lists.gems.some((g) => g.id === value.gem) && <option value={value.gem}>— pilih —</option>}
            {lists.gems.map((g) => (
              <option key={g.id} value={g.id}>
                {g.id} · {g.name}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Service mode">
          <input value="vlan" disabled className={`${smallInput} opacity-70`} />
        </Field>
        <Field label="VLAN (dari service-port)">
          <select value={value.vlan || ''} onChange={(e) => set({ vlan: Number(e.target.value) })} className={smallInput}>
            <option value="">— pilih —</option>
            {[...new Set(lists.servicePorts.map((s) => s.userVlan).filter(Boolean))].map((v) => (
              <option key={v} value={v}>
                {v}
              </option>
            ))}
          </select>
        </Field>
      </div>
    );
  }
  return <WanEditor value={value} set={set} opt={opt} idField={idField('ID WAN')} existingPassword={existingPassword} />;
}

function WanEditor({
  value,
  set,
  opt,
  idField,
  existingPassword,
}: {
  value: ZteWan;
  set: (p: Partial<ZteWan>) => void;
  opt: ZteRegisterOptions;
  idField: React.ReactNode;
  existingPassword?: boolean;
}) {
  const [show, setShow] = useState(false);
  const ipp = opt.ipProfiles.find((p) => p.name === value.ipProfile);
  const subnetWarn =
    value.mode === 'static' && ipp?.gateway && value.ip && isValidIp(value.ip) && value.prefix
      ? !sameSubnet(value.ip, ipp.gateway, value.prefix)
      : false;
  return (
    <div className="space-y-2">
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
        {idField}
        <Field label="Mode">
          <select value={value.mode} onChange={(e) => set({ mode: e.target.value as ZteWanMode })} className={smallInput}>
            <option value="pppoe">PPPoE</option>
            <option value="static">Static</option>
            <option value="dhcp">DHCP</option>
          </select>
        </Field>
        <Field label="VLAN Profile">
          <select value={value.vlanProfile} onChange={(e) => set({ vlanProfile: e.target.value })} className={smallInput}>
            <option value="">— pilih —</option>
            {opt.vlanProfiles.map((v) => (
              <option key={v.name} value={v.name}>
                {v.name} (VLAN {v.vlan})
              </option>
            ))}
          </select>
        </Field>
        <Field label="IP host">
          <select value={value.host} onChange={(e) => set({ host: Number(e.target.value) })} className={smallInput}>
            {Array.from({ length: 8 }, (_, i) => i + 1).map((i) => (
              <option key={i} value={i}>
                {i}
              </option>
            ))}
          </select>
        </Field>
      </div>
      {value.mode === 'pppoe' && (
        <div className="grid grid-cols-2 gap-2">
          <Field label="Username PPPoE">
            <input
              value={value.pppoeUser || ''}
              onChange={(e) => set({ pppoeUser: e.target.value.trim() })}
              autoComplete="off"
              className={smallInput}
            />
          </Field>
          <Field label={existingPassword ? 'Password PPPoE (kosong = tidak diubah)' : 'Password PPPoE'}>
            <div className="relative">
              <input
                type={show ? 'text' : 'password'}
                value={value.pppoePass || ''}
                onChange={(e) => set({ pppoePass: e.target.value.trim() })}
                autoComplete="new-password"
                maxLength={25}
                placeholder={existingPassword ? '••••••' : ''}
                className={`${smallInput} pr-8`}
              />
              <button
                type="button"
                onClick={() => setShow((v) => !v)}
                className="absolute right-2 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-600"
                aria-label={show ? 'Sembunyikan password' : 'Tampilkan password'}
              >
                {show ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
              </button>
            </div>
          </Field>
        </div>
      )}
      {value.mode === 'static' && (
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
          <Field label="IP Profile (gateway/DNS)" className="col-span-2">
            <select value={value.ipProfile || ''} onChange={(e) => set({ ipProfile: e.target.value })} className={smallInput}>
              <option value="">— pilih —</option>
              {opt.ipProfiles.map((p) => (
                <option key={p.name} value={p.name}>
                  {p.name}
                  {p.gateway ? ` (gateway ${p.gateway})` : ''}
                </option>
              ))}
            </select>
          </Field>
          <Field label="Alamat IP">
            <input
              value={value.ip || ''}
              onChange={(e) => set({ ip: e.target.value.replace(/[^\d.]/g, '').slice(0, 15) })}
              placeholder="10.0.0.2"
              className={smallInput}
            />
          </Field>
          <Field label="Prefix (mask)">
            <select value={value.prefix || ''} onChange={(e) => set({ prefix: Number(e.target.value) })} className={smallInput}>
              <option value="">— pilih —</option>
              {Array.from({ length: 31 }, (_, i) => 32 - i).map((p) => (
                <option key={p} value={p}>
                  /{p}
                </option>
              ))}
            </select>
          </Field>
          {subnetWarn && (
            <p className="col-span-2 sm:col-span-4 text-[10px] text-amber-600 dark:text-amber-400 flex items-center gap-1">
              <AlertTriangle className="w-3 h-3" /> IP tidak satu subnet dengan gateway {ipp!.gateway}: OLT kemungkinan menolak
              (CommitFailed).
            </p>
          )}
        </div>
      )}
    </div>
  );
}

/** Ringkasan satu baris item (daftar konfigurasi). */
export function itemSummary(kind: ZteItemKind, it: any, opt: ZteRegisterOptions | null): string {
  switch (kind) {
    case 'tcont':
      return `tcont ${it.id} name ${it.name} profile ${profName(opt?.bwProfiles, it.profile) || `#${it.profile}`}`;
    case 'gem':
      return (
        `gemport ${it.id} name ${it.name} tcont ${it.tcont}` +
        (it.up || it.down
          ? ` · up ${profName(opt?.trafficProfiles, it.up) || 'default'} / down ${profName(opt?.trafficProfiles, it.down) || 'default'}`
          : '')
      );
    case 'servicePort':
      return `service-port ${it.id} vport ${it.vport} user-vlan ${it.userVlan || '?'} vlan ${it.cvlan || '?'}${
        it.svlan ? ` svlan ${it.svlan}` : ''
      }${it.description ? ` description ${it.description}` : ''}`;
    case 'service':
      return `service ${it.name} gemport ${it.gem} vlan ${it.vlan || '?'}`;
    case 'wan':
      return it.mode === 'pppoe'
        ? `wan-ip ${it.id} mode pppoe username ${it.pppoeUser || '?'} vlan-profile ${it.vlanProfile || '?'} host ${it.host}`
        : it.mode === 'static'
          ? `wan-ip ${it.id} mode static ip-profile ${it.ipProfile || '?'} ip ${it.ip || '?'}/${it.prefix || '?'} vlan-profile ${it.vlanProfile || '?'} host ${it.host}`
          : `wan-ip ${it.id} mode dhcp vlan-profile ${it.vlanProfile || '?'} host ${it.host}`;
  }
}
