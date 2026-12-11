// Proxmox VE collector: node CPU / memory / uptime → facts.hosts, every VM and LXC container's
// run state → facts.containers, and each running guest's network traffic → facts.ifaces under
// `guest:<vmid>` (shown on its service tile), from one `GET /cluster/resources` per poll.
//
// Use a read-only API token (role PVEAuditor on /). Nodes are reported under their Proxmox node
// name (map them with `nodes:` if NetBox calls them something else); guests under their VMID, so
// a service tile finds its guest with `dashboard_container: "<vmid>"`. Give several `urls` (one
// per cluster node) and the collector moves on to the next when one is down.

import { guestIfaceKey } from '../../derive/clients.ts';
import type { CollectorConfig } from '../../config.ts';
import type { ContainerFact, ContainerState, HostFact } from '../../facts.ts';
import type { Collector, CollectorContext } from '../types.ts';
import { HttpError, errMsg, getJson, intervalMs, optBool, optList, optMap, optNum, optStr, reqStr, stripSlash } from './util.ts';

export interface ProxmoxResources {
  hosts: { node: string; fact: Omit<HostFact, 'at'> }[];
  guests: Omit<ContainerFact, 'at'>[];
  /** Bytes the guest has received (netin) / sent (netout) since it started; running guests only. */
  traffic: { name: string; inOctets: number; outOctets: number }[];
  offline: string[];
}

/** facts.ifaces key for a guest's traffic; the snapshot reads the same key for its service tile. */
export { guestIfaceKey };

const STATE: Record<string, ContainerState> = { running: 'running', stopped: 'exited', paused: 'paused', suspended: 'paused' };

const pct = (used: unknown, total: unknown): number | null =>
  typeof used === 'number' && typeof total === 'number' && total > 0 ? Math.round((used / total) * 1000) / 10 : null;

/** Turns `/cluster/resources` into host facts (online nodes) and guest states (templates skipped). */
export function parseClusterResources(json: unknown, nodeMap: Record<string, string> = {}): ProxmoxResources {
  const data = (json as { data?: unknown })?.data;
  if (!Array.isArray(data)) throw new Error('proxmox: unexpected /cluster/resources response (no data array)');
  const name = (node: string) => nodeMap[node] ?? node;
  const out: ProxmoxResources = { hosts: [], guests: [], traffic: [], offline: [] };
  for (const r of data as Record<string, unknown>[]) {
    if (r.type === 'node' && typeof r.node === 'string') {
      if (r.status !== 'online') {
        out.offline.push(name(r.node));
        continue;
      }
      out.hosts.push({
        node: name(r.node),
        fact: {
          cpuPct: typeof r.cpu === 'number' ? Math.round(r.cpu * 1000) / 10 : null,
          memPct: pct(r.mem, r.maxmem),
          tempC: null,
          uptimeS: typeof r.uptime === 'number' ? r.uptime : null,
        },
      });
    } else if ((r.type === 'qemu' || r.type === 'lxc') && r.vmid != null && !r.template) {
      out.guests.push({
        name: String(r.vmid),
        host: typeof r.node === 'string' ? name(r.node) : undefined,
        state: STATE[String(r.status)] ?? 'unknown',
        health: null,
      });
      if (r.status === 'running' && typeof r.netin === 'number' && typeof r.netout === 'number') {
        out.traffic.push({ name: String(r.vmid), inOctets: r.netin, outOctets: r.netout });
      }
    }
  }
  return out;
}

export function proxmoxUrls(cfg: CollectorConfig): string[] {
  const urls = optList(cfg, 'urls') ?? [];
  const one = optStr(cfg, 'url');
  const all = [...(one ? [one] : []), ...urls].map(stripSlash);
  if (!all.length) throw new Error('proxmox: set "url" or "urls" (e.g. https://pve-1:8006)');
  return all;
}

export function createProxmox(cfg: CollectorConfig, ctx: CollectorContext): Collector {
  const urls = proxmoxUrls(cfg);
  const tokenId = reqStr(cfg, 'tokenId', 'e.g. monitor@pve!dashboard');
  const tokenSecret = reqStr(cfg, 'tokenSecret');
  const insecure = optBool(cfg, 'insecure') ?? true; // Proxmox ships a self-signed certificate
  const timeoutMs = optNum(cfg, 'timeoutMs');
  const nodeMap = optMap(cfg, 'nodes') ?? {};
  const headers = { authorization: `PVEAPIToken=${tokenId}=${tokenSecret}` };
  let preferred = 0;

  const fetchResources = async (): Promise<unknown> => {
    const errors: string[] = [];
    for (let i = 0; i < urls.length; i++) {
      const idx = (preferred + i) % urls.length;
      try {
        const json = await getJson(`${urls[idx]}/api2/json/cluster/resources`, { headers, insecure, timeoutMs });
        preferred = idx;
        return json;
      } catch (err) {
        // A bad token is the same on every node; don't hide it behind "all nodes failed".
        if (err instanceof HttpError && (err.status === 401 || err.status === 403)) {
          throw new Error(`${errMsg(err)} — check tokenId/tokenSecret and that the token has PVEAuditor on /`);
        }
        errors.push(`${urls[idx]}: ${errMsg(err)}`);
      }
    }
    throw new Error(`no Proxmox node answered (${errors.join('; ')})`);
  };

  return {
    id: cfg.id,
    kind: 'proxmox',
    intervalMs: intervalMs(cfg, 10),
    domains: ['hosts', 'containers'],
    async poll(now) {
      const { hosts, guests, traffic, offline } = parseClusterResources(await fetchResources(), nodeMap);
      for (const h of hosts) ctx.facts.hosts.set(h.node, { ...h.fact, at: now });
      for (const n of offline) ctx.facts.hosts.delete(n);
      for (const g of guests) ctx.facts.containers.set(g.name, { ...g, at: now });
      // A restarted guest's counters start again from 0; setIface drops the negative step.
      for (const t of traffic) ctx.facts.setIface(guestIfaceKey(t.name), { inOctets: t.inOctets, outOctets: t.outOctets }, now);
    },
  };
}
