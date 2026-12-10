// Netgear NSDP collector: per-port byte counters and link speed from Netgear "Plus" / smart-managed
// switches (GS105E, GS108E, GS108PE, GS116E…) that have no SNMP. Keys are "<device>/<port number>",
// so name the switch's NetBox interfaces "1".."8".
//
// NSDP is the UDP protocol Netgear's own discovery tool uses: a read request is broadcast to port
// 63322 from port 63321, and the switch broadcasts its answer back to port 63321. Reading counters
// needs no password on most firmware. Because both legs are broadcasts, the dashboard must sit on
// the same layer-2 network as the switch — with Docker that means `network_mode: host`.

import { createSocket, type Socket } from 'node:dgram';
import { networkInterfaces } from 'node:os';
import type { CollectorConfig } from '../../config.ts';
import type { IfaceSample } from '../../facts.ts';
import type { Collector, CollectorContext } from '../types.ts';
import { errMsg, intervalMs, onceLogger, optNum, optStr, reqStr } from './util.ts';
import { normalizeMac } from './unifi.ts';

export const NSDP_SWITCH_PORT = 63322;
export const NSDP_CLIENT_PORT = 63321;

const OP_READ_REQUEST = 1;
const OP_READ_RESPONSE = 2;
const HEADER_LEN = 32;
const MAGIC = Buffer.from('NSDP');

export const TLV = {
  speed: 0x0c00, // per port: [port, speed code, flow control]
  portStats: 0x1000, // per port: [port, rx u64, tx u64, crc errors u64, …]
  end: 0xffff,
} as const;

/** NSDP link-speed codes → bits per second (0 = link down). */
const SPEED_BPS: Record<number, number> = { 0: 0, 1: 10e6, 2: 10e6, 3: 100e6, 4: 100e6, 5: 1e9, 6: 10e9 };

export function macBytes(mac: string): Buffer {
  const hex = normalizeMac(mac).replace(/:/g, '');
  if (!/^[0-9a-f]{12}$/.test(hex)) throw new Error(`nsdp: "${mac}" is not a MAC address`);
  return Buffer.from(hex, 'hex');
}

/** A read request for the given TLV types, addressed to one switch by MAC. */
export function buildReadRequest(hostMac: Buffer, switchMac: Buffer, seq: number, types: number[]): Buffer {
  const header = Buffer.alloc(HEADER_LEN);
  header[0] = 1; // protocol version
  header[1] = OP_READ_REQUEST;
  hostMac.copy(header, 8);
  switchMac.copy(header, 14);
  header.writeUInt16BE(seq & 0xffff, 22);
  MAGIC.copy(header, 24);
  const body = Buffer.alloc((types.length + 1) * 4);
  types.forEach((t, i) => body.writeUInt16BE(t, i * 4));
  body.writeUInt16BE(TLV.end, types.length * 4);
  return Buffer.concat([header, body]);
}

export interface NsdpPort {
  port: number;
  sample: IfaceSample;
}

export interface NsdpReply {
  switchMac: string;
  seq: number;
  ports: NsdpPort[];
}

/**
 * Parses a read response. Returns null for packets that aren't NSDP read responses (other
 * traffic on the port); throws when the switch answered with an error code.
 */
export function parseReadResponse(buf: Buffer): NsdpReply | null {
  if (buf.length < HEADER_LEN || buf[0] !== 1 || buf[1] !== OP_READ_RESPONSE) return null;
  if (!buf.subarray(24, 28).equals(MAGIC)) return null;
  const switchMac = [...buf.subarray(14, 20)].map((b) => b.toString(16).padStart(2, '0')).join(':');
  const seq = buf.readUInt16BE(22);
  const result = buf.readUInt16BE(2);
  if (result !== 0) {
    throw new Error(`switch ${switchMac} refused the read (NSDP result 0x${result.toString(16).padStart(4, '0')}; this firmware may require a password)`);
  }
  const stats = new Map<number, { rx: number; tx: number }>();
  const speeds = new Map<number, number>();
  for (let i = HEADER_LEN; i + 4 <= buf.length; ) {
    const type = buf.readUInt16BE(i);
    const len = buf.readUInt16BE(i + 2);
    const v = buf.subarray(i + 4, i + 4 + len);
    i += 4 + len;
    if (type === TLV.end) break;
    if (v.length < len) break; // truncated packet
    if (type === TLV.portStats && len >= 17) {
      stats.set(v[0], { rx: Number(v.readBigUInt64BE(1)), tx: Number(v.readBigUInt64BE(9)) });
    } else if (type === TLV.speed && len >= 2) {
      speeds.set(v[0], v[1]);
    }
  }
  const ports: NsdpPort[] = [];
  for (const [port, { rx, tx }] of [...stats].sort((a, b) => a[0] - b[0])) {
    const code = speeds.get(port);
    const speedBps = code == null ? undefined : SPEED_BPS[code];
    // Counters are from the switch's side, like SNMP ifIn/ifOutOctets: rx = into the port.
    ports.push({ port, sample: { inOctets: rx, outOctets: tx, speedBps, up: code == null ? undefined : code !== 0 } });
  }
  return { switchMac, seq, ports };
}

