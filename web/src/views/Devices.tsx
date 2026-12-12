import { useMemo, useState, type ReactNode } from 'react';
import type { ClientState, Snapshot } from '../../../shared/model.ts';
import { fmtAgo } from '../lib/format.ts';

type Filter = 'all' | 'wifi' | 'wired' | 'offline' | 'weak';
type SortKey = 'group' | 'name' | 'ip' | 'conn' | 'signal' | 'link';
const WEAK = 40;

const bandClass = (b: string | null) => (b?.startsWith('6') ? 'b6' : b?.startsWith('5') ? 'b5' : b?.startsWith('2') ? 'b24' : 'bx');
const ipNum = (ip: string | null) => (ip ? ip.split('.').reduce((n, p) => n * 256 + (Number(p) || 0), 0) : Infinity);

/** One row per device; a box with several cables (bonded NICs share an IP and map node) shows once. */
interface Row extends ClientState {
  macs: string[];
}

function mergeLinks(list: ClientState[]): Row[] {
  const out: Row[] = [];
  const byNode = new Map<string, Row>();
  for (const c of list) {
    const key = c.node && c.ip ? `${c.node}|${c.ip}` : null;
    const prev = key ? byNode.get(key) : undefined;
    if (prev) {
      prev.macs.push(c.mac);
      prev.online ||= c.online;
      continue;
    }
    const row: Row = { ...c, macs: [c.mac] };
    if (key) byNode.set(key, row);
    out.push(row);
  }
  return out;
}

