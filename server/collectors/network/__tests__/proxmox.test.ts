import { afterEach, describe, expect, it } from 'vitest';
import { createProxmox, guestIfaceKey, parseClusterResources, proxmoxUrls } from '../proxmox.ts';
import { cfg, json, serve, testContext, type TestServer } from './helpers.ts';

const resources = {
  data: [
    { type: 'node', node: 'pve-1', status: 'online', cpu: 0.0734, mem: 8_000_000_000, maxmem: 32_000_000_000, uptime: 86_400 },
    { type: 'node', node: 'pve-2', status: 'offline' },
    { type: 'lxc', vmid: 101, name: 'media', node: 'pve-1', status: 'running', netin: 1, netout: 2 },
    { type: 'qemu', vmid: 102, name: 'win', node: 'pve-2', status: 'stopped' },
    { type: 'qemu', vmid: 9000, name: 'tmpl', node: 'pve-1', status: 'stopped', template: 1 },
    { type: 'storage', storage: 'local', node: 'pve-1', status: 'available' },
  ],
};

describe('parseClusterResources', () => {
  it('reports online nodes as hosts and every non-template guest by VMID', () => {
    const r = parseClusterResources(resources, { 'pve-1': 'rack-1' });
    expect(r.hosts).toEqual([{ node: 'rack-1', fact: { cpuPct: 7.3, memPct: 25, tempC: null, uptimeS: 86_400 } }]);
    expect(r.offline).toEqual(['pve-2']);
    expect(r.traffic).toEqual([{ name: '101', inOctets: 1, outOctets: 2 }]); // stopped guests have none
    expect(r.guests).toEqual([
      { name: '101', host: 'rack-1', state: 'running', health: null },
      { name: '102', host: 'pve-2', state: 'exited', health: null },
    ]);
  });

  it('rejects odd responses', () => {
    expect(() => parseClusterResources({ errors: 'x' })).toThrow(/no data array/);
  });
});

describe('proxmox collector', () => {
  const servers: TestServer[] = [];
  afterEach(async () => {
    await Promise.all(servers.splice(0).map((s) => s.close()));
  });

  const make = (extra: Record<string, unknown>) => {
    const ctx = testContext();
    return { ctx, c: createProxmox(cfg('proxmox', { tokenId: 'mon@pve!dash', tokenSecret: 's3cret', ...extra }), ctx) };
  };

  it('needs a url and a token', () => {
    expect(() => proxmoxUrls(cfg('proxmox', {}))).toThrow(/"url" or "urls"/);
    expect(() => createProxmox(cfg('proxmox', { url: 'https://x:8006' }), testContext())).toThrow(/"tokenId" is required/);
  });

  it('sends the API token and writes hosts and guests', async () => {
    const s = await serve((_req, res) => json(res, 200, resources));
    servers.push(s);
    const { c, ctx } = make({ url: s.url });
    await c.poll(5000);
    expect(s.requests[0]).toMatchObject({ url: '/api2/json/cluster/resources', headers: { authorization: 'PVEAPIToken=mon@pve!dash=s3cret' } });
    expect(ctx.facts.hosts.get('pve-1')).toMatchObject({ cpuPct: 7.3, memPct: 25, at: 5000 });
    expect(ctx.facts.container('101')).toMatchObject({ state: 'running', host: 'pve-1' });
    expect(ctx.facts.container('9000')).toBeUndefined();
  });

  it('turns guest byte counters into rates under guest:<vmid>', async () => {
    let n = 0;
    const s = await serve((_req, res) => {
      n++;
      const data = resources.data.map((r) => (r.vmid === 101 ? { ...r, netin: n * 1_250_000, netout: n * 125_000 } : r));
      json(res, 200, { data });
    });
    servers.push(s);
    const { c, ctx } = make({ url: s.url });
    await c.poll(0);
    await c.poll(10_000);
    const g = ctx.facts.ifaces.get(guestIfaceKey('101'))!;
    expect(g.inBps).toBeCloseTo(1_000_000, -3);
    expect(g.outBps).toBeCloseTo(100_000, -2);
    expect(ctx.facts.ifaces.has(guestIfaceKey('102'))).toBe(false);
  });

  it('fails over to the next node and stays there', async () => {
    const good = await serve((_req, res) => json(res, 200, resources));
    servers.push(good);
    const { c, ctx } = make({ urls: ['http://127.0.0.1:1', good.url], timeoutMs: 500 });
    await c.poll(1);
    await c.poll(2);
    expect(good.requests).toHaveLength(2);
    expect(ctx.facts.hosts.get('pve-1')?.at).toBe(2);
  });

  it('reports a rejected token without trying the other nodes', async () => {
    const denied = await serve((_req, res) => json(res, 401, { data: null }));
    const other = await serve((_req, res) => json(res, 200, resources));
    servers.push(denied, other);
    const { c } = make({ urls: [denied.url, other.url] });
    await expect(c.poll(1)).rejects.toThrow(/HTTP 401.*PVEAuditor/);
    expect(other.requests).toHaveLength(0);
  });

  it('says which nodes failed when none answer', async () => {
    const { c } = make({ urls: ['http://127.0.0.1:1', 'http://127.0.0.1:2'], timeoutMs: 300 });
    await expect(c.poll(1)).rejects.toThrow(/no Proxmox node answered \(http:\/\/127\.0\.0\.1:1: .*; http:\/\/127\.0\.0\.1:2: /);
  });
});
