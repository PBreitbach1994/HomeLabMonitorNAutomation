import { createSocket, type Socket } from 'node:dgram';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { TLV, buildReadRequest, createNsdp, macBytes, nsdpTarget, parseReadResponse } from '../nsdp.ts';
import { cfg, testContext } from './helpers.ts';

const SWITCH_MAC = '02:00:5e:10:20:30';
const HOST_MAC = '02:00:5e:aa:bb:cc';

/** A read response shaped like a GS108PEv3's: speed TLVs, then 49-byte port-stat TLVs. */
function response(seq: number, opts: { mac?: string; result?: number; ports?: [number, number, bigint, bigint][] } = {}): Buffer {
  const ports = opts.ports ?? [
    [1, 5, 0x0123456789n, 0x0abcdef01234n],
    [2, 0, 0n, 0n],
    [5, 5, 0x1122334455n, 0x0066778899n],
  ];
  const header = Buffer.alloc(32);
  header[0] = 1;
  header[1] = 2;
  header.writeUInt16BE(opts.result ?? 0, 2);
  macBytes(HOST_MAC).copy(header, 8);
  macBytes(opts.mac ?? SWITCH_MAC).copy(header, 14);
  header.writeUInt16BE(seq, 22);
  Buffer.from('NSDP').copy(header, 24);
  const tlvs: Buffer[] = [];
  for (const [port, code] of ports) {
    const t = Buffer.alloc(7);
    t.writeUInt16BE(TLV.speed, 0);
    t.writeUInt16BE(3, 2);
    t[4] = port;
    t[5] = code;
    tlvs.push(t);
  }
  for (const [port, , rx, tx] of ports) {
    const t = Buffer.alloc(4 + 49);
    t.writeUInt16BE(TLV.portStats, 0);
    t.writeUInt16BE(49, 2);
    t[4] = port;
    t.writeBigUInt64BE(rx, 5);
    t.writeBigUInt64BE(tx, 13);
    tlvs.push(t);
  }
  return Buffer.concat([header, ...tlvs, Buffer.from([0xff, 0xff, 0, 0])]);
}

describe('NSDP packets', () => {
  it('builds a read request addressed to one switch', () => {
    const req = buildReadRequest(macBytes(HOST_MAC), macBytes(SWITCH_MAC), 0x1234, [TLV.speed, TLV.portStats]);
    expect(req.length).toBe(32 + 12);
    expect(req.subarray(0, 2)).toEqual(Buffer.from([1, 1]));
    expect(req.subarray(14, 20)).toEqual(macBytes(SWITCH_MAC));
    expect(req.readUInt16BE(22)).toBe(0x1234);
    expect(req.subarray(24, 28).toString()).toBe('NSDP');
    expect(req.subarray(32).toString('hex')).toBe('0c00000010000000ffff0000');
  });

  it('parses port counters and link speed from a read response', () => {
    const r = parseReadResponse(response(7))!;
    expect(r.switchMac).toBe(SWITCH_MAC);
    expect(r.seq).toBe(7);
    expect(r.ports).toEqual([
      { port: 1, sample: { inOctets: 0x0123456789, outOctets: 0x0abcdef01234, speedBps: 1e9, up: true } },
      { port: 2, sample: { inOctets: 0, outOctets: 0, speedBps: 0, up: false } },
      { port: 5, sample: { inOctets: 0x1122334455, outOctets: 0x0066778899, speedBps: 1e9, up: true } },
    ]);
  });

  it('ignores packets that are not read responses and reports refusals', () => {
    expect(parseReadResponse(Buffer.from('hello'))).toBeNull();
    const req = buildReadRequest(macBytes(HOST_MAC), macBytes(SWITCH_MAC), 1, [TLV.portStats]);
    expect(parseReadResponse(req)).toBeNull(); // our own broadcast echoing back
    expect(() => parseReadResponse(response(1, { result: 0x0700 }))).toThrow(/refused.*0x0700.*password/);
  });

  it('validates config', () => {
    expect(() => nsdpTarget(cfg('nsdp', {}))).toThrow(/"mac" is required/);
    expect(() => nsdpTarget(cfg('nsdp', { mac: 'nope' }))).toThrow(/not a MAC/);
    expect(nsdpTarget(cfg('nsdp', { mac: '02-00-5E-10-20-30' }))).toMatchObject({ broadcast: '255.255.255.255', port: 63322, localPort: 63321 });
  });
});

describe('nsdp collector', () => {
  let fake: Socket | null = null;
  afterEach(() => {
    fake?.close();
    fake = null;
  });

  /** A loopback "switch" that answers each request (after `drop` ignored ones) with `reply(seq)`. */
  async function fakeSwitch(reply: (seq: number) => Buffer[], drop = 0): Promise<number> {
    const s = createSocket('udp4');
    fake = s;
    let seen = 0;
    s.on('message', (msg, rinfo) => {
      if (seen++ < drop) return;
      for (const b of reply(msg.readUInt16BE(22))) s.send(b, rinfo.port, rinfo.address);
    });
    await new Promise<void>((resolve) => s.bind(0, '127.0.0.1', resolve));
    return (s.address() as AddressInfo).port;
  }

  const collector = (port: number, extra: Record<string, unknown> = {}) => {
    const ctx = testContext();
    const c = createNsdp(cfg('nsdp', { device: 'sw-desk', mac: SWITCH_MAC, broadcast: '127.0.0.1', bind: '127.0.0.1', port, localPort: 0, timeoutMs: 300, retries: 2, ...extra }), ctx);
    return { c, ctx };
  };

  it('writes <device>/<port> iface facts, skipping replies for other switches or requests', async () => {
    const port = await fakeSwitch((seq) => [response(seq, { mac: '02:00:5e:99:99:99' }), response(seq + 1), response(seq)], 1);
    const { c, ctx } = collector(port);
    await c.poll(1000);
    expect(ctx.facts.ifaces.get('sw-desk/1')).toMatchObject({ inOctets: 0x0123456789, speedBps: 1e9, up: true });
    expect(ctx.facts.ifaces.get('sw-desk/2')).toMatchObject({ up: false });
    expect([...ctx.facts.ifaces.keys()]).toEqual(['sw-desk/1', 'sw-desk/2', 'sw-desk/5']);
  });

  it('explains a switch that never answers', async () => {
    const port = await fakeSwitch(() => [], 99);
    const { c } = collector(port, { retries: 1, timeoutMs: 100 });
    await expect(c.poll(1000)).rejects.toThrow(/sw-desk: no reply within 100ms after 2 tries.*host networking/);
  });

  it('does not retry a refusal', async () => {
    let asked = 0;
    const port = await fakeSwitch((seq) => (asked++, [response(seq, { result: 0x0700 })]));
    const { c } = collector(port);
    await expect(c.poll(1000)).rejects.toThrow(/refused/);
    expect(asked).toBe(1);
  });
});
