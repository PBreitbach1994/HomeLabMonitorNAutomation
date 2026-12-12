// Devices on the home network (from the router's attached-devices list), named and grouped.
//
// Names come from your overrides (`clients:` in the config, keyed by MAC), then the map node with
// the same IP (your own label beats the router's generic "HP" or "Dell"), then the router. Groups come from your overrides, then "Lab" for anything already on
// the map or with a Proxmox VE virtual MAC (bc:24:11:…, the default for its containers and VMs),
// then a guess from the router's device type, model and name.

import type { ClientOverride } from '../config.ts';
import type { ClientFact, FactStore } from '../facts.ts';
import type { ClientState, NodeKind, TopoLink, TopoNode } from '../../shared/model.ts';

/** "AA-BB-CC-DD-EE-FF" / "aabb.ccdd.eeff" → "aa:bb:cc:dd:ee:ff"; null if it isn't a MAC. */
export function normMac(v: string | undefined): string | null {
  const h = (v ?? '').toLowerCase().replace(/[^0-9a-f]/g, '');
  return h.length === 12 ? h.match(/../g)!.join(':') : null;
}

export type AttachedDevice = Omit<ClientFact, 'firstSeen' | 'lastSeen'>;

const WEEK_MS = 7 * 24 * 3600_000;

/** Records one read of the device list: updates last-seen times and the Wi-Fi/wired counts. */
export function recordClients(facts: FactStore, list: AttachedDevice[], now: number, keepMs = WEEK_MS): void {
  for (const d of list) {
    const prev = facts.clients.get(d.mac);
    facts.clients.set(d.mac, { ...d, name: d.name ?? prev?.name ?? null, firstSeen: prev?.firstSeen ?? now, lastSeen: now });
  }
  for (const [mac, c] of facts.clients) if (now - c.lastSeen > keepMs) facts.clients.delete(mac);
  facts.clientsAt = now;
  const wired = list.filter((d) => d.conn === 'wired').length;
  facts.wifi = { devices: list.length, wired, routerClients: list.length - wired, updateAvailable: false, at: now };
}

export const CLIENT_GROUPS = ['Phones & tablets', 'Computers', 'TV & streaming', 'Gaming', 'Smart home', 'Network', 'Lab', 'Other'] as const;

const GUESSES: [string, RegExp][] = [
  ['Gaming', /\b(xbox|playstation|ps[345]|nintendo|steam ?deck|game ?console|gaming)\b/i],
  ['Phones & tablets', /\b(i?phone|smart ?phone|ipad|tablet|android|galaxy|pixel|mobile)\b/i],
  ['TV & streaming', /\b(tv|television|roku|chromecast|fire ?(tv|stick)|apple ?tv|shield|media ?player|streaming|bravia|vizio|sonos|soundbar|set[- ]?top)\b/i],
  ['Computers', /\b(pc|desktop|laptop|notebook|macbook|imac|mac ?mini|windows|computer|chromebook|surface|workstation|printer)\b/i],
  ['Smart home', /\b(echo|alexa|nest|ring|hue|wemo|kasa|tapo|plug|bulb|light|thermostat|camera|cam|doorbell|smart ?home|iot|esp\w*|tuya|shelly|google ?home|speaker|vacuum|roomba|sensor|hub|garage)\b/i],
  ['Network', /\b(router|access ?point|extender|satellite|orbi|mesh|switch|ubiquiti|unifi)\b/i],
];

/** Proxmox VE's own MAC prefix, which it gives every container and VM network card by default. */
const PROXMOX_OUI = 'bc:24:11:';

export function guessGroup(c: { name: string | null; type: string | null; model: string | null }): string {
  for (const text of [c.type, c.model, c.name]) {
    if (!text) continue;
    for (const [group, re] of GUESSES) if (re.test(text)) return group;
  }
  return 'Other';
}

export function buildClients(
  facts: { clients: Map<string, ClientFact>; clientsAt: number },
  overrides: Record<string, ClientOverride> | undefined,
  nodes: { id: string; label: string; ip?: string }[],
  now: number,
  freshMs = 5 * 60_000,
): ClientState[] {
  const ov = new Map<string, ClientOverride>();
  for (const [k, v] of Object.entries(overrides ?? {})) {
    const mac = normMac(k);
    if (mac && v) ov.set(mac, v);
  }
  const byIp = new Map(nodes.filter((n) => n.ip).map((n) => [n.ip!.split('/')[0], n]));
  const listFresh = facts.clientsAt > 0 && now - facts.clientsAt < freshMs;
  const out: ClientState[] = [];
  for (const c of facts.clients.values()) {
    const o = ov.get(c.mac) ?? {};
    if (o.hide) continue;
    const node = c.ip ? byIp.get(c.ip) : undefined;
    const wifi = c.conn !== 'wired';
    out.push({
      mac: c.mac,
      name: o.name ?? node?.label ?? c.name ?? c.model ?? c.mac,
      ip: c.ip,
      group: o.group ?? (node || c.mac.toLowerCase().startsWith(PROXMOX_OUI) ? 'Lab' : guessGroup(c)),
      conn: wifi ? 'wifi' : 'wired',
      band: wifi ? c.conn : null,
      ssid: c.ssid,
      linkMbps: c.linkMbps,
      signal: wifi ? c.signal : null,
      type: c.type,
      model: c.model,
      node: node?.id ?? null,
      online: listFresh && c.lastSeen === facts.clientsAt,
      lastSeen: c.lastSeen,
      named: !!o.name,
      extender: wifi && (o.extender ?? looksLikeExtender(c)),
      via: null,
    });
  }
  // Which extender each Wi-Fi device is on: your `via`, else the MAC-translation rule.
  const extenders = out.filter((c) => c.extender);
  const extMacs = new Set(extenders.map((e) => e.mac));
  for (const c of out) {
    if (c.conn !== 'wifi' || c.extender) continue;
    const want = ov.get(c.mac)?.via;
    if (want) {
      const m = normMac(want);
      c.via = m && extMacs.has(m) ? m : null; // "router" (or an unknown MAC) → on the router
      continue;
    }
    c.via = extenders.find((e) => proxiedBy(c.mac, e.mac))?.mac ?? null;
  }
  const order = (g: string) => {
    const i = (CLIENT_GROUPS as readonly string[]).indexOf(g);
    return i < 0 ? CLIENT_GROUPS.length - 1.5 : i; // your own groups sit just before "Other"
  };
  return out.sort((a, b) => order(a.group) - order(b.group) || a.group.localeCompare(b.group) || Number(b.online) - Number(a.online) || a.name.localeCompare(b.name));
}

