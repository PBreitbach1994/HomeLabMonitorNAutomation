// Devices on the home network (from the router's attached-devices list), named and grouped.
//
// Names come from your overrides (`clients:` in the config, keyed by MAC), then the map node with
// the same IP (your own label beats the router's generic "HP" or "Dell"), then the router. Groups come from your overrides, then "Lab" for anything already on
// the map or with a Proxmox VE virtual MAC (bc:24:11:…, the default for its containers and VMs),
// then a guess from the router's device type, model and name.

import type { ClientOverride } from '../config.ts';
import type { ClientFact, FactStore } from '../facts.ts';
import type { ClientState } from '../../shared/model.ts';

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
    });
  }
  const order = (g: string) => {
    const i = (CLIENT_GROUPS as readonly string[]).indexOf(g);
    return i < 0 ? CLIENT_GROUPS.length - 1.5 : i; // your own groups sit just before "Other"
  };
  return out.sort((a, b) => order(a.group) - order(b.group) || a.group.localeCompare(b.group) || Number(b.online) - Number(a.online) || a.name.localeCompare(b.name));
}

/** Proxmox guest traffic is stored under this iface key. */
export const guestIfaceKey = (name: string) => `guest:${name}`;