export function DevicesView({ snap, now, onSelect }: { snap: Snapshot; now: number; onSelect: (id: string) => void }) {
  const [q, setQ] = useState('');
  const [filter, setFilter] = useState<Filter>('all');
  const [sort, setSort] = useState<{ key: SortKey; dir: 1 | -1 }>({ key: 'group', dir: 1 });
  const all = useMemo(() => mergeLinks(snap.clients), [snap.clients]);
  const groupOrder = useMemo(() => [...new Set(snap.clients.map((c) => c.group))], [snap.clients]);
  const extName = useMemo(() => new Map(snap.clients.filter((c) => c.extender).map((c) => [c.mac, c.name])), [snap.clients]);
  const online = all.filter((c) => c.online);
  const wifi = online.filter((c) => c.conn === 'wifi');
  const bands = useMemo(() => {
    const m = new Map<string, number>();
    for (const c of wifi) m.set(c.band ?? '?', (m.get(c.band ?? '?') ?? 0) + 1);
    return [...m.entries()].sort((a, b) => a[0].localeCompare(b[0]));
  }, [wifi]);
  const weak = wifi.filter((c) => c.signal != null && c.signal < WEAK);

  const shown = all.filter((c) => {
    if (filter === 'wifi' && (c.conn !== 'wifi' || !c.online)) return false;
    if (filter === 'wired' && (c.conn !== 'wired' || !c.online)) return false;
    if (filter === 'offline' && c.online) return false;
    if (filter === 'weak' && !(c.online && c.conn === 'wifi' && c.signal != null && c.signal < WEAK)) return false;
    if (!q) return true;
    const s = q.toLowerCase();
    return [c.name, c.ip, ...c.macs, c.model, c.type, c.group, c.ssid].some((v) => v?.toLowerCase().includes(s));
  });

  const cmp = (a: Row, b: Row): number => {
    switch (sort.key) {
      case 'name': return a.name.localeCompare(b.name);
      case 'ip': return ipNum(a.ip) - ipNum(b.ip);
      case 'conn': return (a.conn === 'wifi' ? a.band ?? '' : '~').localeCompare(b.conn === 'wifi' ? b.band ?? '' : '~');
      case 'signal': return (a.conn === 'wifi' ? a.signal ?? -1 : -2) - (b.conn === 'wifi' ? b.signal ?? -1 : -2);
      case 'link': return (a.linkMbps ?? -1) - (b.linkMbps ?? -1);
      default: return 0;
    }
  };
  const sorted = sort.key === 'group' ? shown : [...shown].sort((a, b) => cmp(a, b) * sort.dir || a.name.localeCompare(b.name));
  const sections: [string | null, Row[]][] = sort.key === 'group'
    ? groupOrder.map((g) => [g, shown.filter((c) => c.group === g)] as [string, Row[]]).filter(([, l]) => l.length)
    : [[null, sorted]];

  const head = (key: SortKey, label: string, cls = '') => (
    <th className={`${cls} ${sort.key === key ? 'on' : ''}`} onClick={() => setSort((s) => ({ key, dir: s.key === key ? (-s.dir as 1 | -1) : key === 'signal' || key === 'link' ? -1 : 1 }))}>
      {label}{sort.key === key && key !== 'group' ? (sort.dir === 1 ? ' ▲' : ' ▼') : ''}
    </th>
  );

  if (!all.length) {
    return (
      <p className="muted dev-empty">
        No device list yet. A router collector (kind <code>netgear</code>) reads the router's attached-devices list once a minute;
        once it has, every phone, TV and laptop on the network shows up here.
      </p>
    );
  }

  const stat = (f: Filter, value: number, label: string, extra?: ReactNode, warn = false) => (
    <button className={`dev-stat ${filter === f ? 'on' : ''} ${warn && value ? 'warn' : ''}`} onClick={() => setFilter(filter === f ? 'all' : f)}>
      <b>{value}</b> <span>{label}</span>{extra}
    </button>
  );

  return (
    <div className="devices">
      <div className="dev-bar">
        {stat('all', online.length, `online · ${all.length} this week`)}
        {stat('wifi', wifi.length, 'on Wi-Fi', <span className="dev-bands">{bands.map(([b, n]) => <span key={b} className={`band ${bandClass(b)}`}>{b} · {n}</span>)}</span>)}
        {stat('wired', online.length - wifi.length, 'wired')}
        {stat('weak', weak.length, `weak signal (<${WEAK}%)`, undefined, true)}
        {stat('offline', all.length - online.length, 'offline')}
        <button className={`dev-stat ${sort.key === 'group' ? 'on' : ''}`} onClick={() => setSort({ key: 'group', dir: 1 })} title="Click a column heading to sort instead">
          <span>Group by type</span>
        </button>
        <input className="dev-search" placeholder="Search name, IP, MAC, model…" value={q} onChange={(e) => setQ(e.target.value)} />
        <span className="muted dev-count">{shown.length} shown</span>
      </div>

      <div className="dev-scroll">
        <table className={`dev-table ${sort.key === 'group' ? 'grouped' : ''}`}>
          <thead>
            <tr>
              <th className="c-dot" />
              {head('name', 'Device')}
              {sort.key !== 'group' && head('group', 'Group', 'c-group')}
              {head('ip', 'IP', 'c-ip')}
              {head('conn', 'Connection')}
              {head('signal', 'Signal', 'c-sig')}
              {head('link', 'Link / seen', 'r')}
              <th className="c-mac">MAC</th>
            </tr>
          </thead>
          {sections.map(([group, list]) => (
            <tbody key={group ?? 'all'}>
              {group && (
                <tr className="dev-section">
                  <td colSpan={8}>{group} <span className="muted">{list.filter((c) => c.online).length}/{list.length} online</span></td>
                </tr>
              )}
              {list.map((c) => (
                <tr key={c.mac} className={`${c.online ? '' : 'off'} ${c.node ? 'link' : ''}`} onClick={c.node ? () => onSelect(c.node!) : undefined}>
                  <td className="c-dot"><i className={`dot ${c.online ? 'on' : ''}`} /></td>
                  <td className="c-name" title={`${c.ip ?? ''} ${c.macs.join(', ')}`.trim()}>
                    <span className="nm">{c.name}</span>
                    {(c.model || c.type) && <span className="muted md"> · {c.model ?? c.type}</span>}
                    {c.macs.length > 1 && <span className="muted md"> · {c.macs.length} links</span>}
                  </td>
                  {sort.key !== 'group' && <td className="c-group muted">{c.group}</td>}
                  <td className="n c-ip">{c.ip ?? '—'}</td>
                  <td>
                    {c.conn === 'wifi' ? <span className={`band ${bandClass(c.band)}`}>{c.band}</span> : <span className="band wired">wired</span>}
                    {c.via && <span className="muted dev-via"> via {extName.get(c.via) ?? 'extender'}</span>}
                  </td>
                  <td className="c-sig">
                    {c.conn === 'wifi' && c.signal != null && (
                      <span className="sigwrap" title={`signal ${c.signal}%`}>
                        <span className="sig"><i style={{ width: `${Math.max(4, Math.min(100, c.signal))}%`, background: c.signal < WEAK ? '#fbbf24' : '#4ade80' }} /></span>
                        <span className="n">{c.signal}%</span>
                      </span>
                    )}
                  </td>
                  <td className="n r">{c.online ? (c.linkMbps ? `${c.linkMbps} Mb/s` : '') : fmtAgo(c.lastSeen, now)}</td>
                  <td className="c-mac n">{c.macs.join(', ')}</td>
                </tr>
              ))}
            </tbody>
          ))}
        </table>
      </div>
    </div>
  );
}