const EXTENDER = /\b(extender|repeater|range ?ext\w*|mesh ?(node|point|satellite)|satellite)\b/i;

/** Looks like a Wi-Fi extender / repeater, from the router's device type, model or name. */
export const looksLikeExtender = (c: { type: string | null; model: string | null; name: string | null }) =>
  [c.type, c.model, c.name].some((t) => !!t && EXTENDER.test(t));

/**
 * Extenders that bridge by MAC translation (TP-Link RE-series and many others) show each device behind
 * them to the router under a stand-in MAC: the extender's own first three bytes with the
 * "locally administered" bit set. That's how a device is placed behind its extender.
 */
export function proxiedBy(mac: string, extenderMac: string): boolean {
  if (mac === extenderMac) return false;
  const a = mac.split(':');
  const b = extenderMac.split(':');
  return (parseInt(a[0], 16) & 2) === 2 && a[0] === b[0] && a[1] === b[1] && a[2] === b[2];
}

/** Proxmox guest traffic is stored under this iface key. */
export const guestIfaceKey = (name: string) => `guest:${name}`;

/** Map node id for a Wi-Fi device or extender from the router's list. */
export const wifiNodeId = (mac: string) => `wifi:${mac}`;

/** The router whose LAN the devices are on: most client IPs share its first three octets; else the last router. */
export function pickAccessRouter(routers: { id: string; ip?: string }[], clients: ClientState[]): string | null {
  if (!routers.length) return null;
  const net = (ip: string | null | undefined) => (ip ? ip.split('/')[0].split('.').slice(0, 3).join('.') : null);
  const score = (r: { ip?: string }) => clients.filter((c) => c.ip && net(c.ip) === net(r.ip)).length;
  const best = [...routers].sort((a, b) => score(b) - score(a))[0];
  return score(best) > 0 ? best.id : routers[routers.length - 1].id;
}

/**
 * Wi-Fi devices and extenders as map nodes: each extender hangs off the router over a Wi-Fi link,
 * and each online Wi-Fi device hangs off the router or its extender. Devices already on the map
 * (matched by IP) are left alone.
 */
export function wifiTopology(clients: ClientState[], routerId: string): { nodes: TopoNode[]; links: TopoLink[]; direct: number } {
  const nodes: TopoNode[] = [];
  const links: TopoLink[] = [];
  const live = clients.filter((c) => c.conn === 'wifi' && c.online && !c.node);
  const behind = (mac: string) => live.filter((c) => !c.extender && c.via === mac).length;
  for (const e of live.filter((c) => c.extender)) {
    const id = wifiNodeId(e.mac);
    nodes.push({
      id, label: e.name, sublabel: e.model ?? 'Wi-Fi extender', kind: 'mesh', parent: routerId, linkId: `${id}-up`,
      health: 'ok', ip: e.ip ?? undefined, model: e.model ?? undefined, wifiClients: behind(e.mac),
    });
    links.push({
      id: `${id}-up`, from: routerId, to: id, medium: 'wifi', speedBps: (e.linkMbps ?? 0) * 1e6, measured: false,
      downBps: null, upBps: null, util: null, mix: {}, history: [], port: e.band ?? undefined,
    });
  }
  const extIds = new Set(nodes.map((n) => n.id));
  let direct = 0;
  for (const c of live.filter((x) => !x.extender)) {
    const parent = c.via && extIds.has(wifiNodeId(c.via)) ? wifiNodeId(c.via) : routerId;
    if (parent === routerId) direct++;
    const kind: NodeKind = c.group === 'Computers' ? 'laptop' : 'device';
    nodes.push({
      id: wifiNodeId(c.mac), label: c.name, sublabel: c.group, kind, parent, health: 'ok',
      ip: c.ip ?? undefined, model: c.model ?? undefined,
      wifi: { mac: c.mac, band: c.band, signal: c.signal, group: c.group, linkMbps: c.linkMbps },
    });
  }
  return { nodes, links, direct };
}
