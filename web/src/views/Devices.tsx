import { useMemo, useState } from 'react';
import type { ClientState, Snapshot } from '../../../shared/model.ts';
import { Panel } from '../components/panels.tsx';
import { fmtAgo } from '../lib/format.ts';

type Filter = 'all' | 'wifi' | 'wired' | 'offline';
const FILTERS: [Filter, string][] = [['all', 'All'], ['wifi', 'Wi-Fi'], ['wired', 'Wired'], ['offline', 'Offline']];
const WEAK = 40;

const bandClass = (b: string | null) => (b?.startsWith('6') ? 'b6' : b?.startsWith('5') ? 'b5' : b?.startsWith('2') ? 'b24' : 'bx');

export function DevicesView({ snap, now, onSelect }: { snap: Snapshot; now: number; onSelect: (id: string) => void }) {
  const [q, setQ] = useState('');
  const [filter, setFilter] = useState<Filter>('all');
  const all = snap.clients;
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
    if (!q) return true;
    const s = q.toLowerCase();
    return [c.name, c.ip, c.mac, c.model, c.type, c.group, c.ssid].some((v) => v?.toLowerCase().includes(s));
  });
  const groups = new Map<string, ClientState[]>();
  for (const c of shown) groups.set(c.group, [...(groups.get(c.group) ?? []), c]);

  if (!all.length) {
    return (
      <div className="grid" style={{ gap: 'var(--gap)' }}>
        <Panel title="Devices">
          <p className="muted">
            No device list yet. A router collector (kind <code>netgear</code>) reads the router's attached-devices list once a
            minute; once it has, every phone, TV and laptop on the network shows up here.
          </p>
        </Panel>
      </div>
    );
  }

  return (
    <div className="grid" style={{ gap: 'var(--gap)' }}>
      <div className="grid four">
        <div className="panel kpi">
          <span className="l">Online now</span>
          <div>
            <div className="v">{online.length}</div>
            <div className="s">{all.length} seen this week</div>
          </div>
        </div>
        <div className="panel kpi">
          <span className="l">On Wi-Fi</span>
          <div>
            <div className="v">{wifi.length}</div>
            <div className="s dev-bands">
              {bands.map(([b, n]) => <span key={b} className={`band ${bandClass(b)}`}>{b} · {n}</span>)}
            </div>
          </div>
        </div>
        <div className="panel kpi">
          <span className="l">Wired</span>
          <div>
            <div className="v">{online.length - wifi.length}</div>
            <div className="s">{online.filter((c) => c.group === 'Lab').length} of them on the lab map</div>
          </div>
        </div>
        <div className="panel kpi">
          <span className="l">Weak Wi-Fi signal</span>
          <div>
            <div className="v" style={{ color: weak.length ? '#fcd77a' : undefined }}>{weak.length}</div>
            <div className="s">{weak.length ? weak.slice(0, 3).map((c) => c.name).join(', ') + (weak.length > 3 ? '…' : '') : `all above ${WEAK}%`}</div>
          </div>
        </div>
      </div>

      <div className="dev-controls">
        <input className="dev-search" placeholder="Search name, IP, MAC, model…" value={q} onChange={(e) => setQ(e.target.value)} />
        <div className="dev-filters" role="tablist">
          {FILTERS.map(([f, label]) => (
            <button key={f} className={filter === f ? 'on' : ''} onClick={() => setFilter(f)}>{label}</button>
          ))}
        </div>
        <span className="muted">{shown.length} shown</span>
      </div>

      <div className="dev-groups">
        {[...groups.entries()].map(([group, list]) => (
          <Panel key={group} title={group} right={<span className="panel-note">{list.filter((c) => c.online).length}/{list.length} online</span>}>
            <table className="table dev-table">
              <tbody>
                {list.map((c) => (
                  <tr key={c.mac} className={`${c.online ? '' : 'off'} ${c.node ? 'link' : ''}`} onClick={c.node ? () => onSelect(c.node!) : undefined}>
                    <td style={{ width: 14 }}><i className={`dot ${c.online ? 'on' : ''}`} /></td>
                    <td className="dev-name" title={c.mac}>
                      {c.name}
                      {(c.model || c.type) && <span className="muted"> · {c.model ?? c.type}</span>}
                    </td>
                    <td className="n">{c.ip ?? '—'}</td>
                    <td>{c.conn === 'wifi' ? <span className={`band ${bandClass(c.band)}`}>{c.band}</span> : <span className="band wired">wired</span>}</td>
                    <td className="n" style={{ width: 90 }}>
                      {c.signal != null && (
                        <span className="sig" title={`signal ${c.signal}%`}>
                          <i style={{ width: `${Math.max(4, Math.min(100, c.signal))}%`, background: c.signal < WEAK ? '#fbbf24' : '#4ade80' }} />
                        </span>
                      )}
                    </td>
                    <td className="n r">{c.online ? (c.linkMbps ? `${c.linkMbps} Mb/s` : '') : fmtAgo(c.lastSeen, now)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </Panel>
        ))}
      </div>
    </div>
  );
}