/** First non-internal IPv4 interface MAC; the switch echoes it but doesn't check it. */
function localMac(): Buffer {
  for (const addrs of Object.values(networkInterfaces())) {
    for (const a of addrs ?? []) {
      if (!a.internal && a.family === 'IPv4' && a.mac && a.mac !== '00:00:00:00:00:00') return macBytes(a.mac);
    }
  }
  return Buffer.from([0x02, 0, 0, 0, 0, 1]); // locally administered placeholder
}

// Every NSDP client on a host must use UDP 63321, so polls (from any number of nsdp collectors)
// take turns on one socket at a time.
let queue: Promise<unknown> = Promise.resolve();
function exclusive<T>(fn: () => Promise<T>): Promise<T> {
  const run = queue.then(fn, fn);
  queue = run.catch(() => undefined);
  return run;
}

export interface NsdpTarget {
  switchMac: Buffer;
  broadcast: string;
  port: number;
  localPort: number;
  bind?: string;
  timeoutMs: number;
  retries: number;
}

/** One request/response exchange, retried: these switches drop requests when busy. */
export function queryPorts(t: NsdpTarget): Promise<NsdpPort[]> {
  return exclusive(async () => {
    const wantMac = [...t.switchMac].map((b) => b.toString(16).padStart(2, '0')).join(':');
    const hostMac = localMac();
    let lastErr: Error | null = null;
    for (let attempt = 0; attempt <= t.retries; attempt++) {
      const seq = 1 + Math.floor(Math.random() * 0xfffe);
      try {
        return await exchange(t, buildReadRequest(hostMac, t.switchMac, seq, [TLV.speed, TLV.portStats]), (r) => r.switchMac === wantMac && r.seq === seq);
      } catch (err) {
        lastErr = err instanceof Error ? err : new Error(String(err));
        if (!/no reply/.test(lastErr.message)) throw lastErr; // a refusal won't improve on retry
      }
    }
    throw lastErr ?? new Error('no reply');
  });
}

function exchange(t: NsdpTarget, request: Buffer, match: (r: NsdpReply) => boolean): Promise<NsdpPort[]> {
  return new Promise((resolve, reject) => {
    const sock: Socket = createSocket({ type: 'udp4', reuseAddr: true });
    let timer: NodeJS.Timeout | undefined;
    const finish = (err: Error | null, ports?: NsdpPort[]) => {
      clearTimeout(timer);
      try {
        sock.close();
      } catch {
        /* already closed */
      }
      if (err) reject(err);
      else resolve(ports!);
    };
    sock.on('error', (err) => finish(new Error(`UDP ${t.localPort}: ${err.message}`)));
    sock.on('message', (msg) => {
      try {
        const r = parseReadResponse(msg);
        if (r && match(r)) finish(null, r.ports);
      } catch (err) {
        finish(err instanceof Error ? err : new Error(String(err)));
      }
    });
    sock.bind({ port: t.localPort, address: t.bind }, () => {
      try {
        sock.setBroadcast(true);
      } catch {
        /* not a broadcast-capable socket (tests on loopback) */
      }
      timer = setTimeout(() => finish(new Error(`no reply within ${t.timeoutMs}ms`)), t.timeoutMs);
      sock.send(request, t.port, t.broadcast, (err) => err && finish(new Error(`send to ${t.broadcast}:${t.port}: ${err.message}`)));
    });
  });
}

export function nsdpTarget(cfg: CollectorConfig): NsdpTarget {
  return {
    switchMac: macBytes(reqStr(cfg, 'mac', "the switch's MAC address, from its label or the discovery tool")),
    broadcast: optStr(cfg, 'broadcast') ?? '255.255.255.255',
    port: optNum(cfg, 'port') ?? NSDP_SWITCH_PORT,
    localPort: optNum(cfg, 'localPort') ?? NSDP_CLIENT_PORT,
    bind: optStr(cfg, 'bind'),
    timeoutMs: optNum(cfg, 'timeoutMs') ?? 2000,
    retries: optNum(cfg, 'retries') ?? 3,
  };
}

export function createNsdp(cfg: CollectorConfig, ctx: CollectorContext): Collector {
  const target = nsdpTarget(cfg);
  const device = reqStr(cfg, 'device', 'NetBox device name of the switch');
  const once = onceLogger(ctx.log);
  return {
    id: cfg.id,
    kind: 'nsdp',
    intervalMs: intervalMs(cfg, 10),
    domains: ['ifaces'],
    async poll(now) {
      let ports: NsdpPort[];
      try {
        ports = await queryPorts(target);
      } catch (err) {
        const msg = errMsg(err);
        throw new Error(/no reply/.test(msg)
          ? `NSDP ${device}: ${msg} after ${target.retries + 1} tries (is the dashboard on the switch's LAN with host networking, and is the MAC right?)`
          : `NSDP ${device}: ${msg}`);
      }
      if (!ports.length) {
        once('warn', `collector "${cfg.id}": ${device} answered without port statistics`);
        return;
      }
      for (const p of ports) ctx.facts.setIface(`${device}/${p.port}`, p.sample, now);
    },
  };
}
